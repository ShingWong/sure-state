// SPDX-License-Identifier: MIT
import { randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import type {
  Identity,
  Session,
  SessionStore,
  AuthAdapter,
  AuthContext,
  AuthEventType,
  AuthEventPayload,
  AuthPolicy,
} from './auth-types.js'
import { MemorySessionStore } from './session-store.js'
import {
  consumeRecoveryCode,
  createTotpEnrollment,
  generateRecoveryCodes,
  verifyTotpCounter,
} from './mfa.js'

export interface SimpleAuthOptions {
  sessions?: {
    store?: SessionStore
    maxAgeMs?: number
  }
  passwordPolicy?: {
    minLength?: number
    requireUpper?: boolean
    requireDigit?: boolean
    requireSpecial?: boolean
  }
  rateLimit?: {
    maxAttempts?: number
    windowMs?: number
    banMs?: number
  }
  cookies?: {
    name?: string
    path?: string
    secure?: boolean
  }
  /** Optional declarative authorization policy (for example createRbacPolicy). */
  policy?: AuthPolicy
  /** Injectable clock in milliseconds (defaults to Date.now). */
  now?: () => number
  mfa?: {
    issuer?: string
    recoveryCodeCount?: number
    totp?: {
      digits?: number
      period?: number
      algorithm?: 'sha1' | 'sha256' | 'sha512'
      window?: number
    }
  }
}

export interface MfaEnrollmentResult {
  secret: string
  otpauthUri: string
  /** Plaintext recovery codes; returned once, only hashes are persisted. */
  recoveryCodes: string[]
}

export interface VerifyMfaOptions {
  method?: 'totp' | 'recovery'
  time?: number
}

export interface SimpleAuthAdapter extends AuthAdapter {
  enrollMfa(sessionToken: string): Promise<MfaEnrollmentResult>
  confirmMfa(sessionToken: string, code: string): Promise<Session>
  verifyMfa(sessionToken: string, code: string, options?: VerifyMfaOptions): Promise<Session>
  disableMfa(sessionToken: string, code: string): Promise<void>
  isMfaEnabled(identityId: string): boolean
}

interface UserRecord {
  id: string
  email: string
  passwordHash: string
  roles: string[]
  mfa?: {
    enabled: boolean
    secret?: string
    pendingSecret?: string
    recoveryCodeHashes: string[]
    pendingRecoveryCodeHashes?: string[]
    lastTotpCounter?: number
  }
}

function hashPassword(password: string): string {
  const salt = randomUUID()
  const hash = scryptSync(password, salt, 64).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':')
  const derived = scryptSync(password, salt!, 64).toString('hex')
  if (derived.length !== hash!.length) return false
  return timingSafeEqual(Buffer.from(derived), Buffer.from(hash!))
}

