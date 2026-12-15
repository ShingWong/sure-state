// SPDX-License-Identifier: MIT
import type {
  AuthContext,
  AuthPolicy,
  AuthPolicyDecision,
  Identity,
} from './auth-types.js'

export type RbacEffect = 'allow' | 'deny'
export type RbacPattern = string | readonly string[]

export interface RbacPermissionRule {
  /** Action name, `*`, prefix wildcard (`journal:*`), or list of them. */
  action: RbacPattern
  /** Resource name; omitted or `*` matches every resource. */
  resource?: RbacPattern
  /** Company scope; omitted or `*` matches every company. */
  companyId?: RbacPattern
  /** Explicit deny overrides any allow. Defaults to allow. */
  effect?: RbacEffect
  /** Inclusive upper bound in minor units; requires context.amountMinor. */
  maxAmountMinor?: number | bigint | string
  /** Inclusive lower bound in minor units; requires context.amountMinor. */
  minAmountMinor?: number | bigint | string
  /**
   * Creator constraint for separation of duties:
   * `self` only allows the creator, `other` requires a different creator
   * (four-eyes), `any` (default) does not inspect creatorId.
   */
  creator?: 'any' | 'self' | 'other'
  /** Extra predicate; a throw fails closed. */
  when?: (context: RbacCheckContext) => boolean
}

export interface RbacRoleDefinition {
  /** Parent roles whose permissions are inherited transitively. */
  inherits?: string[]
  permissions?: RbacPermissionRule[]
}

export interface RbacSodRule {
  id?: string
  /** Mutually exclusive roles: holding two or more denies the check. */
  roles?: string[]
  /** Mutually exclusive duties: matching two or more denies the check. */
  permissions?: Array<{ action: string; resource?: string }>
  /** Human-readable reason surfaced by evaluate(). */
  reason?: string
}

export interface RbacPolicyOptions {
  roles: Record<string, RbacRoleDefinition>
  sod?: RbacSodRule[]
  /** Effect when no rule matches. Defaults to deny (fail closed). */
  defaultEffect?: RbacEffect
}

export interface RbacCheckContext {
  identity: Identity
  action: string
  resource?: string
  companyId?: string
  amountMinor?: number | bigint | string
  creatorId?: string
  entity?: unknown
  /** Effective roles held for this check (global + company-scoped). */
  roles: ReadonlySet<string>
}

export interface RbacPolicy extends AuthPolicy {
  can(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): boolean
  evaluate(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): AuthPolicyDecision
  effectiveRoles(identity: Identity, companyId?: string): string[]
}

function toArray(pattern: RbacPattern | undefined): string[] | null {
  if (pattern === undefined || pattern === '*') return null
  return typeof pattern === 'string' ? [pattern] : [...pattern]
}

function matchesPattern(pattern: RbacPattern | undefined, value: string | undefined): boolean {
  const values = toArray(pattern)
  if (values === null) return true
  if (value === undefined) return false
  for (const item of values) {
    if (item === '*') return true
    if (item.endsWith(':*')) {
      const prefix = item.slice(0, -1)
      if (value.startsWith(prefix)) return true
    } else if (item === value) {
      return true
    }
  }
  return false
}

function toAmount(value: number | bigint | string | undefined): bigint | null {
  if (value === undefined) return null
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null
    return BigInt(value)
  }
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) return null
  return BigInt(trimmed)
}

function ruleMatches(
  rule: RbacPermissionRule,
  ctx: RbacCheckContext,
): boolean {
  if (!matchesPattern(rule.action, ctx.action)) return false
  if (!matchesPattern(rule.resource, ctx.resource)) return false
  if (!matchesPattern(rule.companyId, ctx.companyId)) return false

  if (rule.maxAmountMinor !== undefined || rule.minAmountMinor !== undefined) {
    const amount = toAmount(ctx.amountMinor)
    if (amount === null) return false
    if (rule.minAmountMinor !== undefined) {
      const min = toAmount(rule.minAmountMinor)
      if (min === null || amount < min) return false
    }
    if (rule.maxAmountMinor !== undefined) {
      const max = toAmount(rule.maxAmountMinor)
      if (max === null || amount > max) return false
    }
  }

  const creatorRule = rule.creator ?? 'any'
  if (creatorRule === 'self') {
    if (ctx.creatorId === undefined || ctx.creatorId !== ctx.identity.id) return false
  } else if (creatorRule === 'other') {
    if (ctx.creatorId === undefined || ctx.creatorId === ctx.identity.id) return false
  }

  if (rule.when) {
    try {
      if (!rule.when(ctx)) return false
    } catch {
      return false
    }
  }
  return true
}

function capabilityMatches(
  permission: { action: string; resource?: string },
  rule: RbacPermissionRule,
  ctx: RbacCheckContext,
): boolean {
  if ((rule.effect ?? 'allow') !== 'allow') return false
  if (!matchesPattern(rule.action, permission.action)) return false
  if (permission.resource !== undefined) {
    if (!matchesPattern(rule.resource, permission.resource)) return false
  } else if (!matchesPattern(rule.resource, ctx.resource)) {
    return false
  }
  if (!matchesPattern(rule.companyId, ctx.companyId)) return false
  return true
}

