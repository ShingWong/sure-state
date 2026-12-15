// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import type { Session, SessionStore } from './auth-types.js'

/**
 * In-memory reference session store. This stays the default for
 * `createSimpleAuth`; it is exported so hosts can swap it deliberately or
 * reuse the same instance across adapters.
 */
export class MemorySessionStore implements SessionStore {
  private store = new Map<string, Session>()

  async get(token: string): Promise<Session | undefined> {
    return this.store.get(token)
  }

  async set(token: string, session: Session): Promise<void> {
    this.store.set(token, session)
  }

  async delete(token: string): Promise<void> {
    this.store.delete(token)
  }

  async cleanup(): Promise<number> {
    const now = Date.now()
    let count = 0
    for (const [k, v] of this.store) {
      if (v.expiresAt <= now) {
        this.store.delete(k)
        count++
      }
    }
    return count
  }
}

/**
 * Minimal SQL executor surface accepted by the SQL-backed stores. It matches
 * the shape of `@shing.wong/sure-store` drivers (`all(sql, params)` and
 * `run(sql, params)`) without taking a dependency on the package, and async
 * drivers (PostgreSQL, Turso) can return promises.
 */
export interface SqlExecutor {
  all(sql: string, params?: readonly unknown[]): Record<string, unknown>[] | Promise<Record<string, unknown>[]>
  run(sql: string, params?: readonly unknown[]): unknown | Promise<unknown>
}

export type SqlPlaceholder = '?' | '$' | ((index: number) => string)

export interface SqlSessionStoreOptions {
  executor: SqlExecutor
  /** Table name; must be a plain SQL identifier. Defaults to `sure_state_sessions`. */
  table?: string
  /** `?` (SQLite/Turso, default), `$` (PostgreSQL), or a custom renderer. */
  placeholder?: SqlPlaceholder
  /** Run the schema DDL lazily on first use. Defaults to true. */
  autoInit?: boolean
}

export interface SqlSessionStore extends SessionStore {
  /** Create the table and expiry index if they do not exist. */
  init(): Promise<void>
  /** SQL DDL statements for hosts that manage migrations themselves. */
  ddl(): string[]
}

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertTableName(table: string): string {
  if (!TABLE_NAME.test(table)) {
    throw new Error(`Invalid SQL table name: ${table}`)
  }
  return table
}

function placeholderFor(style: SqlPlaceholder | undefined): (index: number) => string {
  if (typeof style === 'function') return style
  if (style === '$') return (index) => `$${index}`
  return () => '?'
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Create a persistent, dialect-neutral SQL `SessionStore`.
 *
 * - Tokens are looked up by SHA-256 hash; the raw token is never written to
 *   the database or into the stored JSON payload.
 * - Works with SQLite, Turso/libSQL, and PostgreSQL through the `SqlExecutor`
 *   and placeholder options; no driver is bundled.
 * - Upsert uses standard `ON CONFLICT ... DO UPDATE`, supported by all three.
 */
export function createSqlSessionStore(options: SqlSessionStoreOptions): SqlSessionStore {
  const table = assertTableName(options.table ?? 'sure_state_sessions')
  const p = placeholderFor(options.placeholder)
  const executor = options.executor
  const autoInit = options.autoInit ?? true
  const indexName = `${table}_expires_idx`

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS ${table} (` +
      'token_hash TEXT PRIMARY KEY, ' +
      'session_json TEXT NOT NULL, ' +
      'identity_id TEXT NOT NULL, ' +
      'expires_at BIGINT NOT NULL)',
    `CREATE INDEX IF NOT EXISTS ${indexName} ON ${table} (expires_at)`,
  ]

  let initPromise: Promise<void> | null = null

  async function init(): Promise<void> {
    for (const statement of ddlStatements) {
      await executor.run(statement)
    }
  }

  async function ensureInit(): Promise<void> {
    if (!autoInit) return
    if (!initPromise) {
      initPromise = init().catch((error) => {
        initPromise = null
        throw error
      })
    }
    await initPromise
  }

  async function get(token: string): Promise<Session | undefined> {
    await ensureInit()
    const rows = await executor.all(
      `SELECT session_json FROM ${table} WHERE token_hash = ${p(1)}`,
      [tokenHash(token)],
    )
    const row = rows[0]
    if (!row) return undefined
    const json = row['session_json']
    if (typeof json !== 'string') return undefined
    const parsed = JSON.parse(json) as Omit<Session, 'token'>
    return { ...parsed, token }
  }

  async function set(token: string, session: Session): Promise<void> {
    await ensureInit()
    const { token: _token, ...rest } = session
    const params = [
      tokenHash(token),
      JSON.stringify(rest),
      session.identity.id,
      session.expiresAt,
    ]
    await executor.run(
      `INSERT INTO ${table} (token_hash, session_json, identity_id, expires_at) ` +
        `VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}) ` +
        'ON CONFLICT (token_hash) DO UPDATE SET ' +
        'session_json = excluded.session_json, ' +
        'identity_id = excluded.identity_id, ' +
        'expires_at = excluded.expires_at',
      params,
    )
  }

  async function remove(token: string): Promise<void> {
    await ensureInit()
    await executor.run(
      `DELETE FROM ${table} WHERE token_hash = ${p(1)}`,
      [tokenHash(token)],
    )
  }

  async function cleanup(): Promise<number> {
    await ensureInit()
    const now = Date.now()
    const rows = await executor.all(
      `SELECT token_hash FROM ${table} WHERE expires_at <= ${p(1)}`,
      [now],
    )
    let removed = 0
    for (const row of rows) {
      const hash = row['token_hash']
      if (typeof hash !== 'string') continue
      await executor.run(
        `DELETE FROM ${table} WHERE token_hash = ${p(1)}`,
        [hash],
      )
      removed++
    }
    return removed
  }

  return {
    get,
    set,
    delete: remove,
    cleanup,
    init,
    ddl: () => [...ddlStatements],
  }
}
