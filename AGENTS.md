# sure-state — Agent Development Guide

## Project Overview

Client-server state synchronization for TypeScript apps. Built on Zustand/vanilla. Server is always the source of truth.

**GitHub:** `https://github.com/ShingWong/sure-state` (public)
**npm:** `@shing.wong/sure-state` (the unscoped `sure-state` is a different package)
**context7 library ID:** `/shingwong/sure-state`

## Build & Test

```bash
npm run build     # tsc
npm test          # vitest run (104 tests)
npm run lint      # tsc --noEmit
```

## Exports

| Export | Source | Description |
|--------|--------|-------------|
| `createEntityStore` | `create-entity-store.ts` | Zustand-powered entity store with CRUD, sync strategies, version stamps |
| `createWebSocketClient` | `websocket.ts` | WebSocket client for real-time push |
| `createTokenManager` | `auth.ts` | Proactive JWT refresh (decode JWT, refresh before expiry) |
| `createInspector` | `inspector.ts` | Action history recording, debug reports |
| `createEventBus` | `events.ts` | Typed event bus for store mutations |
| `createMetricsCollector`, `attachMetrics`, `attachOtelSpans` | `instrumentation.ts` | Prometheus metrics + OpenTelemetry spans |
| `attachLogger` | `logger.ts` | Console-action logger |
| `createMockApi`, `waitForStore`, `recordActions`, `createTestStore` | `test-utils.ts` | Test helpers |
| `createCookieStore`, `syncToCookie` | `cookie-store.ts` | Cookie-backed key-value store for client-side persistence |
| `createSimpleAuth` | `auth-builtin.ts` | Zero-dep password authentication with scrypt, sessions, rate limiting, MFA |
| `withAuth` | `auth-store.ts` | Entity store wrapper for auth policy enforcement with scoped context |
| `AuthAdapter`, `Identity`, `Session`, `AuthContext`, `AuthPolicy` | `auth-types.ts` | Auth interface types for pluggable providers |
| `MemorySessionStore`, `createSqlSessionStore` | `session-store.ts` | Default in-memory and persistent SQL `SessionStore` adapters |
| `createRbacPolicy` | `rbac.ts` | Hierarchical RBAC + Separation-of-Duties policy builder |
| `generateTotp`, `verifyTotp`, `createTotpEnrollment`, `generateRecoveryCodes`, `consumeRecoveryCode` | `mfa.ts` | Zero-dep RFC 6238 TOTP + single-use hashed recovery codes |
| `LeaseLockManager`, `LeaseConflictError`, `MemoryLeaseLockStore`, `createSqlLeaseLockStore` | `lease.ts` | Generic lease locks with monotonic `fenceToken` (409 conflict) |
| `createAgentTools` | `agent-tools.ts` | Build agent-inspectable tool sets (list_stores, get_store_state, get_action_history, dump_report, get_metrics) |
| `createMcpServer` | `create-mcp-server.ts` | Lightweight MCP-over-stdio server (no SDK needed). Connect agents like OpenCode, Claude Desktop |
| `InspectorPanel` | `react-devtools.tsx` | React debug panel component |
| `getVersion`, `stampFor`, `versionWhere`, `ConflictError` | `version-stamp.ts` | Optimistic concurrency control |

## Agent Tools

Use `createAgentTools` to generate tools any AI agent can call:

```ts
import { createAgentTools, createMcpServer } from '@shing.wong/sure-state'
import { createEntityStore, createInspector } from '@shing.wong/sure-state'

const store = createEntityStore<Item>({ name: 'items', ... })
const inspector = createInspector(store)

const tools = createAgentTools({
  stores: { items: store },
  inspectors: { items: inspector },
})

// Start MCP server for OpenCode/Claude Desktop
createMcpServer(tools)
```

### Available tools
- `list_stores` — All stores with items count, loading, error status
- `get_store_state` — Full snapshot of any store (all items + metadata)
- `get_action_history` — Recent actions (fetch, create, update, delete with timing)
- `dump_report` — Comprehensive debug report (one store or all)
- `get_metrics` — Prometheus metrics snapshot

## MCP Server

`createMcpServer` implements a lightweight MCP-over-stdio server. No external SDK needed. Accepts custom input/output streams for testing.

### Protocol
- JSON-RPC 2.0 over stdin/stdout, newline-delimited
- Methods: `initialize`, `tools/list`, `tools/call`, `notifications/initialized`
- Connect via: `node your-script.js`

## Code Style
- TypeScript strict mode with `noUncheckedIndexedAccess`
- ESM modules
- No runtime dependencies (Zustand and React are peer deps)
- Minimal external dependencies (only dev deps: vitest, typescript, @types/node)

## Graphify

A queryable knowledge graph of this project is indexed at `/usr/local/devel/sure-master/graphify-out/merged-graph.json` (merged across all sure-* projects).

Query via OpenCode: `/graphify /path/to/project` or `graphify query "your question" --graph /path/to/graph.json`

Rebuild index: `graphify extract /path/to/project --code-only --out /tmp/graphify-out`
