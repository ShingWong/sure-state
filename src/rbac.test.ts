// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest'
import { createRbacPolicy } from './rbac.js'
import { createSimpleAuth } from './auth-builtin.js'
import { withAuth } from './auth-store.js'
import { createTestStore } from './test-utils.js'
import type { Identity } from './auth-types.js'

const baseIdentity: Identity = { id: 'u1', roles: ['viewer'] }

describe('createRbacPolicy', () => {
  const policy = createRbacPolicy({
    roles: {
      viewer: {
        permissions: [
          { action: 'read', resource: '*' },
        ],
      },
      preparer: {
        inherits: ['viewer'],
        permissions: [
          { action: ['create', 'update'], resource: 'journal', creator: 'any' },
          { action: 'submit', resource: 'journal', creator: 'self' },
          { action: 'approve', resource: 'journal', maxAmountMinor: 100_000, creator: 'other' },
          { action: 'approve', resource: 'journal', minAmountMinor: 100_001 },
        ],
      },
      approver: {
        inherits: ['viewer'],
        permissions: [
          { action: 'approve', resource: 'journal', maxAmountMinor: 1_000_000, creator: 'other' },
          { action: 'post', resource: ['journal', 'journal:*'] },
        ],
      },
      companyAdmin: {
        permissions: [{ action: ['create', 'read', 'update', 'delete'], resource: 'journal', companyId: 'co-a' }],
      },
      auditor: {
        permissions: [{ action: 'read', resource: 'audit' }],
      },
      blocked: {
        permissions: [{ action: 'delete', resource: '*', effect: 'deny' }],
      },
    },
    sod: [
      { id: 'sod-roles', roles: ['preparer', 'approver'], reason: 'Preparer cannot approve' },
    ],
  })

  it('inherits permissions transitively', () => {
    const preparer: Identity = { id: 'u2', roles: ['preparer'] }
    expect(policy.can(preparer, 'read', undefined, { resource: 'account' })).toBe(true)
    expect(policy.can(preparer, 'create', undefined, { resource: 'journal' })).toBe(true)
  })

  it('supports action and resource wildcards', () => {
    const approver: Identity = { id: 'u3', roles: ['approver'] }
    expect(policy.can(approver, 'post', undefined, { resource: 'journal' })).toBe(true)
    expect(policy.can(approver, 'post', undefined, { resource: 'journal:2026-01' })).toBe(true)
    expect(policy.can(approver, 'post', undefined, { resource: 'journal' })).toBe(true)
    expect(policy.can(approver, 'post', undefined, { resource: 'invoice' })).toBe(false)
    const wildcardAction = createRbacPolicy({
      roles: {
        worker: { permissions: [{ action: 'journal:*', resource: 'journal' }] },
      },
    })
    const worker: Identity = { id: 'u3b', roles: ['worker'] }
    expect(wildcardAction.can(worker, 'journal:post', undefined, { resource: 'journal' })).toBe(true)
    expect(wildcardAction.can(worker, 'invoice:post', undefined, { resource: 'journal' })).toBe(false)
  })

  it('scopes permissions by companyId', () => {
    const admin: Identity = { id: 'u4', roles: ['companyAdmin'] }
    expect(policy.can(admin, 'create', undefined, { resource: 'journal', companyId: 'co-a' })).toBe(true)
    expect(policy.can(admin, 'create', undefined, { resource: 'journal', companyId: 'co-b' })).toBe(false)
    expect(policy.can(admin, 'create', undefined, { resource: 'journal' })).toBe(false)
  })

  it('adds company-scoped roles from identity.companyRoles', () => {
    const identity: Identity = {
      id: 'u5',
      roles: [],
      companyRoles: { 'co-a': ['viewer'] },
    }
    expect(policy.can(identity, 'read', undefined, { resource: 'journal', companyId: 'co-a' })).toBe(true)
    expect(policy.can(identity, 'read', undefined, { resource: 'journal', companyId: 'co-b' })).toBe(false)
    expect(policy.effectiveRoles(identity, 'co-a')).toEqual(['viewer'])
  })

  it('enforces amount bounds and fails closed without amount', () => {
    const preparer: Identity = { id: 'u6', roles: ['preparer'] }
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'someone-else', amountMinor: 50_000,
    })).toBe(true)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'someone-else', amountMinor: '100000',
    })).toBe(true)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'someone-else', amountMinor: 100_001n,
    })).toBe(true)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'someone-else',
    })).toBe(false)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'someone-else', amountMinor: 'not-a-number',
    })).toBe(false)
  })

  it('enforces creator self / other constraints', () => {
    const preparer: Identity = { id: 'u6', roles: ['preparer'] }
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'u6', amountMinor: 10,
    })).toBe(false)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', creatorId: 'u7', amountMinor: 10,
    })).toBe(true)
    expect(policy.can(preparer, 'approve', undefined, {
      resource: 'journal', amountMinor: 10,
    })).toBe(false)
    expect(policy.can(preparer, 'submit', undefined, {
      resource: 'journal', creatorId: 'u6',
    })).toBe(true)
    expect(policy.can(preparer, 'submit', undefined, {
      resource: 'journal', creatorId: 'u7',
    })).toBe(false)
  })

  it('can infer companyId and creatorId from the entity', () => {
    const preparer: Identity = { id: 'u6', roles: ['preparer'] }
    expect(policy.can(preparer, 'approve', { companyId: 'co-a', creatorId: 'u7' }, {
      resource: 'journal', amountMinor: 10,
    })).toBe(true)
  })

  it('denies mutually exclusive roles via SoD even when permissions allow', () => {
    const both: Identity = { id: 'u8', roles: ['preparer', 'approver'] }
    const decision = policy.evaluate(both, 'approve', undefined, {
      resource: 'journal', creatorId: 'u7', amountMinor: 10,
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('Preparer cannot approve')
  })

  it('supports permission-based SoD duty conflicts', () => {
    const dutyPolicy = createRbacPolicy({
      roles: {
        clerk: {
          permissions: [
            { action: 'create', resource: 'journal' },
            { action: 'approve', resource: 'journal' },
          ],
        },
        viewer: { permissions: [{ action: 'read', resource: '*' }] },
      },
      sod: [
        {
          id: 'duty-sod',
          permissions: [
            { action: 'create', resource: 'journal' },
            { action: 'approve', resource: 'journal' },
          ],
          reason: 'Cannot create and approve journals',
        },
      ],
    })
    const clerk: Identity = { id: 'u9', roles: ['clerk'] }
    expect(dutyPolicy.can(clerk, 'create', undefined, { resource: 'journal' })).toBe(false)
    expect(dutyPolicy.evaluate(clerk, 'create', undefined, { resource: 'journal' }).reason)
      .toContain('Cannot create and approve')
    expect(dutyPolicy.can({ id: 'u10', roles: ['viewer'] }, 'read', undefined, {
      resource: 'journal',
    })).toBe(true)
  })

  it('lets explicit deny override allow', () => {
    const blocked: Identity = { id: 'u11', roles: ['viewer', 'blocked'] }
    expect(policy.can(blocked, 'read', undefined, { resource: 'journal' })).toBe(true)
    expect(policy.can(blocked, 'delete', undefined, { resource: 'journal' })).toBe(false)
  })

  it('fails closed on unknown role, cycle, unknown SoD role, and throwing predicate', () => {
    expect(() => createRbacPolicy({
      roles: { child: { inherits: ['missing'] } },
    })).toThrow('unknown role')
    expect(() => createRbacPolicy({
      roles: { a: { inherits: ['b'] }, b: { inherits: ['a'] } },
    })).toThrow('cycle')
    expect(() => createRbacPolicy({
      roles: { a: {} },
      sod: [{ roles: ['a', 'missing'] }],
    })).toThrow('unknown role')
    const throwing = createRbacPolicy({
      roles: {
        user: {
          permissions: [{
            action: 'read',
            when: () => { throw new Error('boom') },
          }],
        },
      },
    })
    expect(throwing.can({ id: 'x', roles: ['user'] }, 'read')).toBe(false)
  })

  it('integrates with createSimpleAuth and withAuth context', async () => {
    const auth = createSimpleAuth({ policy })
    const session = await auth.register({ email: 'policy@example.test', password: 'StrongPass1!' })
    const identity: Identity = {
      ...session.identity,
      roles: ['preparer'],
    }
    expect(await auth.can(identity, 'approve', undefined, {
      resource: 'journal', creatorId: 'other-user', amountMinor: 500,
    })).toBe(true)
    expect(await auth.can(identity, 'approve', undefined, {
      resource: 'journal', creatorId: identity.id, amountMinor: 500,
    })).toBe(false)

    const scopedAuth = createSimpleAuth({
      policy: createRbacPolicy({
        roles: {
          editor: { permissions: [{ action: 'update', resource: 'journal', companyId: 'co-a' }] },
        },
      }),
    })
    const scopedSession = await scopedAuth.register({
      email: 'scoped@example.test',
      password: 'StrongPass1!',
    })
    const editor: Identity = { ...scopedSession.identity, roles: ['editor'] }

    const { store: deniedStore } = createTestStore([{ id: '1', name: 'Opening' }])
    const denied = withAuth(deniedStore, scopedAuth, () => Promise.resolve(editor), {
      resource: 'journal',
      getContext: () => ({ companyId: 'co-b', creatorId: 'u1', amountMinor: 10 }),
    })
    await denied.fetch()
    expect(await denied.update('1', { name: 'Denied' } as any)).toBeUndefined()
    expect(deniedStore.error).toContain('Access denied')
    expect(deniedStore.items[0]?.name).toBe('Opening')

    const { store: allowedStore } = createTestStore([{ id: '1', name: 'Opening' }])
    const allowed = withAuth(allowedStore, scopedAuth, () => Promise.resolve(editor), {
      resource: 'journal',
      getContext: () => ({ companyId: 'co-a', creatorId: editor.id, amountMinor: 10 }),
    })
    await allowed.fetch()
    const updated = await allowed.update('1', { name: 'Allowed' } as any)
    expect(updated?.name).toBe('Allowed')
    expect(allowedStore.items[0]?.name).toBe('Allowed')
  })

  it('exposes default deny and evaluated reasons', () => {
    const decision = policy.evaluate(baseIdentity, 'approve', undefined, {
      resource: 'journal', creatorId: 'u1', amountMinor: 1,
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('No matching permission')
    const allowDefault = createRbacPolicy({ roles: {}, defaultEffect: 'allow' })
    expect(allowDefault.can(baseIdentity, 'anything')).toBe(true)
  })
})
