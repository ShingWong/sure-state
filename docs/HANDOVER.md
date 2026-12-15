# Handover — `sure-state` invariant spec

> From: sure-master hub · To: `sure-state` owner
> Project: `<sure-state checkout>`
> Brain: `sure-state` (existing; profile `balanced`, embed `lexical`)
> Wave: 1 · Status: handover

## Mission

Write the watertight invariant spec for client-server state synchronization:
what “server is the source of truth” means operationally, how the two sync
strategies differ, how conflicts/reconnects/events behave, and what happens
offline. This is the contract every generated admin console and agent tool
relies on.

## Brain-first rule

Before reading files:

```js
tools.positronic_info({ dir: "<sure-state checkout>" })
tools.positronic_recall({ dir: "<sure-state checkout>", text: "state sync server authority client-first server-first conflict reconnect offline" })
tools.positronic_query({ dir: "<sure-state checkout>", objects: true })
```

If the brain is empty, say so and continue. Use only this project brain.

## Research inputs

- `README.md`, `AGENTS.md`, `src/`, `test/`, `package.json`, `tsconfig`.
- Exports: `createEntityStore`, `createWebSocketClient`, `createTokenManager`,
  `createInspector`, `createEventBus`, metrics/OTel, logger, test utilities,
  cookie store, simple auth, `withAuth`, `createAgentTools`, `createMcpServer`,
  version stamps/`ConflictError`.
- Consumers: management console, sure-factor generated stores, any sure-mail
  admin UI. Record their assumptions.
- `sure-mail` local-first behavior and the brain/PEEP offline story as external
  context; do not import their schemas.

## Required invariants (minimum set)

Use IDs `SURE-STATE-*`:

1. **Server authority:** after any successful mutation, the store converges to
   the server’s post-mutation state; no stale cache is presented as current.
2. **Strategy semantics:** `client-first` and `server-first` have precise
   postconditions, including failure/rollback behavior.
3. **Conflict detection:** version stamps and `ConflictError` prevent lost
   updates; the caller can distinguish conflict from transport/validation
   failure.
4. **Fetch failure:** an error preserves the last known state and surfaces a
   stable error; it never silently empties the store.
5. **WebSocket ordering:** events are applied idempotently; reconnect/resume
   cannot duplicate or reorder mutations; a gap has a defined recovery.
6. **Offline/local-first:** the rule for offline mutations is explicit —
   prohibited, queued, or local-first with reconcile. “Server is source of
   truth” must not be contradicted by an implicit local cache.
7. **Auth/token:** refresh is single-flight; tokens are not logged, persisted in
   unsafe storage, or leaked to unrelated origins; cookie flags are explicit.
8. **Inspector/metrics:** bounded history/memory; no PII or secret capture;
   agent tools are read-only unless an action is explicitly authorized.
9. **MCP/JSON-RPC:** tool schemas and error shapes are stable; unknown methods
   fail closed.
10. **Portability:** zero runtime deps, framework-agnostic, SSR/no-DOM safe;
    TypeScript strict/noUncheckedIndexedAccess.
11. **Determinism:** action history and version stamps are monotonic and
    reproducible for the same event sequence.

## Deliverables

1. `docs/INVARIANTS.md` using the hub template.
2. `spec/invariants.yaml` with machine-readable entries.
3. `docs/HANDOVER.md` — this handover plus a short “what I did” note.
4. Hub report: enforced vs specified, evidence gaps, the offline decision,
   consumer assumptions, open questions, exact files changed.

## Constraints

- Do not commit or push.
- Do not change sync semantics to make a spec pass; record gaps.
- Do not add runtime dependencies.
- Keep `.positronic/` (already ignored) intact.
- No secrets/PII in examples; use `example.com`.

## Acceptance

- The offline rule is a decision, not an ambiguity.
- Conflict and reconnect invariants have negative tests or explicit evidence
  gaps.
- Every `hardened` invariant links to a real test.
- The hub can register the spec in `parts.yaml` without prose edits.

---

# What I did

## Outcome

Wrote the contract for `@shing.wong/sure-state@0.1.10` as 69 invariants:
**13 tested**, **26 implemented but untested**, **30 specified with a recorded
gap**. None are marked `hardened`; the evidence does not justify it. The
headline rule is explicit: **offline mutations are prohibited** — no queue, no
durable cache, no reconcile. “Server is source of truth” is not qualified by an
implicit local-first mode.

The spec describes what the code actually does, including the parts that are
weaker than the README implies:

- `client-first` is not optimistic-before-response; it applies the API result
  after the call resolves.
- `client-first` is single-writer only; `server-first` is the shared-writer
  contract.
- `server-first` re-fetches after every non-superseded mutation. If that
  re-fetch fails after the mutation committed, local state is explicitly
  unconverged (error surfaced, no rollback possible).

## Method

- Queried the per-project brain first (`positronic_info`, `positronic_recall`,
  `positronic_query`, `positronic_ask`). It contains prior codebase-map and
  release episodes; snippets were used as orientation, then every claim was
  verified against `src/` and passing tests. No sure-master brain was used.
