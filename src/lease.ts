// SPDX-License-Identifier: MIT
import { ConflictError } from './version-stamp.js'
import type { SqlExecutor, SqlPlaceholder } from './session-store.js'

export interface Lease {
  key: string
  owner: string
  /** Monotonic fencing token; increases on every successful acquisition. */
  fenceToken: number
  acquiredAt: number
  expiresAt: number
}

export interface LeaseLockStore {
  acquire(key: string, owner: string, now: number, expiresAt: number): Promise<Lease | null>
  renew(
    key: string,
    owner: string,
    fenceToken: number,
    now: number,
    expiresAt: number,
  ): Promise<Lease | null>
  release(key: string, owner: string, fenceToken: number, now: number): Promise<boolean>
  get(key: string, now: number): Promise<Lease | null>
  checkFence(key: string, fenceToken: number, now: number): Promise<boolean>
}

export interface LeaseLockManagerOptions {
  /** Backing store. Defaults to an in-process `MemoryLeaseLockStore`. */
  store?: LeaseLockStore
  /** Default lease duration in milliseconds. Defaults to 30 seconds. */
  ttlMs?: number
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number
}

export interface LeaseAcquireOptions {
  ttlMs?: number
}

export class LeaseConflictError extends ConflictError {
  public readonly key: string
  public readonly expiresAt?: number

  constructor(key: string, expiresAt?: number) {
    super(`Lease ${key}`)
    this.name = 'LeaseConflictError'
    this.key = key
    if (expiresAt !== undefined) this.expiresAt = expiresAt
    this.message =
      `Lease for "${key}" is held by another owner` +
      (expiresAt !== undefined ? ` until ${new Date(expiresAt).toISOString()}` : '')
  }
}

function validateIdentifier(label: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
}

function validateTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('Lease ttlMs must be a positive finite number')
  }
  return ttlMs
}

function copyLease(lease: Lease): Lease {
  return { ...lease }
}

interface MemoryLeaseRow extends Lease {}

/**
 * In-process lease lock store. Keeps expired/released rows so `fenceToken`
 * stays monotonic across expiry, release, and re-acquisition.
 */
export class MemoryLeaseLockStore implements LeaseLockStore {
  private rows = new Map<string, MemoryLeaseRow>()

  async acquire(
    key: string,
    owner: string,
    now: number,
    expiresAt: number,
  ): Promise<Lease | null> {
    const existing = this.rows.get(key)
    if (existing && existing.expiresAt > now) return null
    const row: MemoryLeaseRow = {
      key,
      owner,
      fenceToken: (existing?.fenceToken ?? 0) + 1,
      acquiredAt: now,
      expiresAt,
    }
    this.rows.set(key, row)
    return copyLease(row)
  }

  async renew(
    key: string,
    owner: string,
    fenceToken: number,
    now: number,
    expiresAt: number,
  ): Promise<Lease | null> {
    const existing = this.rows.get(key)
    if (
      !existing ||
      existing.owner !== owner ||
      existing.fenceToken !== fenceToken ||
      existing.expiresAt <= now
    ) {
      return null
    }
    existing.expiresAt = expiresAt
    return copyLease(existing)
  }

  async release(
    key: string,
    owner: string,
    fenceToken: number,
    now: number,
  ): Promise<boolean> {
    const existing = this.rows.get(key)
    if (
      !existing ||
      existing.owner !== owner ||
      existing.fenceToken !== fenceToken ||
      existing.expiresAt <= now
    ) {
      return false
    }
    // Retain the row (and its fence counter) but mark it expired.
    existing.expiresAt = 0
    return true
  }

  async get(key: string, now: number): Promise<Lease | null> {
    const existing = this.rows.get(key)
    if (!existing || existing.expiresAt <= now) return null
    return copyLease(existing)
  }

  async checkFence(key: string, fenceToken: number, now: number): Promise<boolean> {
    const existing = this.rows.get(key)
    return Boolean(
      existing && existing.fenceToken === fenceToken && existing.expiresAt > now,
    )
  }
}

const SQL_TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function sqlPlaceholderFor(style: SqlPlaceholder | undefined): (index: number) => string {
  if (typeof style === 'function') return style
  if (style === '$') return (index) => `$${index}`
  return () => '?'
}

export interface SqlLeaseLockStoreOptions {
  executor: SqlExecutor
  /** Table name; must be a plain SQL identifier. Defaults to `sure_state_leases`. */
  table?: string
  /** `?` (SQLite/Turso, default), `$` (PostgreSQL), or custom renderer. */
  placeholder?: SqlPlaceholder
  /** Run the schema DDL lazily on first use. Defaults to true. */
  autoInit?: boolean
}

