# sure-state — invariant spec

> Status: specified
> Owner: sure-state owner agent · Version: 0.2.0 · License: MIT
> Depends on: none (the `sync` contract is owned here) · Consumers: `sure-factor`, `positronic-management/console`, `sure-mail`
> Brain: `sure-state` (`positronic_* --dir <sure-state checkout>`)

## 1. Purpose

`sure-state` provides a framework-agnostic, server-authoritative entity cache
for TypeScript clients. It owns one thing: the client-side projection of an
entity collection (`items`, `selectedId`, `isLoading`, `error`) plus the
machinery that keeps that projection honest — two declarative sync strategies,
version-stamp fencing, WebSocket push application, an action inspector,
metrics/OTel adapters, and read-only MCP tools. The server, reached through a
caller-supplied `EntityApi`, is the source of truth; the store never claims a
local write is durable until the API has accepted it.

This document is the contract that generated admin consoles, `sure-factor`
stores, and agent tooling may rely on. It distinguishes what the code actually
enforces from what is merely specified, and records every known gap instead of
loosening the claim.

## 2. Non-goals

- **Not an offline sync engine.** There is no outbox, mutation queue, CRDT,
  local database, or reconcile loop. The offline rule is *prohibited* (§5,
  `SURE-STATE-501`).
- **Not a server implementation.** `ConflictError`, `stampFor`, and
  `versionWhere` are helpers; the server must perform the compare-and-set and
  return 409/`CONFLICT`.
- **Not an HTTP client.** `EntityApi` is an adapter. Auth headers, retries,
  status-to-error mapping, and transport timeouts belong to the caller.
- **Not an auth system of record.** `createSimpleAuth` is an in-memory,
  single-process convenience for users/passwords; it ships an optional
  SQL-backed `SessionStore`, RBAC/SoD policy builder, and TOTP MFA primitives
  for single-host or reference deployments, but production identity providers
  still own user records. `createTokenManager` stores nothing; the caller owns
  persistence.
- **Not a UI framework.** No React dependency in the core path; the optional
  `react-devtools` subpath is the only React surface.
- **Not a metrics/Tracing backend.** Adapters emit into caller-provided
  collectors/spans.
- **Not a secret store.** Cookies and `localStorage` are never safe places for
  access/refresh tokens.

## 3. Owned state / forbidden state

| State | Owner | Notes |
|---|---|---|
| `items` (entity list cache) | this part | Last server-confirmed snapshot (server-first) or local application of an API response (client-first). Never a durable copy. |
| `selectedId` | this part | Local UI pointer; derived `selected` is always `items.find(id)`. |
| `isLoading`, `error` | this part | Per-store, last-operation status. No error code beyond a string. |
| `fetchGen`, `mutationGens` | this part | In-memory ordering fences; reset on `reset()`. |
| Action history | inspector | At most 200 records; presentation/debug only. |
| Counters/histograms/gauges | metrics collector | Caller-scoped; not persisted by this part. |
| Token pair | caller's storage | `TokenManager` reads/writes through callbacks; never persists or logs. |
| SimpleAuth users/sessions | `createSimpleAuth` process | Users/MFA secrets in memory; sessions in `MemorySessionStore` by default or a supplied SQL `SessionStore`. |
| Sessions (SQL adapter) | caller's SQL engine | Token hashes + session JSON + expiry; raw tokens never persisted. |
| Lease locks | `LeaseLockStore` (memory or SQL) | Active leases + monotonic `fenceToken`; released rows retained so tokens never regress. |
| Cookie values | browser `document.cookie` | Opt-in client preferences only; never tokens. |
| Server entity rows | server / consumer | Must never be written directly by this part. |
| Offline mutation queue | **nobody** | Forbidden state: it does not exist. |
| Durable local entity database | **nobody** | Forbidden; local-first hosts must put their core behind `EntityApi`. |

## 4. Public contracts

| Contract | Version | Shape | Consumers |
|---|---|---|---|
| `createEntityStore<T, TCreate, TUpdate>(config)` | 0.1.x | `EntityStore & { getState, setState, subscribe }` | `sure-factor`, management console, `sure-mail` |
| `EntityApi<T, TCreate, TUpdate>` | 0.1.x | `{ list, getById, create, update, updateField?, remove }` | all store consumers |
| `SyncStrategy` | 0.1.x | `'client-first' \| 'server-first'`, default `'client-first'` | generated stores |
| `PushEvent<T>` | 0.1.x | `{ type: 'created'\|'updated'\|'deleted', entity: T, field?: keyof T }` | WebSocket/onSubscribe |
| `stampFor`, `getVersion`, `versionWhere`, `ConflictError` | 0.1.x | `{ version }`; `CONFLICT`/409 | server handlers |
| `createTokenManager` | 0.1.x | `getAccessToken`, `refreshNow`, `invalidate`, `onStatusChange` | HTTP interceptors |
| `createInspector` | 0.1.x | `getActions`, `dump`, `setLogging`, `clear`, `onAction` | devtools, agent tools |
| `createMetricsCollector` / `attachMetrics` / `attachOtelSpans` | 0.1.x | Prometheus text / span attributes | `/metrics`, tracing |
| `createAgentTools` | 0.1.x | 5 named read-only tools | MCP clients |
| `createMcpServer` | 0.1.x | JSON-RPC 2.0 over newline-delimited stdio | agent hosts |
| `createCookieStore` / `syncToCookie` | 0.1.x | cookie-backed string map | client preferences |
| `withAuth(store, auth, getIdentity, options?)` | 0.1.x / 0.2.x | wrapped `EntityStore`; optional `{ resource, getContext }` | policy enforcement |
| `createSqlSessionStore` / `MemorySessionStore` | 0.2.x | dialect-neutral `SessionStore` over `{ all, run }` SQL executor | SQLite/Turso/PostgreSQL hosts |
| `createRbacPolicy` | 0.2.x | hierarchical RBAC + SoD `AuthPolicy` | accounting authorization |
| `generateTotp` / `verifyTotp` / `createTotpEnrollment` / recovery helpers | 0.2.x | RFC 6238 TOTP + hashed single-use recovery codes | MFA enrollment/approval |
| `LeaseLockManager` / `createSqlLeaseLockStore` | 0.2.x | acquire/renew/release/checkFence/assertFence, 409 on loss | period close, imports, exclusivity |

