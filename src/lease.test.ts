// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest'
import {
  LeaseLockManager,
  LeaseConflictError,
  MemoryLeaseLockStore,
  createLeaseLockManager,
  createSqlLeaseLockStore,
} from './lease.js'
import type { SqlExecutor } from './session-store.js'
import { ConflictError } from './version-stamp.js'

describe('LeaseLockManager (memory store)', () => {
  it('acquires a lease with a monotonic fence token and rejects a second owner', async () => {
    let clock = 1_000
    const locks = new LeaseLockManager({ ttlMs: 500, now: () => clock })
    const lease = await locks.acquire('journal:1', 'worker-a')
    expect(lease.key).toBe('journal:1')
    expect(lease.owner).toBe('worker-a')
    expect(lease.fenceToken).toBe(1)
    expect(lease.expiresAt).toBe(1_500)
    expect(await locks.checkFence('journal:1', lease.fenceToken)).toBe(true)

    await expect(locks.acquire('journal:1', 'worker-b')).rejects.toBeInstanceOf(LeaseConflictError)
    try {
      await locks.acquire('journal:1', 'worker-b')
    } catch (error) {
      const conflict = error as LeaseConflictError
      expect(conflict).toBeInstanceOf(ConflictError)
      expect(conflict.code).toBe('CONFLICT')
      expect(conflict.statusCode).toBe(409)
      expect(conflict.expiresAt).toBe(1_500)
      expect(conflict.key).toBe('journal:1')
    }
  })

  it('renews for the owning token and rejects wrong owner/token/expired', async () => {
    let clock = 1_000
    const locks = new LeaseLockManager({ ttlMs: 500, now: () => clock })
    const lease = await locks.acquire('journal:1', 'worker-a')
    clock = 1_200
    const renewed = await locks.renew(lease)
    expect(renewed.expiresAt).toBe(1_700)
    await expect(locks.renew('journal:1', 'worker-b', lease.fenceToken)).rejects.toBeInstanceOf(LeaseConflictError)
    await expect(locks.renew('journal:1', 'worker-a', 99)).rejects.toBeInstanceOf(LeaseConflictError)
    clock = 1_800
    await expect(locks.renew(lease)).rejects.toBeInstanceOf(LeaseConflictError)
    expect(await locks.checkFence('journal:1', lease.fenceToken)).toBe(false)
  })

  it('releases and bumps fenceToken on re-acquisition', async () => {
    let clock = 1_000
    const locks = new LeaseLockManager({ ttlMs: 500, now: () => clock })
    const first = await locks.acquire('period:2026-01', 'worker-a')
    expect(await locks.release(first)).toBe(true)
    expect(await locks.release(first)).toBe(false)
    expect(await locks.checkFence('period:2026-01', first.fenceToken)).toBe(false)
    expect(await locks.get('period:2026-01')).toBeNull()

    const second = await locks.acquire('period:2026-01', 'worker-b')
    expect(second.fenceToken).toBe(2)
    expect(await locks.checkFence('period:2026-01', first.fenceToken)).toBe(false)
    expect(await locks.checkFence('period:2026-01', second.fenceToken)).toBe(true)
    await expect(locks.assertFence('period:2026-01', first.fenceToken))
      .rejects.toBeInstanceOf(LeaseConflictError)
    await expect(locks.assertFence('period:2026-01', second.fenceToken)).resolves.toBeUndefined()
  })

  it('allows re-acquisition after expiry with a higher fence token', async () => {
    let clock = 1_000
    const locks = createLeaseLockManager({ ttlMs: 100, now: () => clock })
    const first = await locks.acquire('lock', 'a')
    clock = 1_100
    expect(await locks.checkFence('lock', first.fenceToken)).toBe(false)
    const second = await locks.acquire('lock', 'b')
    expect(second.fenceToken).toBe(2)
    expect(await locks.get('lock')).toEqual(second)
  })

  it('validates arguments and exposes the memory store', async () => {
    const store = new MemoryLeaseLockStore()
    const locks = new LeaseLockManager({ store })
    await expect(locks.acquire('', 'owner')).rejects.toThrow('Lease key')
    await expect(locks.acquire('key', '')).rejects.toThrow('Lease owner')
    await expect(locks.acquire('key', 'owner', { ttlMs: 0 })).rejects.toThrow('ttlMs')
    expect(await locks.checkFence('key', 0)).toBe(false)
    const lease = await locks.acquire('key', 'owner', { ttlMs: 10 })
    expect(await locks.release('key', 'owner', lease.fenceToken)).toBe(true)
  })
})

