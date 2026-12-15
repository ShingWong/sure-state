// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { MemorySessionStore, createSqlSessionStore } from './session-store.js'
import type { SqlExecutor } from './session-store.js'
import type { Session } from './auth-types.js'
import { createSimpleAuth } from './auth-builtin.js'

class FakeSessionSqlExecutor implements SqlExecutor {
  rows = new Map<string, { session_json: string; identity_id: string; expires_at: number }>()
  calls: Array<{ sql: string; params: readonly unknown[] }> = []

  async run(sql: string, params: readonly unknown[] = []): Promise<unknown> {
    this.calls.push({ sql, params })
    if (/^CREATE (TABLE|INDEX)/.test(sql)) return {}
    if (/^INSERT INTO/.test(sql)) {
      const [hash, json, identityId, expiresAt] = params
      this.rows.set(String(hash), {
        session_json: String(json),
        identity_id: String(identityId),
        expires_at: Number(expiresAt),
      })
      return {}
    }
    if (/^DELETE FROM/.test(sql)) {
      this.rows.delete(String(params[0]))
      return {}
    }
    throw new Error(`Unexpected run SQL: ${sql}`)
  }

  async all(sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params })
    if (/^SELECT session_json FROM/.test(sql)) {
      const row = this.rows.get(String(params[0]))
      return row ? [{ session_json: row.session_json }] : []
    }
    if (/^SELECT token_hash FROM/.test(sql)) {
      const now = Number(params[0])
      return [...this.rows.entries()]
        .filter(([, row]) => row.expires_at <= now)
        .map(([hash]) => ({ token_hash: hash }))
    }
    throw new Error(`Unexpected all SQL: ${sql}`)
  }
}

function makeSession(token: string, overrides: Partial<Session> = {}): Session {
  return {
    token,
    expiresAt: Date.now() + 60_000,
    identity: { id: 'user-1', roles: ['accountant'], metadata: { email: 'user@example.test' } },
    mfaVerified: true,
    ...overrides,
  }
}

describe('MemorySessionStore', () => {
  it('stores, reads, deletes, and cleans expired sessions', async () => {
    const store = new MemorySessionStore()
    await store.set('live', makeSession('live'))
    await store.set('expired', makeSession('expired', { expiresAt: Date.now() - 10 }))
    expect((await store.get('live'))?.identity.id).toBe('user-1')
    expect(await store.cleanup()).toBe(1)
    expect(await store.get('expired')).toBeUndefined()
    await store.delete('live')
    expect(await store.get('live')).toBeUndefined()
  })
})

describe('createSqlSessionStore', () => {
  it('round-trips sessions without storing the raw token', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({ executor })
    const session = makeSession('raw-secret-token', {
      mfaVerified: false,
    })
    await store.set(session.token, session)

    expect(await store.get(session.token)).toEqual(session)
    const stored = executor.rows.get(
      createHash('sha256').update(session.token).digest('hex'),
    )
    expect(stored).toBeTruthy()
    expect(stored!.session_json).not.toContain('raw-secret-token')
    for (const call of executor.calls) {
      expect(call.sql).not.toContain('raw-secret-token')
      expect(call.params.map(String).join(' ')).not.toContain('raw-secret-token')
    }
  })

  it('upserts updated sessions and deletes by token hash', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({ executor })
    const session = makeSession('tok')
    await store.set('tok', session)
    const updated: Session = {
      ...session,
      mfaVerified: true,
      mfaVerifiedAt: 123,
      mfaMethod: 'totp',
    }
    await store.set('tok', updated)
    expect(await store.get('tok')).toEqual(updated)
    expect(executor.rows.size).toBe(1)
    await store.delete('tok')
    expect(await store.get('tok')).toBeUndefined()
    expect(executor.rows.size).toBe(0)
  })

  it('cleans only expired sessions', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({ executor })
    await store.set('live', makeSession('live'))
    await store.set('old-1', makeSession('old-1', { expiresAt: Date.now() - 100 }))
    await store.set('old-2', makeSession('old-2', { expiresAt: Date.now() - 1 }))
    expect(await store.cleanup()).toBe(2)
    expect(await store.get('live')).toBeTruthy()
    expect(await store.get('old-1')).toBeUndefined()
  })

  it('supports PostgreSQL placeholders and custom tables and exposes DDL', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({
      executor,
      table: 'accounting_sessions',
      placeholder: '$',
    })
    const ddl = store.ddl()
    expect(ddl[0]).toContain('CREATE TABLE IF NOT EXISTS accounting_sessions')
    await store.set('tok', makeSession('tok'))
    const selects = executor.calls.filter((c) => c.sql.startsWith('SELECT'))
    expect(selects.length).toBe(0)
    await store.get('tok')
    const select = executor.calls.find((c) => c.sql.startsWith('SELECT'))
    expect(select?.sql).toContain('$1')
    expect(select?.sql).toContain('accounting_sessions')
  })

  it('can skip automatic DDL and rejects unsafe table names', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({ executor, autoInit: false })
    await store.set('tok', makeSession('tok'))
    expect(executor.calls.some((c) => c.sql.startsWith('CREATE'))).toBe(false)
    expect(() => createSqlSessionStore({ executor, table: 'bad; table' })).toThrow('Invalid SQL table name')
    await expect(store.init()).resolves.toBeUndefined()
    expect(executor.calls.filter((c) => c.sql.startsWith('CREATE')).length).toBe(2)
  })

  it('plugs into createSimpleAuth as a persistent session store', async () => {
    const executor = new FakeSessionSqlExecutor()
    const store = createSqlSessionStore({ executor })
    const auth = createSimpleAuth({ sessions: { store } })
    const session = await auth.register({ email: 'store@example.test', password: 'StrongPass1!' })
    expect(await auth.authenticate(session.token)).not.toBeNull()
    await auth.logout(session.token)
    expect(await auth.getSession(session.token)).toBeNull()
  })
})