### Error taxonomy

| Condition | Surface | Code |
|---|---|---|
| API/transport/validation failure | mutation/fetch promise rejects with the original error; `store.error = err.message` or a stable `Failed to <op> <name>` fallback | none (no store-level code) |
| Optimistic-concurrency conflict | `ConflictError`, only if the `EntityApi` maps the server 409 to it | `err.code === 'CONFLICT'`, `err.statusCode === 409` |
| Version fencing (stale response/push) | silently ignored; promise still resolves | none — see `SURE-STATE-205` |
| `withAuth` denial | promise **resolves `undefined`** for create/update/updateField; `void` for delete; `error` set | none — see `SURE-STATE-610` |
| MCP unknown method/tool | JSON-RPC error | `-32601` |
| MCP before `initialize` | JSON-RPC error | `-32000` |
| MCP tool handler throws | JSON-RPC error | `-32603` |
| MCP malformed JSON | silently ignored (spec requires `-32700`) | none — see `SURE-STATE-805` |

Versioning rule: `0.1.x` minor releases are additive; tool names, the
`ConflictError` code/status, `PushEvent` field names, and the `EntityApi`
method names are compatibility surfaces. Removing or renaming any of them is a
breaking change.

## 5. Invariants

Type is one of `safety`, `security`, `compat`, `liveness`, `determinism`.
Status `tested` means a passing test in this repo asserts the claim;
`implemented` means the code enforces it without a direct test; `specified`
means the contract is stated but the code does **not** yet enforce it (a
recorded gap). No invariant is `hardened` (see §10). In the table,
*Enforcement* cites the enforcing code path (or its absence); *Evidence* cites
a runnable test target.

### 5.1 Authority and sync strategies

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-101` | Every `server-first` mutation that is not superseded by a newer push/generation (`create`, `update`, `updateField`, `delete`) awaits a full `fetch()` and resolves only after `items` equals that list response. | safety | `src/create-entity-store.ts:123-244` | `src/create-entity-store.test.ts:94`, `:128` | implemented |
| `SURE-STATE-102` | `client-first` applies nothing before the API resolves; on a non-superseded success `create` prepends the returned entity, `update`/`updateField` replace the matching row with the newer-versioned response, and `delete` removes the row and clears `selectedId` if it matched. | safety | `src/create-entity-store.ts:123-244` | `src/create-entity-store.test.ts:82`, `:107`, `:117`, `:138`; `src/field-mutations.test.ts:56` | tested |
| `SURE-STATE-103` | For a non-superseded call, if the API rejects, `items`/`selectedId` are unchanged, `isLoading` is `false`, `error` is the message (or stable fallback), and the promise rejects. A superseded call still rejects but must not overwrite the current error. | safety | `src/create-entity-store.ts:140-143`, `:170-175`, `:216-221`, `:240-243` | `src/create-entity-store.test.ts:150` (fetch only) | implemented |
| `SURE-STATE-104` | If a `server-first` mutation succeeds but its follow-up `fetch()` fails, the store does **not** apply the mutation locally; it reports the fetch error and rejects. The server may already be committed, so local state is explicitly unconverged until a later successful fetch. | safety | `src/create-entity-store.ts:133-136`, `:164-166`, `:210-212`, `:235-237` | none | implemented |
| `SURE-STATE-105` | `fetch()` replaces the list wholesale (no merge); `selected` is always derived from `items` and `selectedId`; a failed fetch never writes an empty list. | safety | `src/create-entity-store.ts:95-107`, `:316-319` | `src/create-entity-store.test.ts:52`, `:68`, `:150` | tested |
| `SURE-STATE-106` | Per-entity mutation generations drop a late `update`/`updateField` response or error when a newer local mutation or push already claimed that entity; `reset()` invalidates in-flight work. | safety | `src/create-entity-store.ts:35-61`, `:147-175`, `:182-221`, `:296-301` | `src/field-mutations.test.ts:107`, `:177`, `:193`, `:212` | tested |
| `SURE-STATE-107` | `client-first` is only valid for a single writer; it converges to the API response, not necessarily the server's post-mutation state, and therefore does not satisfy server authority under concurrent writers. Shared/collaborative entities MUST use `server-first`. The library does not detect a second writer. | safety | documentation contract only | `README.md:105-127` | specified |

### 5.2 Conflicts and version stamps

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-201` | Version fencing is active only when `versioning: true`; `versionSelector` (default `e => e.version`) is the sole source, and a missing/undefined version is never compared. | safety | `src/create-entity-store.ts:23-26`, `:63-84` | `src/field-mutations.test.ts:56`, `:165` | tested |
| `SURE-STATE-202` | A client-first response or push whose version is strictly older than the cached version must not overwrite the cached row. | safety | `src/create-entity-store.ts:77-84`, `:155-163`, `:201-209`, `:270-276` | `src/field-mutations.test.ts:129`, `:140`, `:151` | tested |
| `SURE-STATE-203` | Equal versions are not rejected as stale (reapplying the same payload is idempotent); mixed version types (`number` vs `string`) are not compared rather than guessed; string comparison is lexicographic. | safety | `src/create-entity-store.ts:77-84` | none | implemented |
| `SURE-STATE-204` | `ConflictError` has `name='ConflictError'`, `code='CONFLICT'`, `statusCode=409`, and a non-empty message; `versionWhere` emits `version = <numeric>` from `getVersion`. | compat | `src/version-stamp.ts:44-59` | none | implemented |
| `SURE-STATE-205` | A caller must be able to distinguish a version conflict from transport/validation failure at the **store** boundary, and a stale write response must not resolve as an ordinary success. | safety | none — store copies only `err.message` and stale responses resolve normally | none | specified |
| `SURE-STATE-206` | `updateField` sends the cached version as `expectedVersion` to a dedicated endpoint (config-level first, then `api.updateField`), and `undefined` when versioning is off or the row is absent. | safety | `src/create-entity-store.ts:182-197` | `src/field-mutations.test.ts:56`, `:69`, `:81` | tested |
| `SURE-STATE-207` | Version numbers are server-owned and monotonically increasing per entity; this library never invents, increments, or persists them. `getVersion` coerces numeric strings via `parseInt` (so non-numeric string versions become `0`). | safety | `src/version-stamp.ts:6-14` | none | specified |