function readStringField(entity: unknown, ...keys: string[]): string | undefined {
  if (!entity || typeof entity !== 'object') return undefined
  const record = entity as Record<string, unknown>
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Declarative hierarchical RBAC + Separation-of-Duties policy builder.
 *
 * - Roles inherit permissions transitively (`inherits`).
 * - Rules match action/resource/company by exact string, list, `*`, or
 *   `prefix:*`; explicit `deny` beats `allow`; the default is deny.
 * - Amount bounds require `context.amountMinor`; creator constraints require
 *   `context.creatorId`, so missing scope fails closed.
 * - SoD rules reject mutually exclusive roles and conflicting duties.
 */
export function createRbacPolicy(options: RbacPolicyOptions): RbacPolicy {
  const roles = options.roles
  const defaultEffect: RbacEffect = options.defaultEffect ?? 'deny'
  const sod = options.sod ?? []

  // Validate role graph up front: unknown parents and cycles fail closed.
  for (const [name, role] of Object.entries(roles)) {
    for (const parent of role.inherits ?? []) {
      if (!(parent in roles)) {
        throw new Error(`Role "${name}" inherits unknown role "${parent}"`)
      }
    }
  }
  for (const rule of sod) {
    for (const role of rule.roles ?? []) {
      if (!(role in roles)) {
        throw new Error(`SoD rule${rule.id ? ` "${rule.id}"` : ''} references unknown role "${role}"`)
      }
    }
  }

  const resolvedCache = new Map<string, RbacPermissionRule[]>()

  function resolveRole(name: string, trail: Set<string> = new Set()): RbacPermissionRule[] {
    const cached = resolvedCache.get(name)
    if (cached) return cached
    if (trail.has(name)) {
      throw new Error(`Role inheritance cycle detected at "${name}"`)
    }
    const role = roles[name]
    if (!role) return []
    const nextTrail = new Set(trail)
    nextTrail.add(name)
    const result: RbacPermissionRule[] = []
    for (const parent of role.inherits ?? []) {
      result.push(...resolveRole(parent, nextTrail))
    }
    result.push(...(role.permissions ?? []))
    resolvedCache.set(name, result)
    return result
  }

  for (const name of Object.keys(roles)) {
    resolveRole(name)
  }

  function effectiveRoles(identity: Identity, companyId?: string): string[] {
    const result = new Set<string>(identity.roles ?? [])
    if (companyId !== undefined) {
      const companyRoles = identity.companyRoles?.[companyId]
      if (Array.isArray(companyRoles)) {
        for (const role of companyRoles) result.add(role)
      }
    }
    return [...result]
  }

  function normalizeContext(
    identity: Identity,
    action: string,
    entity: unknown,
    context: AuthContext | undefined,
  ): RbacCheckContext {
    const companyId = context?.companyId ?? readStringField(entity, 'companyId')
    const creatorId = context?.creatorId ?? readStringField(entity, 'creatorId', 'ownerId')
    const resource = context?.resource
    const roleSet = new Set(effectiveRoles(identity, companyId))
    return {
      identity,
      action,
      ...(resource !== undefined ? { resource } : {}),
      ...(companyId !== undefined ? { companyId } : {}),
      ...(context?.amountMinor !== undefined ? { amountMinor: context.amountMinor } : {}),
      ...(creatorId !== undefined ? { creatorId } : {}),
      ...(entity !== undefined ? { entity } : {}),
      roles: roleSet,
    }
  }

  function evaluate(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): AuthPolicyDecision {
    const ctx = normalizeContext(identity, action, entity, context)
    const heldRoles = [...ctx.roles]

    // Separation of duties: roles.
    for (const rule of sod) {
      const conflictingRoles = rule.roles ?? []
      if (conflictingRoles.length >= 2) {
        const held = conflictingRoles.filter((role) => ctx.roles.has(role))
        if (held.length >= 2) {
          return {
            allowed: false,
            reason: rule.reason ?? `Separation of duties: conflicting roles ${held.join(', ')}`,
            matchedRoles: held,
          }
        }
      }
    }

    const allRules: Array<{ role: string; rule: RbacPermissionRule }> = []
    for (const role of heldRoles) {
      for (const rule of resolveRole(role)) {
        allRules.push({ role, rule })
      }
    }

    // Separation of duties: conflicting capabilities.
    for (const rule of sod) {
      const duties = rule.permissions ?? []
      if (duties.length >= 2) {
        let satisfied = 0
        const via: string[] = []
        for (const duty of duties) {
          const match = allRules.find(
            ({ rule: permission }) => capabilityMatches(duty, permission, ctx),
          )
          if (match) {
            satisfied++
            if (!via.includes(match.role)) via.push(match.role)
          }
        }
        if (satisfied >= 2) {
          return {
            allowed: false,
            reason: rule.reason ?? 'Separation of duties: conflicting duties',
            matchedRoles: via,
          }
        }
      }
    }

    let allowed = false
    const grantedBy = new Set<string>()
    for (const { role, rule } of allRules) {
      if (!ruleMatches(rule, ctx)) continue
      if ((rule.effect ?? 'allow') === 'deny') {
        return {
          allowed: false,
          reason: 'Explicit deny rule',
          matchedRoles: [role],
        }
      }
      allowed = true
      grantedBy.add(role)
    }

    if (allowed) {
      return {
        allowed: true,
        reason: 'Matched allow rule',
        matchedRoles: [...grantedBy],
      }
    }
    const fallback = defaultEffect === 'allow'
    return {
      allowed: fallback,
      reason: fallback ? 'Default allow' : 'No matching permission',
      matchedRoles: [],
    }
  }

  function can(
    identity: Identity,
    action: string,
    entity?: unknown,
    context?: AuthContext,
  ): boolean {
    return evaluate(identity, action, entity, context).allowed
  }

  return { can, evaluate, effectiveRoles }
}
