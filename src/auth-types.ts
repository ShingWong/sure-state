export interface Identity {
  id: string
  roles: string[]
  metadata?: Record<string, unknown>
  /**
   * Optional per-company role assignments. Roles listed for a company are
   * added to the global `roles` when a check carries that `companyId`.
   */
  companyRoles?: Record<string, string[]>
}

export interface Session {
  identity: Identity
  token: string
  expiresAt: number
  /**
   * MFA verification state. `false` means the session authenticated with a
   * first factor only and must complete `verifyMfa()` before `authenticate()`
   * returns an identity. Non-MFA sessions are verified (`true`).
   */
  mfaVerified?: boolean
  mfaVerifiedAt?: number
  mfaMethod?: 'totp' | 'recovery'
}

/**
 * Scoped authorization context passed to `AuthAdapter.can()`. The legacy
 * `entity` argument remains supported; `context` carries explicit accounting
 * scope (company, resource, minor-unit amount, resource creator).
 */
export interface AuthContext {
  companyId?: string
  resource?: string
  amountMinor?: number | bigint | string
  creatorId?: string
}

export interface AuthPolicyDecision {
  allowed: boolean
  reason: string
  matchedRoles?: string[]
}

export interface AuthPolicy {
  can(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): boolean | Promise<boolean>
  evaluate?(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): AuthPolicyDecision
}

export interface SessionStore {
  get(token: string): Promise<Session | undefined>
  set(token: string, session: Session): Promise<void>
  delete(token: string): Promise<void>
  cleanup(): Promise<number>
}

export type AuthEventType =
  | 'auth:login' | 'auth:failed' | 'auth:register'
  | 'auth:logout' | 'auth:session_expired'
  | 'auth:denied' | 'auth:unauthenticated'

export interface AuthEventPayload {
  'auth:login': { identity: Identity; ip?: string; timestamp: number }
  'auth:failed': { email?: string; ip?: string; reason: string; consecutiveFailures: number; timestamp: number }
  'auth:register': { identity: Identity; timestamp: number }
  'auth:logout': { identityId: string; timestamp: number }
  'auth:session_expired': { token: string; timestamp: number }
  'auth:denied': { identity: Identity | null; action: string; entityType?: string; reason: string; timestamp: number }
  'auth:unauthenticated': { action: string; timestamp: number }
}

export type AuthEventHandler<E extends AuthEventType> = (payload: AuthEventPayload[E]) => void

export interface AuthAdapter {
  readonly name: string
  login(credentials: Record<string, string>): Promise<Session>
  register(credentials: Record<string, string>): Promise<Session>
  logout(sessionToken: string): Promise<void>
  getSession(sessionToken: string): Promise<Session | null>
  authenticate(token: string): Promise<Identity | null>
  can(identity: Identity, action: string, entity?: unknown, context?: AuthContext): Promise<boolean>
  on: <E extends AuthEventType>(event: E, handler: AuthEventHandler<E>) => () => void
  emit?: <E extends AuthEventType>(event: E, payload: AuthEventPayload[E]) => void
}