### 5.3 Fetch failure and read consistency

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-301` | A failed `fetch()` preserves the last known `items`, sets `isLoading=false`, sets a non-empty `error` (`err.message` or stable `Failed to fetch <name>`), and rejects; it never silently empties the store. | safety | `src/create-entity-store.ts:95-107`, `:43-45` | `src/create-entity-store.test.ts:150` (starts empty) | implemented |
| `SURE-STATE-302` | Only the newest `fetch()` may commit; an older fetch that resolves or rejects after a newer one started is ignored. | safety | `src/create-entity-store.ts:96`, `:100-104` | none | implemented |
| `SURE-STATE-303` | `fetchById(id)` calls `api.getById(id)` and then a full `fetch()`; the single-entity response is never trusted as the list. | safety | `src/create-entity-store.ts:109-121` | none | implemented |
| `SURE-STATE-304` | A fetch that began before a successful mutation must not overwrite that mutation's newer local result with an older server snapshot. | safety | none — `fetchGen` fences fetch-vs-fetch only, not fetch-vs-mutation | none | specified |

### 5.4 WebSocket push, ordering, and reconnect

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-401` | `applyPushEvent` applies `created` by prepending, `updated` by replacing the matching row (version-fenced), and `deleted` by removing the row and clearing `selectedId` when it matches. | safety | `src/create-entity-store.ts:254-294` | `src/field-mutations.test.ts:151` (updated only) | implemented |
| `SURE-STATE-402` | Re-delivery of the same `created` event (or a reconnect replay) must not create a duplicate row; an entity id is unique in `items`. | safety | none — `created` always prepends; duplicates confirmed at runtime | none | specified |
| `SURE-STATE-403` | With versioning on, `updated`/`deleted` are idempotent for the same entity/version; events are applied synchronously in transport arrival order; version fencing, not sequence numbers, rejects stale updates. With versioning off, arrival order wins. | safety | `src/create-entity-store.ts:254-294`, `src/websocket.ts:126-133` | `src/field-mutations.test.ts:151` | implemented |
| `SURE-STATE-404` | A reconnect must not duplicate or reorder mutations; if the server can replay, the client must deduplicate by event id or resync to a server snapshot. | safety | none — no event id, resume token, or snapshot resync exists | none | specified |
| `SURE-STATE-405` | A gap (disconnect, malformed burst, or unknown sequence) has a defined recovery: fetch the authoritative list before presenting the cache as current. | safety | none — no gap detection and no reconnect hook in the store | none | specified |
| `SURE-STATE-406` | Access tokens must never be placed in a WebSocket URL/query string (proxy logs, browser history, referrers). | security | none — `?token=` is appended on every connect | `src/websocket.ts:111-112` | specified |
| `SURE-STATE-407` | A malformed frame, missing `entityType`, or thrown subscriber is dropped without mutating store state or breaking other subscribers. | safety | `src/websocket.ts:83-103`, `:126-133` | none | implemented |
| `SURE-STATE-408` | Status transitions are `connecting → connected → disconnected → failed`; reconnect delay is `reconnectDelay × 1.5^n`; the default cap is 10 attempts (`0` = unlimited); `disconnect()` is terminal and clears the pending timer. | liveness | `src/websocket.ts:73-76`, `:135-176` | none | implemented |
| `SURE-STATE-409` | When a push supersedes an in-flight mutation, the mutation's early return must still settle `isLoading=false`. | liveness | none — early return skips `setState`; stuck `true` confirmed at runtime | none | specified |

