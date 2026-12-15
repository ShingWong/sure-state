<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes to `@shing.wong/sure-state` are documented here. The package
follows Semantic Versioning and keeps zero runtime dependencies across every
release.

## [0.2.0] — 2026-12-15

### Added

- **Persistent SQL session store.** `createSqlSessionStore()` is a
  dialect-neutral reference `SessionStore` for SQLite, Turso/libSQL, and
  PostgreSQL. It accepts any `{ all(sql, params), run(sql, params) }` executor
  (including `@shing.wong/sure-store` drivers), hashes session tokens with
  SHA-256 before storage, never writes raw tokens to the database, and keeps
  `MemorySessionStore` as the default for `createSimpleAuth`.
- **Scoped RBAC + Separation of Duties.** `AuthAdapter.can()` now accepts an
  optional fourth `AuthContext` argument with `companyId`, `resource`,
  `amountMinor`, and `creatorId`. `createRbacPolicy()` adds hierarchical role
  inheritance, wildcard action/resource/company matching, minor-unit amount
  bounds, creator (`self` / `other`) constraints, explicit deny overrides,
  company-scoped roles via `Identity.companyRoles`, and role/duty SoD rules.
  `withAuth()` gained optional `resource` and `getContext` hooks.
- **TOTP MFA and recovery codes.** Zero-dependency RFC 6238 TOTP (HMAC-SHA1 by
  default, SHA-256/SHA-512 optional, drift window, base32, provisioning URI)
  plus salted-hash single-use recovery codes. `createSimpleAuth()` adds
  `enrollMfa`, `confirmMfa`, `verifyMfa`, `disableMfa`, and `isMfaEnabled`;
  `Session` carries `mfaVerified`, `mfaVerifiedAt`, and `mfaMethod`, and
  unverified sessions are not returned by `authenticate()`.
- **Generic lease locks.** `LeaseLockManager` (and
  `createLeaseLockManager`) provides `acquire`, `renew`, `release`,
  `checkFence`, and `assertFence` with monotonic fencing tokens. Expired or
  lost leases fail with `LeaseConflictError` (extends `ConflictError`, code
  `CONFLICT`, HTTP 409). `MemoryLeaseLockStore` is the default and
  `createSqlLeaseLockStore()` provides the atomic
  `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <= now RETURNING`
  reference for SQLite/Turso/PostgreSQL.

### Compatibility

- Additive minor release; existing `can(identity, action, entity?)` callers,
  `withAuth(store, auth, getIdentity)` callers, and `Session` consumers remain
  source-compatible. No runtime dependencies were added.

## [0.1.10] — 2026-11-19

- Field mutations (`updateField`), invariant spec (`docs/INVARIANTS.md`,
  `spec/invariants.yaml`), and the pinned `sure-ci-gate` workflow.