- Read all public sources and the seven test files, plus CI/security gates.
- Read real consumers: `positronic/management/console` (`server-first`,
  version selector on `updated_at`, re-fetch-on-push), `sure-factor`
  (`generate-store.ts`), and `sure-mail` (local SQLite core behind
  `EntityApi`, `server-first`).
- Ran the suite: **69/69 passing** (`npm test`).
- Reproduced four gaps against `dist/` rather than inferring them:
  duplicate `created` push → two rows; `withAuth` wrapped `items` frozen at
  creation; a superseding push leaves `isLoading=true`; a slow fetch
  overwrites a newer client-first update.
- Did not modify sync semantics or add dependencies.

## What is enforced vs specified

| Status | Count | Meaning |
|---|---|---|
| `tested` | 13 | A passing test in this repo asserts the claim. |
| `implemented` | 26 | The code enforces it; no direct test. |
| `specified` | 30 | The contract is stated; the code does not yet enforce it (gap). |
| `hardened` | 0 | No adversarial/negative suite exists for these claims. |

Enforced highlights: server-first/list replacement, client-first success and
stale-version fencing, generation fencing, fetch-preserves-cache, zero runtime
deps, `/core` Node-free, strict TS, auth hashing/rate limit, `withAuth` denial,
read-only agent tools, MCP tool names, and deterministic state transitions.

## Evidence gaps (highest value first)

1. **WebSocket has no test file at all.** No duplicate/replay, ordering,
   reconnect, gap, malformed-frame, backoff, or token-URL test.
2. **TokenManager has no test file.** Single-flight, failure clearing,
   invalidate/re-login, and listener isolation are unverified.
3. **Metrics/OTel and cookie stores have no tests.** Bounds, escaping, units,
   PII, and cookie flags are unverified.
4. **Conflict boundary is untested.** No test maps a 409 to `ConflictError`
   through `createEntityStore`; stale responses resolve as success.
5. **Fetch failure with a preloaded list is untested;** the existing test
   starts empty, so “preserves last-known items” is code-only evidence.
6. **Inspector bounds/PII are untested;** the 200-record cap and detail
   truncation have no assertion.
7. **MCP negative paths are partial.** Unknown tool is tested; unknown method,
   parse error, notifications, and bad arguments are not.
8. **`withAuth` liveness is untested.** Tests assert denial/allow, not live
   `items` or rejection semantics.

## Explicit offline decision

**Offline mutations are prohibited.** The store has no outbox, queue, local
database, retry loop, or reconcile. A mutation always calls `EntityApi`; if the
transport is offline it rejects, sets `error`, and leaves `items` unchanged. A
reload starts empty and must `fetch()`. Offline reads are limited to the live
in-memory last-known list after a failed fetch.

A local-first host such as `sure-mail` is compatible only by making its local
core the authority behind `EntityApi` and using `server-first`. That is an
authority mapping, not offline sync; sure-state performs no reconcile on the
host's behalf. Adding a real outbox would be a new part/contract, not a
configuration flag.

## Consumer assumptions recorded

- **Management console:** every shared store is `server-first`; push payloads
  are treated only as a signal and trigger `fetch()`; version selectors use
  ISO `updated_at` strings; WS auth is via an httpOnly cookie (`getToken`
  returns `null`) because token-in-URL is unsafe.
- **sure-factor:** generates `createEntityStore` with `client-first` for the
  vibe tier and `server-first` + `versioning: true` for production; assumes
  `sure-state` import, `EntityApi` CRUD shape, and a `version`-style field.
- **sure-mail:** the local SQLite core is the source of truth; stores use
  `server-first` and expose only `list` for read-only views; unsupported writes
  reject loudly; `publish()` seeds via `setState`.
- **Agent hosts:** exactly five read-only tools; JSON-RPC over newline-delimited
  stdio; unknown methods/tools must fail closed.

## Open questions

The `OPEN-STATE-*` table in `docs/INVARIANTS.md` §11 has 12 items, including:
WS resume/gap contract, browser-safe WS/cookie subpath, store-level error
taxonomy, PII redaction hook, metrics bounds/units, `withAuth` live proxy,
server-first reconciliation after a failed re-fetch, and `created` dedupe.

## Files changed

- `docs/INVARIANTS.md` (new)
- `spec/invariants.yaml` (new)
- `docs/HANDOVER.md` (new; this file)

No source, test, package, or config changes. No commit, no push. `.positronic/`
left intact and ignored. No runtime dependencies added.


---

# 0.2.0 addendum — 2026-12-15

WO-2.2 added the Phase 3 host primitives as additive exports:
`MemorySessionStore` + `createSqlSessionStore` (token-hash lookup, SQLite/
Turso/PostgreSQL executor interface), scoped `AuthContext` on `AuthAdapter.can()`
with hierarchical RBAC + SoD `createRbacPolicy()`, zero-dependency RFC 6238 TOTP
MFA + single-use hashed recovery codes + `Session` MFA state, and generic
`LeaseLockManager` with monotonic `fenceToken` and `LeaseConflictError` (409).
`MemorySessionStore` remains the default; no runtime dependencies were added.
Evidence: `npm test` → 104 tests across 11 files, including the new
`session-store`, `rbac`, `mfa`, and `lease` suites.