### 5.5 Offline / local-first decision

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-501` | **Offline mutations are prohibited.** Every mutation calls the `EntityApi` directly; a network/offline failure rejects, sets `error`, and leaves `items` unchanged. There is no queue and no local-first apply. | safety | `src/create-entity-store.ts:123-244` (no queue/persistence code); decision recorded here | `src/create-entity-store.test.ts:150` (failure path) | implemented |
| `SURE-STATE-502` | The store holds no durable cache, outbox, or write log; a page reload starts from `items: []` and must `fetch()`. Offline reads therefore survive only within the live in-memory store. | safety | `src/create-entity-store.ts:28-33`; no storage/DB import | `src/no-runtime-deps.test.ts:54-60` | implemented |
| `SURE-STATE-503` | After a failed fetch, last-known `items` remain readable in memory and are never replaced by `[]`; writes remain prohibited until the API succeeds. | safety | `src/create-entity-store.ts:47-49`, `:102-106` | none | implemented |
| `SURE-STATE-504` | A local-first host (e.g. `sure-mail`'s SQLite core) makes its local core the authority by putting it behind `EntityApi` and using `server-first`; that is an authority mapping, **not** offline sync, and this library performs no reconcile. | compat | consumer contract only | `sure-mail/packages/ui/src/store/stores.ts:1-31` (external consumer) | specified |

### 5.6 Auth and token safety

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-601` | Concurrent `getAccessToken()`/`refreshNow()` calls share one in-flight refresh promise (single-flight); a successful refresh writes the new pair once. | safety | `src/auth.ts:79`, `:104-134` | none | implemented |
| `SURE-STATE-602` | A refresh failure clears tokens, emits `'expired'`, and rejects with `Token refresh failed`; no stale access token is returned afterwards. | security | `src/auth.ts:108-133` | none | implemented |
| `SURE-STATE-603` | `TokenManager` never logs, serializes, or persists tokens; it only calls the caller's `getTokens`/`setTokens`/`clearTokens`. | security | `src/auth.ts:69-149`; no storage/console import | none | implemented |
| `SURE-STATE-604` | `invalidate()` clears tokens and prevents an already in-flight refresh from writing tokens afterwards; after a new login, an explicit `refreshNow()` must work again (not stay permanently cancelled). | safety | safety half enforced (`src/auth.ts:80`, `:119`, `:136-140`); `cancelled` is never reset, so liveness half fails | none | specified |
| `SURE-STATE-605` | A throwing status listener must not abort a refresh or prevent token rotation; listeners are isolated. | liveness | none — `notify` invokes listeners without try/catch | none | specified |
| `SURE-STATE-606` | Cookie writes set explicit `path`, `max-age`, `SameSite`, and `Secure` when requested; `Secure` defaults to `false` and the store is not a secret store. | security | `src/cookie-store.ts:105-117`, `:26-41` | none | implemented |
| `SURE-STATE-607` | `createSimpleAuth` hashes with `scrypt` + per-user random salt, verifies with `timingSafeEqual`, and rate-limits login attempts (`maxAttempts`, `windowMs`, `banMs`). | security | `src/auth-builtin.ts:42-53`, `:84-97` | `src/auth-builtin.test.ts:5`, `:21`, `:54` | tested |
| `SURE-STATE-608` | Auth audit events must not contain raw session tokens, passwords, or hashes; consumers may forward events to telemetry. | security | none — `auth:session_expired` emits the raw `token` | `src/auth-builtin.ts:152` | specified |
| `SURE-STATE-609` | `withAuth` denial performs no mutation, leaves the underlying store unchanged, and reports the denial through `error`/`auth:denied`. | safety | `src/auth-store.ts:11-25`, `:28-74` | `src/auth-store.test.ts:17`, `:32`, `:41`, `:70` | tested |
| `SURE-STATE-610` | `withAuth` must preserve the live `EntityStore` read surface (`items`, `isLoading`, `error`, `selected`) and reject denied writes rather than resolving `undefined`. | compat | none — object spread snapshots getters and denials resolve `undefined`; both confirmed at runtime | none | specified |
| `SURE-STATE-611` | The SimpleAuth session map is bounded by expiry and cleaned without caller action; expired sessions are not returned. | safety | partial — expiry checked on read, `cleanup()` exists but is never scheduled; map is process-lifetime | `src/auth-builtin.ts:27-40`, `:147-156` | specified |