export interface SqlLeaseLockStore extends LeaseLockStore {
  init(): Promise<void>
  ddl(): string[]
}

function mapLeaseRow(row: Record<string, unknown>): Lease {
  return {
    key: String(row['lock_key']),
    owner: String(row['owner_id']),
    fenceToken: Number(row['fence_token']),
    acquiredAt: Number(row['acquired_at']),
    expiresAt: Number(row['expires_at']),
  }
}

/**
 * SQL-backed lease store for SQLite, Turso/libSQL, and PostgreSQL. Acquisition
 * is a single atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <=
 * now RETURNING ...`; released rows stay in place with `expires_at = 0` so the
 * fencing counter never regresses.
 */
export function createSqlLeaseLockStore(
  options: SqlLeaseLockStoreOptions,
): SqlLeaseLockStore {
  const table = options.table ?? 'sure_state_leases'
  if (!SQL_TABLE_NAME.test(table)) {
    throw new Error(`Invalid SQL table name: ${table}`)
  }
  const p = sqlPlaceholderFor(options.placeholder)
  const executor = options.executor
  const autoInit = options.autoInit ?? true
  const indexName = `${table}_expires_idx`

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS ${table} (` +
      'lock_key TEXT PRIMARY KEY, ' +
      'owner_id TEXT NOT NULL, ' +
      'fence_token BIGINT NOT NULL, ' +
      'acquired_at BIGINT NOT NULL, ' +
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

  async function acquire(
    key: string,
    owner: string,
    now: number,
    expiresAt: number,
  ): Promise<Lease | null> {
    await ensureInit()
    const rows = await executor.all(
      `INSERT INTO ${table} (lock_key, owner_id, fence_token, acquired_at, expires_at) ` +
        `VALUES (${p(1)}, ${p(2)}, 1, ${p(3)}, ${p(4)}) ` +
        'ON CONFLICT (lock_key) DO UPDATE SET ' +
        'owner_id = excluded.owner_id, ' +
        `fence_token = ${table}.fence_token + 1, ` +
        'acquired_at = excluded.acquired_at, ' +
        'expires_at = excluded.expires_at ' +
        `WHERE ${table}.expires_at <= excluded.acquired_at ` +
        'RETURNING lock_key, owner_id, fence_token, acquired_at, expires_at',
      [key, owner, now, expiresAt],
    )
    const row = rows[0]
    return row ? mapLeaseRow(row) : null
  }

  async function renew(
    key: string,
    owner: string,
    fenceToken: number,
    now: number,
    expiresAt: number,
  ): Promise<Lease | null> {
    await ensureInit()
    const rows = await executor.all(
      `UPDATE ${table} SET expires_at = ${p(1)} ` +
        `WHERE lock_key = ${p(2)} AND owner_id = ${p(3)} ` +
        `AND fence_token = ${p(4)} AND expires_at > ${p(5)} ` +
        'RETURNING lock_key, owner_id, fence_token, acquired_at, expires_at',
      [expiresAt, key, owner, fenceToken, now],
    )
    const row = rows[0]
    return row ? mapLeaseRow(row) : null
  }

  async function release(
    key: string,
    owner: string,
    fenceToken: number,
    now: number,
  ): Promise<boolean> {
    await ensureInit()
    const rows = await executor.all(
      `UPDATE ${table} SET expires_at = 0 ` +
        `WHERE lock_key = ${p(1)} AND owner_id = ${p(2)} ` +
        `AND fence_token = ${p(3)} AND expires_at > ${p(4)} ` +
        'RETURNING lock_key',
      [key, owner, fenceToken, now],
    )
    return rows.length > 0
  }

  async function get(key: string, now: number): Promise<Lease | null> {
    await ensureInit()
    const rows = await executor.all(
      `SELECT lock_key, owner_id, fence_token, acquired_at, expires_at ` +
        `FROM ${table} WHERE lock_key = ${p(1)} AND expires_at > ${p(2)}`,
      [key, now],
    )
    const row = rows[0]
    return row ? mapLeaseRow(row) : null
  }

  async function checkFence(key: string, fenceToken: number, now: number): Promise<boolean> {
    await ensureInit()
    const rows = await executor.all(
      `SELECT fence_token FROM ${table} ` +
        `WHERE lock_key = ${p(1)} AND fence_token = ${p(2)} AND expires_at > ${p(3)}`,
      [key, fenceToken, now],
    )
    return rows.length > 0
  }

  return {
    acquire,
    renew,
    release,
    get,
    checkFence,
    init,
    ddl: () => [...ddlStatements],
  }
}

/**
 * Generic lease lock manager with monotonic fencing tokens. A lost or
 * expired lease surfaces as `LeaseConflictError` (a `ConflictError`, HTTP 409).
 *
 * @example
 * ```ts
 * const locks = new LeaseLockManager({ ttlMs: 15_000 })
 * const lease = await locks.acquire('journal:2026-01', 'worker-a')
 * try {
 *   if (!await locks.checkFence('journal:2026-01', lease.fenceToken)) {
 *     throw new ConflictError('Journal')
 *   }
 *   await locks.renew(lease)
 * } finally {
 *   await locks.release(lease)
 * }
 * ```
 */
export class LeaseLockManager {
  private readonly store: LeaseLockStore
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: LeaseLockManagerOptions = {}) {
    this.store = options.store ?? new MemoryLeaseLockStore()
    this.ttlMs = validateTtl(options.ttlMs ?? 30_000)
    this.now = options.now ?? Date.now
  }

  async acquire(
    key: string,
    owner: string,
    options: LeaseAcquireOptions = {},
  ): Promise<Lease> {
    validateIdentifier('Lease key', key)
    validateIdentifier('Lease owner', owner)
    const ttlMs = validateTtl(options.ttlMs ?? this.ttlMs)
    const now = this.now()
    const lease = await this.store.acquire(key, owner, now, now + ttlMs)
    if (!lease) {
      const current = await this.store.get(key, now)
      throw new LeaseConflictError(key, current?.expiresAt)
    }
    return lease
  }

  async renew(lease: Lease, options?: LeaseAcquireOptions): Promise<Lease>
  async renew(
    key: string,
    owner: string,
    fenceToken: number,
    options?: LeaseAcquireOptions,
  ): Promise<Lease>
  async renew(
    leaseOrKey: Lease | string,
    ownerOrOptions?: string | LeaseAcquireOptions,
    fenceToken?: number,
    options: LeaseAcquireOptions = {},
  ): Promise<Lease> {
    let key: string
    let owner: string
    let token: number
    let opts: LeaseAcquireOptions
    if (typeof leaseOrKey === 'string') {
      key = leaseOrKey
      owner = ownerOrOptions as string
      token = fenceToken as number
      opts = options
    } else {
      key = leaseOrKey.key
      owner = leaseOrKey.owner
      token = leaseOrKey.fenceToken
      opts = (ownerOrOptions as LeaseAcquireOptions | undefined) ?? {}
    }
    validateIdentifier('Lease key', key)
    validateIdentifier('Lease owner', owner)
    if (!Number.isInteger(token) || token < 1) {
      throw new Error('Lease fenceToken must be a positive integer')
    }
    const ttlMs = validateTtl(opts.ttlMs ?? this.ttlMs)
    const now = this.now()
    const renewed = await this.store.renew(key, owner, token, now, now + ttlMs)
    if (!renewed) {
      throw new LeaseConflictError(key)
    }
    return renewed
  }

  async release(lease: Lease): Promise<boolean>
  async release(key: string, owner: string, fenceToken: number): Promise<boolean>
  async release(
    leaseOrKey: Lease | string,
    owner?: string,
    fenceToken?: number,
  ): Promise<boolean> {
    const key = typeof leaseOrKey === 'string' ? leaseOrKey : leaseOrKey.key
    const leaseOwner = typeof leaseOrKey === 'string' ? owner : leaseOrKey.owner
    const token = typeof leaseOrKey === 'string' ? fenceToken : leaseOrKey.fenceToken
    validateIdentifier('Lease key', key)
    validateIdentifier('Lease owner', leaseOwner ?? '')
    if (!Number.isInteger(token) || (token as number) < 1) {
      throw new Error('Lease fenceToken must be a positive integer')
    }
    return this.store.release(key, leaseOwner as string, token as number, this.now())
  }

  /** True only while this fence token is the active owner of the key. */
  async checkFence(key: string, fenceToken: number): Promise<boolean> {
    validateIdentifier('Lease key', key)
    if (!Number.isInteger(fenceToken) || fenceToken < 1) return false
    return this.store.checkFence(key, fenceToken, this.now())
  }

  /** Throws `LeaseConflictError` (409) when the fence is no longer current. */
  async assertFence(key: string, fenceToken: number): Promise<void> {
    if (!(await this.checkFence(key, fenceToken))) {
      throw new LeaseConflictError(key)
    }
  }

  async get(key: string): Promise<Lease | null> {
    validateIdentifier('Lease key', key)
    return this.store.get(key, this.now())
  }
}

export function createLeaseLockManager(
  options: LeaseLockManagerOptions = {},
): LeaseLockManager {
  return new LeaseLockManager(options)
}