class FakeLeaseSqlExecutor implements SqlExecutor {
  rows = new Map<string, {
    lock_key: string
    owner_id: string
    fence_token: number
    acquired_at: number
    expires_at: number
  }>()
  calls: Array<{ sql: string; params: readonly unknown[] }> = []

  async run(sql: string, params: readonly unknown[] = []): Promise<unknown> {
    this.calls.push({ sql, params })
    if (/^CREATE (TABLE|INDEX)/.test(sql)) return {}
    throw new Error(`Unexpected run SQL: ${sql}`)
  }

  async all(sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params })
    if (sql.startsWith('INSERT INTO')) {
      const [key, owner, now, expiresAt] = params as [string, string, number, number]
      const existing = this.rows.get(key)
      if (existing && existing.expires_at > now) return []
      const row = {
        lock_key: key,
        owner_id: owner,
        fence_token: (existing?.fence_token ?? 0) + 1,
        acquired_at: now,
        expires_at: expiresAt,
      }
      this.rows.set(key, row)
      return [{ ...row }]
    }
    if (sql.startsWith('UPDATE') && sql.includes('SET expires_at = ') && !sql.includes('expires_at = 0')) {
      const [expiresAt, key, owner, fenceToken, now] = params as [number, string, string, number, number]
      const row = this.rows.get(key)
      if (!row || row.owner_id !== owner || row.fence_token !== fenceToken || row.expires_at <= now) {
        return []
      }
      row.expires_at = expiresAt
      return [{ ...row }]
    }
    if (sql.startsWith('UPDATE') && sql.includes('SET expires_at = 0')) {
      const [key, owner, fenceToken, now] = params as [string, string, number, number]
      const row = this.rows.get(key)
      if (!row || row.owner_id !== owner || row.fence_token !== fenceToken || row.expires_at <= now) {
        return []
      }
      row.expires_at = 0
      return [{ lock_key: key }]
    }
    if (sql.startsWith('SELECT lock_key')) {
      const [key, now] = params as [string, number]
      const row = this.rows.get(key)
      return row && row.expires_at > now ? [{ ...row }] : []
    }
    if (sql.startsWith('SELECT fence_token')) {
      const [key, fenceToken, now] = params as [string, number, number]
      const row = this.rows.get(key)
      return row && row.fence_token === fenceToken && row.expires_at > now
        ? [{ fence_token: row.fence_token }]
        : []
    }
    throw new Error(`Unexpected all SQL: ${sql}`)
  }
}

describe('createSqlLeaseLockStore', () => {
  it('issues atomic upsert SQL and supports PostgreSQL placeholders', async () => {
    let clock = 2_000
    const executor = new FakeLeaseSqlExecutor()
    const store = createSqlLeaseLockStore({
      executor,
      table: 'accounting_leases',
      placeholder: '$',
    })
    expect(store.ddl()[0]).toContain('CREATE TABLE IF NOT EXISTS accounting_leases')
    const locks = new LeaseLockManager({ store, ttlMs: 250, now: () => clock })

    const lease = await locks.acquire('journal:9', 'worker-a')
    expect(lease.fenceToken).toBe(1)
    const upsert = executor.calls.find((c) => c.sql.startsWith('INSERT INTO'))
    expect(upsert?.sql).toContain('ON CONFLICT (lock_key) DO UPDATE')
    expect(upsert?.sql).toContain('WHERE accounting_leases.expires_at <= excluded.acquired_at')
    expect(upsert?.sql).toContain('RETURNING lock_key, owner_id, fence_token, acquired_at, expires_at')
    expect(upsert?.sql).toContain('$1')
    expect(upsert?.params).toEqual(['journal:9', 'worker-a', 2_000, 2_250])

    await expect(locks.acquire('journal:9', 'worker-b')).rejects.toBeInstanceOf(LeaseConflictError)
    clock = 2_100
    const renewed = await locks.renew('journal:9', 'worker-a', lease.fenceToken)
    expect(renewed.expiresAt).toBe(2_350)
    expect(await locks.checkFence('journal:9', lease.fenceToken)).toBe(true)
    expect(await locks.release(lease)).toBe(true)
    expect(await locks.checkFence('journal:9', lease.fenceToken)).toBe(false)
    expect(await locks.acquire('journal:9', 'worker-b')).toMatchObject({ fenceToken: 2 })
  })
})