### 5.7 Inspector, metrics, and agent tools

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-701` | The inspector keeps at most 200 action records (FIFO) and returns at most the last 20 in `dump().recentActions`. | liveness | `src/inspector.ts:79`, `:95-96`, `:133` | none | implemented |
| `SURE-STATE-702` | Every recorded field is size-bounded: action `detail` ≤ 200 characters and timestamps/durations are finite; no unbounded error message or entity id is retained. | liveness | partial — create detail is sliced to 200, but error `detail` and `id=${id}` are unbounded | `src/inspector.ts:146`, `:156`, `:159`, `:169` | specified |
| `SURE-STATE-703` | Action records, metrics labels, and logs contain no PII or secrets (entity payloads, emails, tokens, auth headers). | security | none — create records `JSON.stringify(data).slice(0,200)`; errors may embed payloads | `src/inspector.ts:156`; `src/logger.ts:87` | specified |
| `SURE-STATE-704` | `inspector.dump()` metadata is accurate: `entity` is the configured store name, `sync` the configured strategy, `versioning` the configured flag. | compat | none — `sync:'client-first'`/`versioning:false` are hardcoded and `entity` uses constructor name; `entityName` is always `'entity'` | `src/inspector.ts:119-135`, `:144` | specified |
| `SURE-STATE-705` | Metrics memory is bounded independently of request volume: histogram sample arrays have a fixed cap and label cardinality is bounded or documented. | liveness | none — `observe()` appends forever and the maps accept unbounded keys | `src/instrumentation.ts:40-72` | specified |
| `SURE-STATE-706` | Prometheus output escapes label values, emits one `HELP`/`TYPE` per metric family, and uses correct units (`_seconds` values are seconds, gauges report real values). | compat | none — values are unescaped, HELP repeats per label set, ms is labelled `_duration_seconds`, and the items gauge is always `0` | `src/instrumentation.ts:85-133`, `:158-163` | specified |
| `SURE-STATE-707` | OTel span attributes contain no PII/secrets and mark failures; `sure-state.detail` is either omitted or redacted. | security | none — `detail` (possible create payload/error) is set on the span | `src/instrumentation.ts:210-220` | specified |
| `SURE-STATE-708` | Agent tools are read-only: no handler mutates a store, inspector, metrics collector, or cookie. | safety | `src/agent-tools.ts:34-165` (read-only handlers) | `src/agent-tools.test.ts:66`, `:87`, `:112` | implemented |
| `SURE-STATE-709` | Agent tool output is bounded: `get_store_state` must not return an unbounded item list, and `limit` is clamped to the inspector bound. | liveness | none — `get_store_state` returns every item; `limit` is unbounded/accepts negatives | `src/agent-tools.ts:64-101` | specified |

### 5.8 MCP / JSON-RPC

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-801` | The tool set is exactly `list_stores`, `get_store_state`, `get_action_history`, `dump_report`, `get_metrics`, with stable names. | compat | `src/agent-tools.ts:37-163` | `src/agent-tools.test.ts:143` | tested |
| `SURE-STATE-802` | Unknown JSON-RPC methods fail closed with `-32601`; unknown tool names fail closed with `-32601`; no unknown handler is invoked. | security | `src/create-mcp-server.ts:109-113`, `:136-138` | `src/agent-tools.test.ts:200` (tool only) | implemented |
| `SURE-STATE-803` | `tools/list` and `tools/call` before `initialize` fail closed with `-32000` and do not execute a handler. | security | `src/create-mcp-server.ts:84-107` | none | implemented |
| `SURE-STATE-804` | MCP errors have a stable `{ code: number, message: string }` shape; no stack trace, secret, or unbounded payload is returned. | compat | `src/create-mcp-server.ts:52-54`, `:126-132` | none | implemented |
| `SURE-STATE-805` | Malformed JSON produces JSON-RPC `-32700` (id `null`), not silence. | compat | none — parse errors are swallowed | `src/create-mcp-server.ts:57-62` | specified |
| `SURE-STATE-806` | Notifications (no `id`) never receive a response, including unknown methods. | compat | none — unknown notifications respond with an object lacking `id` | `src/create-mcp-server.ts:64-138` | specified |
| `SURE-STATE-807` | `tools/call` validates `arguments` against the declared `inputSchema` and returns a structured tool error (`isError`) rather than a protocol error for bad input. | safety | none — args are cast and handlers throw; no schema validation | `src/create-mcp-server.ts:108-133` | specified |