export function createSimpleAuth(options: SimpleAuthOptions = {}): SimpleAuthAdapter {
  const now = options.now ?? Date.now
  const maxAgeMs = options.sessions?.maxAgeMs ?? 86400_000  // 24h
  const sessionStore = options.sessions?.store ?? new MemorySessionStore()
  const minLength = options.passwordPolicy?.minLength ?? 8
  const requireUpper = options.passwordPolicy?.requireUpper ?? true
  const requireDigit = options.passwordPolicy?.requireDigit ?? true
  const requireSpecial = options.passwordPolicy?.requireSpecial ?? false
  const maxAttempts = options.rateLimit?.maxAttempts ?? 5
  const windowMs = options.rateLimit?.windowMs ?? 300_000  // 5 min
  const banMs = options.rateLimit?.banMs ?? 300_000
  const mfaIssuer = options.mfa?.issuer ?? 'Sure'
  const recoveryCodeCount = options.mfa?.recoveryCodeCount ?? 10
  const totpOptions = {
    digits: options.mfa?.totp?.digits ?? 6,
    period: options.mfa?.totp?.period ?? 30,
    algorithm: options.mfa?.totp?.algorithm ?? 'sha1',
    window: options.mfa?.totp?.window ?? 1,
  } as const
  const policy = options.policy

  // In-memory user store
  const users = new Map<string, UserRecord>()
  const usersById = new Map<string, UserRecord>()
  // Rate limit store: key (email or ip) → { attempts: number[], bannedUntil: number }
  const rateLimitStore = new Map<string, { attempts: number[]; bannedUntil: number }>()

  const listeners = new Map<string, Set<Function>>()

  function emit<E extends AuthEventType>(event: E, payload: AuthEventPayload[E]) {
    const handlers = listeners.get(event)
    if (handlers) for (const h of handlers) h(payload)
  }

  function on<E extends AuthEventType>(event: E, handler: (payload: AuthEventPayload[E]) => void): () => void {
    if (!listeners.has(event)) listeners.set(event, new Set())
    listeners.get(event)!.add(handler)
    return () => listeners.get(event)?.delete(handler)
  }

  function checkRateLimit(key: string): void {
    const timestamp = now()
    const entry = rateLimitStore.get(key) || { attempts: [], bannedUntil: 0 }
    if (entry.bannedUntil > timestamp) throw new Error('Account temporarily locked. Try again later.')
    // Clean old attempts
    entry.attempts = entry.attempts.filter(t => timestamp - t < windowMs)
    entry.attempts.push(timestamp)
    if (entry.attempts.length > maxAttempts) {
      entry.bannedUntil = timestamp + banMs
      rateLimitStore.set(key, entry)
      throw new Error('Account temporarily locked. Try again later.')
    }
    rateLimitStore.set(key, entry)
  }

  function validatePassword(password: string): void {
    if (password.length < minLength) throw new Error(`Password must be at least ${minLength} characters`)
    if (requireUpper && !/[A-Z]/.test(password)) throw new Error('Password must contain an uppercase letter')
    if (requireDigit && !/\d/.test(password)) throw new Error('Password must contain a digit')
    if (requireSpecial && !/[^a-zA-Z0-9]/.test(password)) throw new Error('Password must contain a special character')
  }

  function verifyUserTotp(user: UserRecord, code: string, timeMs: number): boolean {
    const secret = user.mfa?.secret
    if (!secret) return false
    const counter = verifyTotpCounter(secret, code, { ...totpOptions, time: timeMs })
    if (counter === null) return false
    const last = user.mfa?.lastTotpCounter
    if (last !== undefined && counter <= last) return false
    if (user.mfa) user.mfa.lastTotpCounter = counter
    return true
  }

  function consumeUserRecoveryCode(user: UserRecord, code: string): boolean {
    if (!user.mfa) return false
    const result = consumeRecoveryCode(code, user.mfa.recoveryCodeHashes)
    if (!result.valid) return false
    user.mfa.recoveryCodeHashes = result.remainingHashes
    return true
  }

  async function login(credentials: Record<string, string>): Promise<Session> {
    const email = credentials.email?.toLowerCase().trim()
    const password = credentials.password || ''
    if (!email) throw new Error('Email is required')
    const timestamp = now()
    checkRateLimit(email)
    const user = users.get(email)
    if (!user || !verifyPassword(password, user.passwordHash)) {
      const entry = rateLimitStore.get(email)
      emit('auth:failed', { email, reason: 'Invalid credentials', consecutiveFailures: entry?.attempts.length ?? 1, timestamp })
      throw new Error('Invalid credentials')
    }

    let mfaVerified = true
    let mfaMethod: 'totp' | 'recovery' | undefined
    if (user.mfa?.enabled) {
      mfaVerified = false
      const totpCode = credentials.mfaCode ?? credentials.totp
      const recoveryCode = credentials.recoveryCode
      if (totpCode) {
        if (!verifyUserTotp(user, totpCode, timestamp)) {
          emit('auth:failed', { email, reason: 'Invalid MFA code', consecutiveFailures: 1, timestamp })
          throw new Error('Invalid MFA code')
        }
        mfaVerified = true
        mfaMethod = 'totp'
      } else if (recoveryCode) {
        if (!consumeUserRecoveryCode(user, recoveryCode)) {
          emit('auth:failed', { email, reason: 'Invalid MFA code', consecutiveFailures: 1, timestamp })
          throw new Error('Invalid MFA code')
        }
        mfaVerified = true
        mfaMethod = 'recovery'
      }
    }

    const token = randomUUID()
    const identity: Identity = { id: user.id, roles: [...user.roles], metadata: { email: user.email } }
    const session: Session = {
      identity,
      token,
      expiresAt: timestamp + maxAgeMs,
      mfaVerified,
      ...(mfaVerified && user.mfa?.enabled
        ? { mfaVerifiedAt: timestamp, mfaMethod: mfaMethod ?? 'totp' }
        : {}),
    }
    await sessionStore.set(token, session)
    emit('auth:login', { identity, timestamp })
    return session
  }

  async function register(credentials: Record<string, string>): Promise<Session> {
    const email = credentials.email?.toLowerCase().trim()
    const password = credentials.password || ''
    if (!email) throw new Error('Email is required')
    if (users.has(email)) throw new Error('Email already registered')
    validatePassword(password)
    const id = randomUUID()
    const user: UserRecord = { id, email, passwordHash: hashPassword(password), roles: ['user'] }
    users.set(email, user)
    usersById.set(id, user)
    const timestamp = now()
    const token = randomUUID()
    const identity: Identity = { id, roles: ['user'], metadata: { email } }
    const session: Session = {
      identity,
      token,
      expiresAt: timestamp + maxAgeMs,
      mfaVerified: true,
    }
    await sessionStore.set(token, session)
    emit('auth:register', { identity, timestamp })
    return session
  }

  async function logout(sessionToken: string): Promise<void> {
    const session = await sessionStore.get(sessionToken)
    await sessionStore.delete(sessionToken)
    if (session) emit('auth:logout', { identityId: session.identity.id, timestamp: now() })
  }

  async function getSession(sessionToken: string): Promise<Session | null> {
    const session = await sessionStore.get(sessionToken)
    if (!session) return null
    if (session.expiresAt <= now()) {
      await sessionStore.delete(sessionToken)
      emit('auth:session_expired', { token: sessionToken, timestamp: now() })
      return null
    }
    return session
  }

  async function authenticate(token: string): Promise<Identity | null> {
    const session = await getSession(token)
    if (!session) return null
    // A session that still needs a second factor is not authenticated.
    if (session.mfaVerified === false) return null
    return session.identity
  }

  async function can(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): Promise<boolean> {
    if (policy) {
      return Boolean(await policy.can(identity, action, entity, context))
    }
    if (identity.roles.includes('admin')) return true
    // Default: owner-only for write operations
    if (action === 'create' || action === 'update' || action === 'delete') {
      const entityObj = entity as Record<string, unknown> | undefined
      if (entityObj && entityObj.ownerId && entityObj.ownerId !== identity.id) return false
    }
    return true
  }

  async function enrollMfa(sessionToken: string): Promise<MfaEnrollmentResult> {
    const session = await getSession(sessionToken)
    if (!session) throw new Error('Invalid or expired session')
    const user = usersById.get(session.identity.id)
    if (!user) throw new Error('User not found')
    if (user.mfa?.enabled) throw new Error('MFA is already enabled')
    const enrollment = createTotpEnrollment({
      accountName: user.email,
      issuer: mfaIssuer,
      digits: totpOptions.digits,
      period: totpOptions.period,
      algorithm: totpOptions.algorithm,
    })
    const recovery = generateRecoveryCodes(recoveryCodeCount)
    user.mfa = {
      enabled: false,
      pendingSecret: enrollment.secret,
      pendingRecoveryCodeHashes: recovery.hashes,
      recoveryCodeHashes: [],
    }
    return {
      secret: enrollment.secret,
      otpauthUri: enrollment.otpauthUri,
      recoveryCodes: recovery.codes,
    }
  }

  async function confirmMfa(sessionToken: string, code: string): Promise<Session> {
    const session = await getSession(sessionToken)
    if (!session) throw new Error('Invalid or expired session')
    const user = usersById.get(session.identity.id)
    if (!user) throw new Error('User not found')
    const pendingSecret = user.mfa?.pendingSecret
    if (!pendingSecret) throw new Error('No pending MFA enrollment')
    const timestamp = now()
    const counter = verifyTotpCounter(pendingSecret, code, { ...totpOptions, time: timestamp })
    if (counter === null) throw new Error('Invalid MFA code')
    user.mfa = {
      enabled: true,
      secret: pendingSecret,
      recoveryCodeHashes: user.mfa?.pendingRecoveryCodeHashes ?? [],
      lastTotpCounter: counter,
    }
    session.mfaVerified = true
    session.mfaVerifiedAt = timestamp
    session.mfaMethod = 'totp'
    await sessionStore.set(sessionToken, session)
    return session
  }

  async function verifyMfa(
    sessionToken: string,
    code: string,
    verifyOptions: VerifyMfaOptions = {},
  ): Promise<Session> {
    const session = await getSession(sessionToken)
    if (!session) throw new Error('Invalid or expired session')
    const user = usersById.get(session.identity.id)
    if (!user) throw new Error('User not found')
    if (!user.mfa?.enabled) throw new Error('MFA is not enabled')
    const timestamp = verifyOptions.time ?? now()
    const trimmed = String(code ?? '').trim()
    const method =
      verifyOptions.method ??
      (new RegExp(`^\\d{${totpOptions.digits}}$`).test(trimmed) ? 'totp' : 'recovery')
    let valid = false
    if (method === 'totp') {
      valid = verifyUserTotp(user, trimmed, timestamp)
    } else {
      valid = consumeUserRecoveryCode(user, trimmed)
    }
    if (!valid) throw new Error('Invalid MFA code')
    session.mfaVerified = true
    session.mfaVerifiedAt = timestamp
    session.mfaMethod = method
    await sessionStore.set(sessionToken, session)
    return session
  }

  async function disableMfa(sessionToken: string, code: string): Promise<void> {
    const session = await verifyMfa(sessionToken, code)
    const user = usersById.get(session.identity.id)
    if (!user) throw new Error('User not found')
    user.mfa = undefined
  }

  function isMfaEnabled(identityId: string): boolean {
    return Boolean(usersById.get(identityId)?.mfa?.enabled)
  }

  return {
    name: 'builtin',
    login, register, logout, getSession, authenticate, can, on,
    emit,
    enrollMfa, confirmMfa, verifyMfa, disableMfa, isMfaEnabled,
  }
}