### 5.9 Portability

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-901` | The package ships zero runtime dependencies; only an optional React peer exists for the devtools subpath. | compat | `package.json:47-60` | `src/no-runtime-deps.test.ts:27`, `:39` | tested |
| `SURE-STATE-902` | `@shing.wong/sure-state/core` exports the store surface and its module graph contains no Node builtins. | compat | `src/core.ts:17-29` | `src/no-runtime-deps.test.ts:49`, `:54`, `:62` | tested |
| `SURE-STATE-903` | `createEntityStore` is SSR-safe: constructing, fetching, subscribing, and applying push events touch no `window`, `document`, timer, or storage API. | compat | `src/create-entity-store.ts`, `src/store.ts` (pure JS) | none | implemented |
| `SURE-STATE-904` | `createWebSocketClient` requires a global `WebSocket` and timers; it must not be constructed during SSR. Constructing it where `WebSocket` is absent falls into the reconnect loop. | compat | `src/websocket.ts:105-162`, `:189-190` | none | specified |
| `SURE-STATE-905` | Every browser-safe client API (including WebSocket and cookie stores) is reachable from a subpath that statically imports no Node builtins; the full entry is Node-only. | compat | none — `/core` omits WebSocket/cookie, while the full entry statically imports `node:crypto` (and dynamically `readline`) | `src/index.ts:5-16`; `src/core.ts:17-29` | specified |
| `SURE-STATE-906` | TypeScript compiles under `strict` + `noUncheckedIndexedAccess`; output is ESM, `engines.node >=20`, and `sideEffects:false`. | compat | `tsconfig.json:10-13`, `package.json:6`, `:15-19` | CI `npm run lint`/`npm run build` (`ci.yml:35-39`) | tested |

### 5.10 Determinism

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-1001` | Action ids are monotonic and reproducible for the same per-store event sequence (no cross-store/global counter). | determinism | none — module-global `actionIdCounter` is shared by all inspectors | `src/inspector.ts:58-62` | specified |
| `SURE-STATE-1002` | For a fixed ordered event sequence (fetch/mutation/push/reset), the resulting `items`, versions, generations, and error state are deterministic. | determinism | `src/create-entity-store.ts` (no randomness in state transitions) | `src/field-mutations.test.ts:107`, `:177`, `:212` | tested |
| `SURE-STATE-1003` | Metrics output is byte-stable for the same observations: metric families sorted, labels escaped and sorted by code point (not locale), quantiles deterministic. | determinism | none — Map insertion order and `localeCompare` drive output | `src/instrumentation.ts:46-53`, `:95-133` | specified |
| `SURE-STATE-1004` | Version stamps increase monotonically per entity under the server's compare-and-set; this library never decrements or reuses a version. | determinism | `src/version-stamp.ts` (helpers only) | none | specified |
| `SURE-STATE-1005` | Wall-clock fields (`timestamp`, `durationMs`, metric observations) are excluded from determinism claims; only ids and state transitions are reproducible. | determinism | documentation contract | `src/inspector.ts:91-93` | implemented |

### 5.11 Phase 2 extensions (0.2.0)

| ID | Statement | Type | Enforcement | Evidence | Status |
|---|---|---|---|---|---|
| `SURE-STATE-1101` | `createSqlSessionStore` hashes tokens with SHA-256 for lookup, never stores the raw token, upserts/deletes/cleans expired rows, and supports `?`/`$` placeholders and validated table names; `MemorySessionStore` remains the default. | safety | `src/session-store.ts` | `src/session-store.test.ts` | tested |
| `SURE-STATE-1102` | `AuthAdapter.can(identity, action, entity?, context?)` accepts scoped `AuthContext` (`companyId`, `resource`, `amountMinor`, `creatorId`) while remaining backward-compatible; `withAuth` forwards optional `resource`/`getContext`. | compat | `src/auth-types.ts`, `src/auth-builtin.ts`, `src/auth-store.ts` | `src/auth-store.test.ts`, `src/rbac.test.ts` | tested |
| `SURE-STATE-1103` | `createRbacPolicy` resolves transitive role inheritance, matches exact/list/wildcard actions/resources, lets explicit deny override allow, defaults to deny, and rejects unknown parents, cycles, and throwing predicates by failing closed. | safety | `src/rbac.ts` | `src/rbac.test.ts` | tested |
| `SURE-STATE-1104` | RBAC rules enforce company scope (rule `companyId` and `identity.companyRoles[companyId]`), minor-unit amount bounds, and creator `self`/`other` constraints; missing or unparseable scope fails closed. | safety | `src/rbac.ts` | `src/rbac.test.ts` | tested |
| `SURE-STATE-1105` | SoD rules deny mutually exclusive held roles and conflicting duties (both role and permission SoD). | security | `src/rbac.ts` | `src/rbac.test.ts` | tested |
| `SURE-STATE-1106` | TOTP matches RFC 6238 SHA-1 vectors, supports SHA-256/SHA-512 and custom period/digits, verifies only within the drift window with constant-time comparison, and rejects malformed codes. | security | `src/mfa.ts` | `src/mfa.test.ts` | tested |
| `SURE-STATE-1107` | Recovery codes are returned once as plaintext and stored only as salted hashes; verification is constant-time and `consumeRecoveryCode` removes the matched hash so reuse fails. | security | `src/mfa.ts`, `src/auth-builtin.ts` | `src/mfa.test.ts` | tested |
| `SURE-STATE-1108` | `Session` carries `mfaVerified`, `mfaVerifiedAt`, and `mfaMethod`; MFA-enabled logins start `mfaVerified: false`, `authenticate()` returns null until `verifyMfa()` succeeds, and TOTP replay is rejected. | security | `src/auth-types.ts`, `src/auth-builtin.ts` | `src/mfa.test.ts` | tested |
| `SURE-STATE-1109` | `LeaseLockManager` acquire/renew/release/checkFence/assertFence use monotonic `fenceToken`s, allow re-acquisition after expiry/release with a higher token, and surface held or lost leases as `LeaseConflictError` (`ConflictError`, code `CONFLICT`, status 409). | safety | `src/lease.ts` | `src/lease.test.ts` | tested |
| `SURE-STATE-1110` | `createSqlLeaseLockStore` uses one atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <= now RETURNING` statement, keeps released rows with `expires_at = 0` so fence tokens never regress, and supports `?`/`$` placeholders and validated table names. | safety | `src/lease.ts` | `src/lease.test.ts` | tested |

## 6. Bounds and concurrency

| Resource | Bound | Notes |
|---|---|---|
| Inspector records | 200 | FIFO; `clear()` empties; `getActions()` returns the live array. |
| Inspector `recentActions` | 20 | `dump()` only. |
| Inspector create `detail` | 200 chars | `JSON.stringify(data).slice(0,200)`. Error `detail` and `id=${id}` are **unbounded** (`SURE-STATE-702`). |
| Metrics samples | **unbounded** | `observe()` appends forever (`SURE-STATE-705`). |
| Metrics label sets | **unbounded** | Caller-controlled names/labels. |
| WS reconnect attempts | 10 default; `0` = unlimited | Delay `reconnectDelay × 1.5^n` (default 3 s, no jitter). |
| WS handlers | unbounded | Per entity type; sync dispatch with per-handler try/catch. |
| In-flight fetches | unbounded | Latest generation wins; older results discarded. |
| In-flight mutations | unbounded | Fenced per entity id; different ids may complete out of order. |
| Auth refresh | 1 in flight | Single-flight; `refreshPromise` shared. |
| SimpleAuth sessions | process lifetime | Expiry checked on read; `cleanup()` manual. |
| Event-bus listeners | unbounded | Synchronous; listener throws swallowed. |
| Store calls | no rate limit | Caller/transport responsibility. |

Concurrency model: single-threaded JS. Store updates are synchronous
`setState` calls; handlers run in the caller's microtask/event-loop turn. No
locks, workers, or SharedArrayBuffer. The ordering guarantee is therefore
"order of synchronous invocation" plus the version/generation fences above.
`withAuth` adds an `await` for `getIdentity()`/`can()`, so authorization can
interleave with pushes; it does not re-check the entity after the await.

## 7. Failure and degradation

| Dependency/condition | Behavior | Invariant impact |
|---|---|---|
| `api.list()` rejects | `items` preserved, `error` set, promise rejects | `301` holds |
| `api.create/update/remove()` rejects | no local mutation, `error` set, promise rejects | `103` holds |
| `server-first` follow-up `fetch()` rejects | mutation may be committed server-side; local state unchanged; error/reject | `104` — explicit unconverged state |
| Server returns 409 | only becomes `ConflictError` if the adapter maps it; otherwise an ordinary error | `205` gap |
| Stale version response/push | ignored silently; mutation resolves | `202` holds; `205` gap |
| Malformed WS frame | ignored; no store write | `407` holds |
| WS disconnect | status `disconnected`, reconnect scheduled; no automatic resync | `404`/`405` gaps |
| Token refresh fails | tokens cleared, `expired` emitted, `Token refresh failed` | `602` holds |
| Status listener throws | refresh aborts before `setTokens` | `605` gap |
| Auth policy denies | no mutation; `error` set; `undefined` returned | `609` holds; `610` gap |
| MCP handler throws | JSON-RPC `-32603` with `err.message` | `804` (message may leak internals) |
| MCP unknown method | `-32601` | `802` holds |
| Metrics collector absent | `get_metrics` returns a placeholder string | no impact |
| No `document` | cookie reads return `{}`; cookie writes throw | `606`/`903` context |

No silent fallback may violate a `safety` invariant. Where a gap exists, the
degradation is recorded in `spec/invariants.yaml` as `failure`, not hidden
behind a permissive default.

## 8. Security, privacy, data classes, licensing

**Data classes handled.** Entity payloads are caller-defined and may contain
PII. Action records can contain a truncated create payload (up to 200 chars)
and arbitrary error messages. Auth events can contain an email, identity
metadata, and (currently) a raw session token. Metrics labels can contain
entity names and action kinds. Cookies store caller-chosen strings.

**Secrets.** Access/refresh tokens, session tokens, passwords, password
hashes, and auth headers are secrets. This library provides no secret storage;
`TokenManager` deliberately delegates persistence. `CookieStore` is not a
secret store and must never be used for tokens.

**Known security gaps (do not deploy as if fixed):**

- WS access token in the URL query (`SURE-STATE-406`).
- `auth:session_expired` emits the raw session token (`SURE-STATE-608`).
- Inspector/logger capture create payloads and error text (`SURE-STATE-703`).
- OTel spans carry `sure-state.detail` (`SURE-STATE-707`).
- `withAuth` snapshots reads and resolves `undefined` on denial
  (`SURE-STATE-610`).
- Cookie `Secure` defaults to `false`; JS cookies can never be `HttpOnly`
  (`SURE-STATE-606`).

**Telemetry.** Off by default: no network calls, no analytics, no persistence.
Adapters only emit when the caller wires them. `attachLogger` writes to the
console and includes `items` (potential PII) by default; do not attach it in
production with sensitive entities.

**Encryption.** None at rest or in transit; TLS/at-rest is the host's job.

**Licensing.** MIT. Zero runtime dependencies, so no third-party notices are
bundled. The optional React peer is not distributed.

## 9. Compatibility and migration

- **Version range:** `0.2.x`. Additive minor releases only. The package name
  is scoped (`@shing.wong/sure-state`); the unscoped `sure-state` is a
  different package. `0.2.0` is additive over `0.1.10`: existing 3-argument
  `can()` and 3-argument `withAuth()` calls remain valid.
- **Stable surfaces:** export names, `EntityApi` method names, `SyncStrategy`
  values, `PushEvent.type` values, `ConflictError.code`/`statusCode`, the five
  MCP tool names, and the `Inspector`/`MetricsCollector` method names.
- **Deprecation window:** one minor release with a runtime warning before
  removal; none is currently deprecated.
- **Data migrations:** none. The store holds no durable schema. Consumers own
  their server schema and any local database.
- **Rollback:** pin `0.1.x`; the store is stateless across process restarts, so
  rollback is a code change, not a data migration.
- **Consumer version skew:** `sure-mail` pins `^0.1.9`, the management console
  `^0.1.7`; both rely on `createEntityStore` and (console) `server-first` +
  `versioning` + `createWebSocketClient`. `sure-factor` generates
  `createEntityStore` calls and assumes `versioning: true` on production tier.

## 10. Test plan

**Current evidence (104 tests, all passing):** `npm test` → 11 files. Coverage
is concentrated in the store core, field mutations, auth, session stores,
RBAC/SoD, MFA, lease locks, agent tools, and portability. There are **no tests** for `createTokenManager`,
`createWebSocketClient`, `createMcpServer` beyond the happy path/unknown tool,
`createMetricsCollector`/`attachMetrics`/`attachOtelSpans`, `createCookieStore`,
or inspector bounds/PII.

Required before any invariant may be marked `hardened`:

1. **Negative/transport:** offline rejection leaves `items` unchanged for
   create/update/delete; server-first refetch failure leaves the pre-mutation
   list; `fetchById` failure; concurrent fetch vs mutation (`304`).
2. **Conflict:** a 409-mapped `ConflictError` survives the store boundary with
   `code` intact; a stale response is either surfaced or documented as
   success (`205`); mixed/equal versions (`203`).
3. **WebSocket:** duplicate `created` delivery; replay after reconnect;
   out-of-order created/update; malformed frame; token never in URL; timer
   cleanup and `maxReconnectAttempts=0/10` (`401`-`409`).
4. **Auth:** concurrent refresh single-flight; refresh failure; invalidate then
   re-login; throwing status listener; `withAuth` live reads and rejection
   (`601`-`611`).
5. **Bounds/PII:** 200-record cap; oversized error detail; redaction hook;
   histogram cap; label escaping; OTel payload (`701`-`709`).
6. **MCP:** parse error `-32700`; unknown method; notifications; bad args
   (`801`-`807`).
7. **Portability:** import/construct the store with `document`/`window`
   undefined; import a browser subpath for WS/cookie (`903`-`905`).

Adversarial cases required for `hardened`: redelivered/reordered WS bursts,
a second writer racing a client-first store, a stuck loading state after a
superseding push, and a token-refresh storm.

## 11. OPEN items

| ID | Question | Owner | Due |
|---|---|---|---|
| `OPEN-STATE-001` | Add an optional outbox/local-first adapter, or keep offline strictly prohibited? Decision now: prohibited; adding a queue is a new part. | sure-state | 2026-12-15 |
| `OPEN-STATE-002` | What server contract provides WS resume/gap detection (event id, epoch, snapshot)? | sure-state + server owners | 2026-12-15 |
| `OPEN-STATE-003` | How should browsers authenticate WS if not via URL (subprotocol, first frame, cookie)? | sure-state | 2026-12-15 |
| `OPEN-STATE-004` | Define stable store-level error codes (`CONFLICT`, `TRANSPORT`, `VALIDATION`, `UNAUTHORIZED`). | sure-state | 2026-12-15 |
| `OPEN-STATE-005` | Add a redaction hook shared by inspector, logger, metrics labels, and OTel. | sure-state | 2026-01-15 |
| `OPEN-STATE-006` | Bound histogram samples (count cap or reservoir) and fix metric units/escaping. | sure-state | 2026-01-15 |
| `OPEN-STATE-007` | Make `withAuth` a live proxy and reject denials instead of returning `undefined`. | sure-state | 2026-12-15 |
| `OPEN-STATE-008` | Add a browser-safe subpath exporting WebSocket/cookie without Node builtins. | sure-state | 2026-01-15 |
| `OPEN-STATE-009` | Remove raw token from `auth:session_expired`; decide whether emails belong in events. | sure-state | 2026-12-15 |
| `OPEN-STATE-010` | Make inspector ids per-store and clocks injectable for reproducible tests. | sure-state | 2026-01-15 |
| `OPEN-STATE-011` | Decide how server-first reconciles a committed mutation whose refetch failed (retry? mark dirty? surface pending?). | sure-state | 2026-01-15 |
| `OPEN-STATE-012` | Deduplicate `created` pushes by entity id or require a server event id. | sure-state | 2026-12-15 |

## 12. Change log

| Date | Change | Version |
|---|---|---|
| 2026-11-30 | Initial invariant spec; 69 invariants; offline rule decided as prohibited; gaps recorded for WS replay/auth, conflicts, PII, bounds, and browser subpaths. | 0.1.10 |
| 2026-12-15 | Additive Phase 2 extensions: SQL session store, scoped RBAC + SoD policy, TOTP MFA + recovery codes + session MFA state, and generic lease locks with SQL adapter (`SURE-STATE-1101`–`1110`); 104 tests. | 0.2.0 |
