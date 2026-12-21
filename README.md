<div align="center">
  <img src="https://github.com/gilf/webmcp-bridge/blob/main/images/webmcp-bridge-logo.png" alt="webmcp-bridge Logo" width="250" />
</div>

# @gilfink/webmcp-bridge

A zero-dependency TypeScript ESM library for safely registering and executing browser **WebMCP** (`document.modelContext` / `navigator.modelContext`) tools with schema validation, risk-tiered Human-in-the-Loop (HITL) confirmation, `AbortSignal` lifecycle binding, and audit logging.

<div align="center">

[![Live Playground](https://img.shields.io/badge/Live%20Playground-GitHub%20Pages-brightgreen?style=for-the-badge&logo=github)](https://gilf.github.io/webmcp-bridge/)

</div>

---

## Features

- **Spec-resilient context resolution** — Prefers the standard `document.modelContext` surface, falls back to the earlier `navigator.modelContext` draft, accepts an injected `modelContext`, and degrades gracefully when WebMCP is unavailable (e.g. SSR or unsupported browsers).
- **Recursive JSON Schema validation, `defineTool()`, & Standard Schema v1** — Types (including nullable type arrays), `enum`, `const`, `default`, string/number/array constraints, `format`, `anyOf`/`oneOf`/`allOf`, local `$ref`, nested `properties` and `additionalProperties` schemas. Unknown argument keys are **rejected** (so an agent's typo never silently falls back to a default), and `__proto__` keys are rejected at any depth. `defineTool()` infers TypeScript input types, and Standard Schema v1 validators (Zod, Valibot, ArkType) can supply the JSON Schema automatically via Standard JSON Schema.
- **Tamper-proof HITL & WebMCP annotations** — Classifies tools as `'read'`, `'mutate_low'`, or `'mutate_high'`, supports `confirmPolicy`, per-tool `confirmation` (override + human-readable message), confirmation timeouts, the agent's `requestUserInteraction()`, and `createSessionConfirmHandler()` (approvals keyed by tool **and** arguments, with optional expiry). The approved input is frozen: nothing downstream can change what the human approved.
- **Guards** — `bridge.guard()` checks (auth, limits, business rules) run before the user is prompted and can block a call with an agent-facing message.
- **Concurrency, timeouts & rate limiting** — Per-bridge or per-tool `'parallel'`, `'serial'`, `'drop'`, and `'abort-previous'` policies, bounded serial queues (`maxQueueSize`), `timeoutMs` deadlines that return on time even if a tool ignores its signal (and never count human think-time), and sliding-window `rateLimit` guards that survive re-registration.
- **Scoped bridges & composable middleware** — `bridge.scope()` for feature-isolated sub-namespaces with collision detection, scope-local middleware and guards, plus Koa-style `bridge.use()` middleware for PII redaction, caching, or telemetry.
- **Safe errors & validated output** — Internal error messages are hidden from the agent unless thrown as `ToolError`; `structuredContent` is always plain JSON and can be validated (and stripped) against an `outputSchema`.
- **Batch registration, introspection & change events** — All-or-nothing `registerMany()`, `listTools()`, `getTool()`, `has()`, `onToolsChange()`, and `refresh()` to re-sync with a late-loading WebMCP polyfill or (with `availability: 'hide'`) hide unavailable tools from the agent.
- **Lifecycle & cancellation** — Automatically binds per-tool `AbortController`s, links optional external `AbortSignal`s, and combines signals via `AbortSignal.any()` (with automatic fallback for older browsers).
- **Structured audit logging** — Every invocation gets an `invocationId`; entries record status (`success`, `error`, `invalid`, `unavailable`, `blocked`, `rejected`, `aborted`, `timeout`, `rate_limited`, `dropped`), duration, `confirmedByHuman`, error code/message, optional redacted input, and a follow-up `late` entry when a timed-out call finishes in the background.
- **Built-in testing & mock harness** — `@gilfink/webmcp-bridge/testing` (`createTestBridge`, `createMockModelContext`) for isolated unit and integration testing without a WebMCP browser.
- **Built-in TypeScript types** — Ships strict `.d.ts` declarations without mutating global `Document`/`Navigator` types (conflict-free with `@angular/core` and official WebMCP DOM types).
- **Tiny framework adapters** — Optional subpath exports for React (`/react`), Angular (`/angular`), Vue (`/vue`), and Lit / Web Components (`/lit`), keeping the core zero-dependency.

## Installation

```bash
pnpm add @gilfink/webmcp-bridge
```

```bash
npm install @gilfink/webmcp-bridge
```

```bash
yarn add @gilfink/webmcp-bridge
```

### Requirements

- **ESM-only** package (`"type": "module"`).
- **Browsers**: Modern browsers supporting `AbortController`, `DOMException`, `structuredClone()`, `queueMicrotask()`, and `performance.now()` (`AbortSignal.any()` is used when available, with a fallback).
- **Node.js**: `>=20` (for build tooling or SSR environments; in Node/SSR without WebMCP globals, the bridge safely resolves to `'fallback'`).

## Usage Example

The example below (adapted from [examples/cart-store.ts](./examples/cart-store.ts)) creates a namespaced bridge with a HITL confirmation dialog and audit logger, then registers read, low-risk mutation, and high-risk checkout tools for a shopping cart:

```ts
import { WebMcpBridge } from '@gilfink/webmcp-bridge';

export const agentBridge = new WebMcpBridge({
  namespace: 'acme_store',
  onConfirmRequired: async ({ toolName, description, input }) => {
    // Replace with your app's custom confirmation modal/dialog
    return window.confirm(
      `AI Agent requests permission to run "${toolName}" (${description}) with:\n${JSON.stringify(input, null, 2)}`
    );
  },
  onAuditLog: (entry) => {
    console.debug('[WebMCP Audit]', entry);
  },
});

export function mountCartAgentTools(cartStore: {
  getItems: () => Array<{ sku: string; qty: number; price: number }>;
  addItem: (sku: string, qty: number) => Promise<void>;
  submitOrder: (shippingMethod: string) => Promise<{ orderId: string }>;
}) {
  const unregisterGetCart = agentBridge.register({
    name: 'get_cart',
    description: 'Returns the current items and subtotal in the user shopping cart.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const items = cartStore.getItems();
      const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
      return { items, total, currency: 'USD' };
    },
  });

  const unregisterAdd = agentBridge.register<{ sku: string; qty: number }>({
    name: 'add_to_cart',
    description: 'Adds a product SKU to the active shopping cart.',
    riskLevel: 'mutate_low',
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'Product SKU identifier' },
        qty: { type: 'number', description: 'Quantity to add' },
      },
      required: ['sku', 'qty'],
    },
    execute: async ({ sku, qty }) => {
      await cartStore.addItem(sku, qty);
      return { status: 'added', sku, qty };
    },
  });

  const unregisterCheckout = agentBridge.register<{ shippingMethod: string }>({
    name: 'checkout_cart',
    description: 'Places the order and charges the saved payment method.',
    riskLevel: 'mutate_high',
    isAvailable: () => cartStore.getItems().length > 0,
    inputSchema: {
      type: 'object',
      properties: {
        shippingMethod: {
          type: 'string',
          enum: ['standard', 'express'],
          description: 'Selected shipping speed',
        },
      },
      required: ['shippingMethod'],
    },
    execute: async ({ shippingMethod }) => {
      // Uses existing browser session cookies automatically
      return await cartStore.submitOrder(shippingMethod);
    },
  });

  // Return a teardown callback for component/route unmount
  return () => {
    unregisterGetCart();
    unregisterAdd();
    unregisterCheckout();
  };
}
```

### Binding to a Route or Component Lifecycle (`AbortSignal`)

Instead of tracking individual cleanup functions, you can pass an external `AbortSignal` to `register()`. Aborting that controller automatically unregisters all bound tools:

```ts
const controller = new AbortController();

agentBridge.register(
  {
    name: 'get_cart',
    description: 'Returns current cart items.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => cartStore.getItems(),
  },
  controller.signal
);

// Later, on route change or unmount:
controller.abort();
```

## How Execution Works

When a browser AI agent invokes a registered tool, `WebMcpBridge` runs the following pipeline:

1. **Admission** — Rejects oversized arguments (`maxArgumentsSize`), drops the call if a `'drop'` tool is already running or a `'serial'` queue is full (`maxQueueSize`), and supersedes the previous call for `'abort-previous'` tools.
2. **Queueing** — `'serial'` tools wait for their turn; a queued call aborts immediately if its signal fires.
3. **Availability** — If `def.isAvailable()` returns `false` (or throws), the call fails with `status: 'unavailable'`.
4. **Validation** — Arguments are validated against `inputSchema` (unknown keys are rejected), then by the optional Standard Schema `validator`. The result is deep-frozen: this exact input is what the human sees and what `execute` receives (as a mutable copy).
5. **Rate limit** — Only calls that passed validation count toward `rateLimit`.
6. **Guards** — `bridge.guard()` / `options.guards` run and may block the call before anyone is prompted.
7. **Human confirmation** — When `confirmation.required` or `confirmPolicy` asks for it, `onConfirmRequired` receives a frozen request (`toolName`, `description`, `message`, `input`, `riskLevel`, `annotations`, `invocationId`, `signal`). It runs inside the agent's `client.requestUserInteraction()` when provided, honours `confirmationTimeoutMs`, and only an explicit `true` approves. Availability is re-checked after the human answers.
8. **Execution** — The `timeoutMs` clock starts here. Middleware wraps `execute(input, { signal, confirmedByHuman, invocationId, client })`. If the deadline passes or the call is aborted, the bridge returns immediately with a message that the operation may still complete, and audits the eventual outcome with `late: true`. A result that completed is never relabelled as aborted.
9. **Output** — Return values become an `AgentToolResult`; `structuredContent` is converted to plain JSON and, when `outputSchema` is set, validated and stripped to the declared fields.
10. **Errors & audit** — `ToolError` messages reach the agent; other exceptions are reported to `onError` and replaced with a generic message (see `exposeErrorMessages`). `onAuditLog` receives one entry per outcome.

## API Reference

### `WebMcpBridge`

Main class for managing WebMCP tool registrations.

#### `new WebMcpBridge(options?: BridgeOptions)`

Creates a new bridge instance.

| Option | Type | Description |
| --- | --- | --- |
| `namespace` | `string` (optional) | Prefix added to every registered tool name as `${namespace}_${def.name}`. |
| `onConfirmRequired` | `HitlConfirmationHandler` (optional) | Async callback invoked whenever confirmation is required. Only resolving to exactly `true` allows execution. |
| `confirmPolicy` | `ConfirmPolicy` (optional) | Controls which calls require HITL approval: `'mutate_high'` *(default)*, `'all_mutations'`, `'always'`, `'never'`, or `(def, input) => boolean`. A tool's `confirmation.required` overrides it. |
| `confirmationTimeoutMs` | `number` (optional) | Maximum time to wait for a human decision; expiry counts as declined. |
| `onAuditLog` | `(entry: AuditLogEntry) => void` (optional) | Receives an audit record for every invocation outcome (see below). |
| `onToolsChange` | `ToolsChangeListener` (optional) | Subscribes to `'registered'`, `'unregistered'` and `'updated'` tool lifecycle events. |
| `onError` | `(error: unknown, context: BridgeErrorContext) => void` (optional) | Receives exceptions from observers, `isAvailable()`, output validation, native registration, and tool execution (`source: 'execute'`) without breaking execution or teardown. |
| `concurrency` | `'parallel' \| 'serial' \| 'drop' \| 'abort-previous'` (optional) | Default concurrency policy for all tools on this bridge (default: `'parallel'`). |
| `timeoutMs` | `number` (optional) | Default execution timeout in milliseconds (overridable per tool). Starts after confirmation. |
| `rateLimit` | `{ maxCalls: number; windowMs: number }` (optional) | Default sliding-window rate limit per tool name (overridable per tool). |
| `maxQueueSize` | `number` (optional) | Default maximum number of calls waiting in a `'serial'` queue (default: unbounded). |
| `middleware` | `ToolMiddleware[]` (optional) | Initial middleware chain wrapping tool execution and result formatting. |
| `guards` | `ToolGuard[]` (optional) | Initial pre-confirmation checks (see `bridge.guard()`). |
| `modelContext` | `ModelContextAPI` (optional) | Explicit WebMCP surface (e.g. a mock context) to use instead of global `document`/`navigator`. |
| `unknownArguments` | `'reject' \| 'strip'` (optional) | How undeclared argument keys are handled (default: `'reject'`). |
| `availability` | `'advertise' \| 'hide'` (optional) | `'hide'` keeps tools whose `isAvailable()` is false out of the agent's tool list; call `bridge.refresh()` after relevant state changes (default: `'advertise'`). |
| `exposeErrorMessages` | `boolean \| (error, toolName) => string` (optional) | Messages of non-`ToolError` exceptions are hidden from the agent by default. `true` exposes them; a function maps them to safe text. |
| `auditInput` | `boolean \| (input, toolName) => unknown` (optional) | Adds the validated input (or a redacted projection) to audit entries (default: off). |
| `maxArgumentsSize` | `number` (optional) | Maximum serialized argument size in characters (default: `1_000_000`; `0` disables). |

`AuditLogEntry` shape:

```ts
{
  timestamp: string;     // ISO-8601 timestamp
  invocationId: string;  // Correlates entries of one call (also passed to execute, HITL and middleware)
  tool: string;          // Full (namespaced) tool name
  targetSpec: 'document' | 'navigator' | 'fallback' | 'custom';
  riskLevel: 'read' | 'mutate_low' | 'mutate_high';
  status:
    | 'success' | 'error' | 'invalid' | 'unavailable' | 'blocked'
    | 'rejected' | 'aborted' | 'timeout' | 'rate_limited' | 'dropped';
  durationMs: number;
  confirmedByHuman: boolean;
  errorCode?: string;    // e.g. 'invalid_arguments', 'declined', 'timeout', 'failed'
  errorMessage?: string; // Full internal message (never redacted; audit sinks are app-owned)
  input?: unknown;       // Only with `auditInput`
  late?: boolean;        // A timed-out/aborted call that settled afterwards
}
```

#### `bridge.resolveContext()`

```ts
resolveContext(): {
  api: ModelContextAPI | null;
  spec: 'document' | 'navigator' | 'fallback' | 'custom';
}
```

Detects the active browser WebMCP surface in priority order:
1. `options.modelContext` (`spec: 'custom'`)
2. `document.modelContext` (`spec: 'document'`)
3. `navigator.modelContext` (`spec: 'navigator'`)
4. Neither available (`api: null`, `spec: 'fallback'`)

#### `bridge.isSupported()`

```ts
isSupported(): boolean
```

Returns `true` if a WebMCP surface (`modelContext`, `document.modelContext`, or `navigator.modelContext`) is available.

#### `bridge.register<TInput>(def, externalSignal?)`

```ts
register<TInput extends Record<string, unknown>>(
  def: AgentToolDefinition<TInput>,
  externalSignal?: AbortSignal
): () => void
```

Registers a tool on the active WebMCP surface and returns a `cleanup` function to unregister it.

- Re-registering the same tool (same scope + name) replaces the previous registration **without aborting calls that are already running**; its rate-limit window and concurrency state carry over.
- Registering a different tool that resolves to the same full name (e.g. scope `a` + `b_c` vs scope `a_b` + `c`) throws a collision error.
- Tool, scope and namespace names may contain only `A-Z a-z 0-9 _ . -`, and full names are limited to 128 characters.
- Schemas are validated at registration (bad `pattern`, unresolvable `$ref`, unknown `type`), copied and frozen.
- `inputSchema` may be omitted when `validator` implements Standard JSON Schema.
- If `externalSignal` is already aborted, registration is skipped and a no-op cleanup function is returned.
- If WebMCP is unsupported (`fallback`), the tool is tracked locally without throwing; call `bridge.refresh()` once a polyfill loads to register it natively.
- Defaults `additionalProperties` to `false` on the schema passed to `registerTool`.
- Auto-derives native `annotations` from `riskLevel` (`read` → `readOnlyHint: true, destructiveHint: false, idempotentHint: true`; `mutate_low` → `readOnlyHint: false, destructiveHint: false`; `mutate_high` → `readOnlyHint: false, destructiveHint: true, consequentialHint: true`) merged with any explicit `def.annotations`.

#### `bridge.registerMany(defs, externalSignal?)`

```ts
registerMany(
  defs: ReadonlyArray<AnyAgentToolDefinition>,
  externalSignal?: AbortSignal
): () => void
```

Registers multiple tools at once (optionally sharing a single `externalSignal`) and returns one combined cleanup function. Registration is all-or-nothing: if any tool fails to register, the ones before it are rolled back and the error is rethrown.

#### `bridge.use(middleware)`

```ts
use(middleware: ToolMiddleware): () => void
```

Adds a composable middleware around tool execution and result formatting, returning an unsubscribe function. Middleware runs after confirmation and receives a **frozen** context (`toolName`, `rawName`, `scopePath`, `invocationId`, `definition`, `input`, `signal`, `confirmedByHuman`, `spec`): it can observe, short-circuit, or transform the result, but cannot change the input the human approved.

```ts
const removeRedactor = bridge.use(async (ctx, next) => {
  const result = await next();
  return {
    ...result,
    content: result.content.map((block) =>
      block.type === 'text'
        ? { ...block, text: block.text.replace(/\b\d{16}\b/g, '[REDACTED]') }
        : block
    ),
  };
});
```

#### `bridge.guard(guard)`

```ts
guard(guard: ToolGuard): () => void
```

Adds a check that runs after validation and **before** the user is prompted. Return `false` or a message string (or throw) to block the call with `status: 'blocked'`:

```ts
bridge.guard(({ definition, input }) =>
  definition.riskLevel !== 'mutate_high' || session.isVerified() || 'Please verify your account first.'
);
```

#### Introspection & Events

- **`bridge.listTools(): RegisteredToolInfo[]`** — Returns snapshots of all currently registered tools (with live `available` status, resolved `annotations`, and `concurrency`).
- **`bridge.getTool(name: string): RegisteredToolInfo | undefined`** — Looks up a registered tool by either its full namespaced name or its unprefixed name.
- **`bridge.has(name: string): boolean`** — Returns `true` if the tool is registered (accepts full or unprefixed name).
- **`bridge.onToolsChange(listener: ToolsChangeListener): () => void`** — Subscribes to `{ type: 'registered' | 'unregistered' | 'updated', toolName, tools }` events and returns an unsubscribe function.
- **`bridge.refresh(): void`** — Re-resolves the browser model context and each tool's availability, then registers or unregisters tools natively to match (emits `'updated'`). Use it after a WebMCP polyfill loads, or with `availability: 'hide'` after login/route changes. `RegisteredToolInfo.exposed` tells whether a tool is currently visible to the agent.

#### `bridge.unregister(name)`

```ts
unregister(name: string): void
```

Unregisters a single active tool by either its full namespaced name or its unprefixed name and aborts its internal `AbortController`.

#### `bridge.destroy()`

```ts
destroy(): void
```

Unregisters and aborts all active tools managed by this bridge instance.

#### `bridge.scope(subNamespace, options?)`

```ts
scope(subNamespace: string, options?: ScopedBridgeOptions): ScopedWebMcpBridge
```

Creates a scoped child bridge sharing the parent's `modelContext`, HITL handler, audit logger, and global middleware while prefixing tool names (`${parentNs}_${subNamespace}_${name}`) and isolating `listTools()`, `onToolsChange()`, and `destroy()` to only tools registered through that scope. `scope.use()` and `scope.guard()` apply only to that scope's tools (and its child scopes), and `scope.destroy()` removes them along with the scope's tools and listeners. A scope never unregisters a tool another owner has since taken over:

```ts
const cartScope = bridge.scope('cart', { concurrency: 'drop', timeoutMs: 5000 });
cartScope.register(addItemTool); // Registered as "acme_store_cart_add_item"

// Unmount only cart tools without affecting other app features:
cartScope.destroy();
```

---

### `defineTool()` & Standard Schema v1

Use `defineTool()` to infer `execute(input)` types directly from `inputSchema` without duplicating TypeScript generics—or plug in any Standard Schema v1 validator (Zod, Valibot, ArkType) via `validator`:

```ts
import { defineTool } from '@gilfink/webmcp-bridge';

const checkoutTool = defineTool({
  name: 'checkout_cart',
  description: 'Places the order.',
  riskLevel: 'mutate_high',
  inputSchema: {
    type: 'object',
    properties: {
      shippingMethod: { type: 'string', enum: ['standard', 'express'] },
      priority: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
    },
    required: ['shippingMethod'],
  },
  // `input` is inferred as { shippingMethod: 'standard' | 'express'; priority: number }
  execute: async (input) => submitOrder(input.shippingMethod, input.priority),
});
```

Inference also understands `const`, nullable type arrays (`type: ['string', 'null']`), and `anyOf`/`oneOf` unions.

If your validator library implements [Standard JSON Schema](https://standardschema.dev) (`~standard.jsonSchema`; check your library's docs for the version that adds it), `inputSchema` can be omitted. The bridge derives it from `validator['~standard'].jsonSchema` and still validates against it before running the validator:

```ts
import { z } from 'zod';

const searchTool = defineTool({
  name: 'search_products',
  description: 'Searches the catalog.',
  riskLevel: 'read',
  validator: z.object({ query: z.string().min(2), limit: z.number().int().max(50).default(10) }),
  execute: async ({ query, limit }) => catalog.search(query, limit),
});
```

Keep validator instances stable (module scope or memoized) when using the React adapter without an explicit `inputSchema`, because a new validator identity re-derives the schema and re-registers the tool.

---

### Concurrency Control, Timeouts & Rate Limiting

Set `concurrency`, `timeoutMs`, and `rateLimit` globally in `new WebMcpBridge(...)` or per tool on `AgentToolDefinition`:

| Mode | Behavior |
| --- | --- |
| `'parallel'` *(default)* | Concurrent invocations run simultaneously. |
| `'serial'` | Queues overlapping invocations FIFO per tool; queued calls still abort immediately if their signal fires before their turn. |
| `'drop'` | Immediately returns an error result if an invocation for the same tool is already in flight (ideal for preventing double-submit mutations). |
| `'abort-previous'` | Aborts the previous in-flight invocation's `AbortSignal` and starts the new invocation (ideal for search/read tools). |

- **`timeoutMs`**: Starts when execution begins (after queueing and human confirmation). At the deadline the tool's `AbortSignal` fires with a `TimeoutError` and the agent gets a `status: 'timeout'` result immediately, even if the tool ignores its signal. The message warns that the operation may still complete. `'serial'`/`'drop'` locks are held until the underlying execution really settles, so a slow tool never runs twice at once.
- **`maxQueueSize`**: Caps how many `'serial'` calls may wait; extra calls fail with `status: 'dropped'`.
- **`rateLimit: { maxCalls, windowMs }`**: Enforces a sliding-window cap per tool name. Only calls that pass validation count, and the window survives re-registration. Exceeded calls fail with `status: 'rate_limited'`.

---

### Session-Scoped HITL Approvals (`createSessionConfirmHandler`)

Wrap any `HitlConfirmationHandler` with `createSessionConfirmHandler()` so approvals are remembered for the session. Declined requests are never cached, and concurrent identical requests share one prompt.

By default an approval covers **the same tool with the same arguments**: approving a transfer of $1 does not approve a transfer of $50,000. Use `granularity: 'tool'` to approve every call of a tool, `ttlMs` to expire approvals, or `keyFn` for a custom key:

```ts
import { WebMcpBridge, createSessionConfirmHandler } from '@gilfink/webmcp-bridge';

const confirmOnce = createSessionConfirmHandler(
  async ({ toolName, message, description }) =>
    window.confirm(message ?? `Allow "${toolName}" (${description}) for this session?`),
  { ttlMs: 10 * 60_000 }
);

const bridge = new WebMcpBridge({
  confirmPolicy: 'all_mutations',
  onConfirmRequired: confirmOnce,
});
```

---

### Per-Tool Confirmation

```ts
bridge.register({
  name: 'transfer_funds',
  description: 'Transfers money to a saved payee.',
  riskLevel: 'mutate_low',
  inputSchema: { /* ... */ },
  confirmation: {
    required: ({ amount }) => amount > 100,                       // overrides confirmPolicy
    message: ({ amount, payee }) => `Send $${amount} to ${payee}?`, // shown instead of raw JSON
  },
  execute: async (input) => api.transfer(input),
});
```

---

### Errors & Output Validation

Exceptions thrown by `execute` can leak internals (SQL, hostnames, tokens) to a third-party model. By default the agent only sees `Tool "x" failed. (reference: <invocationId>)`, while `onError` (`source: 'execute'`) and the audit entry's `errorMessage` keep the real message. Throw `ToolError` for messages the agent should see:

```ts
import { ToolError } from '@gilfink/webmcp-bridge';

execute: async ({ code }) => {
  if (!promos.has(code)) {
    throw new ToolError(`Unknown promo code "${code}".`);
  }
  // ...
};
```

Declare `outputSchema` to describe `structuredContent` to the agent. Results are validated against it, and undeclared fields are stripped, so internal fields never leak:

```ts
bridge.register({
  name: 'get_cart',
  // ...
  outputSchema: {
    type: 'object',
    properties: { total: { type: 'number' }, currency: { type: 'string' } },
    required: ['total', 'currency'],
  },
  execute: async () => cartStore.snapshot(), // extra fields are stripped
});
```

---

### Testing & Mock Harness (`@gilfink/webmcp-bridge/testing`)

Test registered tools, schema validation, HITL flows, middleware, and abort behavior in Vitest/Jest/Node without needing a WebMCP-enabled browser:

```ts
import { createTestBridge } from '@gilfink/webmcp-bridge/testing';

const { bridge, invoke, auditLogs, confirmations, cleanup } = createTestBridge({
  namespace: 'acme_store',
  autoConfirm: true,
});

bridge.register({
  name: 'checkout_cart',
  description: 'Places the order.',
  riskLevel: 'mutate_high',
  inputSchema: {
    type: 'object',
    properties: {
      shippingMethod: { type: 'string', enum: ['standard', 'express'] },
    },
    required: ['shippingMethod'],
  },
  execute: async ({ shippingMethod }) => ({ orderId: 'ord_123', shippingMethod }),
});

const result = await invoke('checkout_cart', { shippingMethod: 'express' });
// result.structuredContent -> { orderId: 'ord_123', shippingMethod: 'express' }
// confirmations.length -> 1
// auditLogs[0].status -> 'success'

cleanup();
```

You can also use `createMockModelContext()` directly (including `mock.install('document' | 'navigator')` to simulate global browser installation and restore globals on teardown).

---

### Exported Types

All types (plus `defineTool`, `createSessionConfirmHandler`, `ScopedWebMcpBridge`, and `validateAndSanitize`) are exported from the package root (`@gilfink/webmcp-bridge`):

- **`ToolError`**, **`isToolError`**, **`ToolErrorCode`** — Agent-visible errors.
- **`resolveInputSchema`**, **`assertValidSchema`** — Schema helpers.
- **`BridgeOptions`**, **`ScopedBridgeOptions`**, **`BridgeErrorContext`**, **`AuditLogEntry`**, **`AuditStatus`**, **`TargetSpec`**, **`ConcurrencyMode`**, **`RateLimitConfig`**, **`ConfirmPolicy`**, **`UnknownArgumentsMode`**, **`AvailabilityMode`**
- **`ToolConfirmationConfig`**, **`ToolGuard`**, **`ToolGuardContext`**, **`SessionConfirmOptions`**, **`ModelContextClient`**, **`StandardJSONSchemaV1Converter`**
- **`ToolRiskLevel`** — `'read' | 'mutate_low' | 'mutate_high'`.
- **`JSONSchema`**, **`JSONSchemaProperty`**, **`InferJSONSchema`**, **`InferJSONSchemaProperty`** — Recursive schema types and compile-time inference helpers.
- **`StandardSchemaV1`**, **`StandardSchemaV1Result`**, **`StandardSchemaV1Issue`** — Zero-dependency Standard Schema v1 interfaces (Zod, Valibot, ArkType).
- **`ToolAnnotations`** — `{ readOnlyHint?, destructiveHint?, idempotentHint?, openWorldHint?, consequentialHint? }`.
- **`AgentToolDefinition<TInput>`** & **`AnyAgentToolDefinition`** — Tool specification passed to `register()` / `registerMany()`.
- **`ToolExecutionContext`** — `{ signal: AbortSignal; confirmedByHuman: boolean; invocationId: string; client?: ModelContextClient }`.
- **`AgentToolResult`** & **`AgentToolContentBlock`** — Standard MCP-style tool response supporting `text`, `image`, and `resource` content blocks, `isError`, and `structuredContent`.
- **`HitlConfirmationHandler`**, **`HitlConfirmationRequest`**, **`SessionConfirmHandler`** — Confirmation callback signatures and session wrapper.
- **`ToolMiddleware`** & **`ToolMiddlewareContext`** — Middleware types for `bridge.use()`.
- **`RegisteredToolInfo`**, **`ToolsChangeEvent`**, **`ToolsChangeListener`** — Introspection and change-event types.
- **`ModelContextAPI`**, **`NativeModelContextTool`**, **`NativeRegisterOptions`** — Native browser WebMCP surface interfaces.

## Framework Adapters

Optional, tree-shakable adapters are exposed as subpath exports with optional peer dependencies so the core library stays zero-dependency.

| Framework | Import Path | Exports |
| --- | --- | --- |
| React `>=18` | `@gilfink/webmcp-bridge/react` | `WebMcpProvider`, `WebMcpContext`, `useWebMcpBridge`, `useWebMcpTool`, `useWebMcpTools` |
| Angular `>=16` | `@gilfink/webmcp-bridge/angular` | `WEBMCP_BRIDGE`, `provideWebMcpBridge`, `injectWebMcpBridge`, `registerWebMcpTool`, `registerWebMcpTools` |
| Vue `>=3.3` | `@gilfink/webmcp-bridge/vue` | `WEBMCP_BRIDGE_KEY`, `provideWebMcpBridge`, `useWebMcpBridge`, `useWebMcpTool`, `useWebMcpTools` |
| Lit `>=2` / Web Components | `@gilfink/webmcp-bridge/lit` | `WebMcpController` |

### React (`@gilfink/webmcp-bridge/react`)

Automatically registers tools on mount, cleans up on unmount (StrictMode-safe), and keeps `execute`, `isAvailable`, validator and confirmation callbacks fresh without re-registering on every render. When metadata (description, schemas, policies) changes, the tool is re-registered without aborting calls that are already running:

```tsx
import { WebMcpBridge } from '@gilfink/webmcp-bridge';
import { WebMcpProvider, useWebMcpTool } from '@gilfink/webmcp-bridge/react';

const bridge = new WebMcpBridge({ namespace: 'acme_store' });

export function App() {
  return (
    <WebMcpProvider bridge={bridge}>
      <CartPanel />
    </WebMcpProvider>
  );
}

function CartPanel() {
  useWebMcpTool({
    name: 'get_cart',
    description: 'Returns the current cart items.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ items: [] }),
  });

  return <div>Cart</div>;
}
```

### Angular (`@gilfink/webmcp-bridge/angular`)

Uses functional DI (`InjectionToken`, `inject`, `DestroyRef`) so it works in standalone apps, components, and NgModules with automatic cleanup on destroy:

```ts
import { Component } from '@angular/core';
import {
  provideWebMcpBridge,
  registerWebMcpTool,
} from '@gilfink/webmcp-bridge/angular';

// In app.config.ts (or component providers):
// providers: [provideWebMcpBridge({ namespace: 'acme_store' })]

@Component({ selector: 'app-cart', template: '' })
export class CartComponent {
  constructor() {
    registerWebMcpTool({
      name: 'get_cart',
      description: 'Returns the current cart items.',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ items: [] }),
    });
  }
}
```

### Vue (`@gilfink/webmcp-bridge/vue`)

Provides composition helpers backed by `watch` and `onScopeDispose`, supporting reactive `Ref` / getter definitions and an optional reactive `enabled` flag. Only tool metadata is tracked: reactive state read inside `execute`, `isAvailable` or bridge listeners never causes re-registration, and metadata changes do not abort running calls:

```ts
import { ref } from 'vue';
import {
  provideWebMcpBridge,
  useWebMcpTool,
} from '@gilfink/webmcp-bridge/vue';

// In root component setup:
provideWebMcpBridge({ namespace: 'acme_store' });

// In any descendant component setup:
const isSignedIn = ref(true);

useWebMcpTool(
  {
    name: 'get_cart',
    description: 'Returns the current cart items.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ items: [] }),
  },
  { enabled: isSignedIn }
);
```

### Lit / Web Components (`@gilfink/webmcp-bridge/lit`)

Implements Lit's `ReactiveController` (zero runtime dependency on `lit`)—automatically registers tools in `hostConnected()` and unregisters them in `hostDisconnected()`:

```ts
import { LitElement, html } from 'lit';
import { WebMcpBridge } from '@gilfink/webmcp-bridge';
import { WebMcpController } from '@gilfink/webmcp-bridge/lit';

const bridge = new WebMcpBridge({ namespace: 'acme_store' });

export class CartElement extends LitElement {
  private readonly webMcp = new WebMcpController(this, bridge, [
    {
      name: 'get_cart',
      description: 'Returns the current cart items.',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ items: [] }),
    },
  ]);

  override render() {
    return html`<div>Cart</div>`;
  }
}
```

## Guidance for Developers & AI Agents

Keep these rules in mind when integrating or generating code for `@gilfink/webmcp-bridge`:

- **Always use the returned cleanup function (or pass an `AbortSignal`)** when registering tools inside UI components or routes to prevent stale handlers or memory leaks. Use `registerMany()` when mounting multiple tools together.
- **Namespace-aware lookup & `unregister()`**: `getTool()`, `has()`, and `unregister()` accept either the unprefixed name (`'get_user'`) or full namespaced name (`'app_get_user'`), though calling the cleanup callback returned by `register()` is still preferred.
- **Always configure `onConfirmRequired` for `'mutate_high'` tools**: High-risk tools (payments, deletions, irreversible state changes) fail closed with an error if no HITL handler is supplied.
- **Declare every expected input property in `inputSchema.properties`**: Undeclared keys (including inside nested objects with `properties`) are rejected with an error that lists the allowed names, unless `additionalProperties` is `true` or a schema (or the bridge uses `unknownArguments: 'strip'`).
- **Throw `ToolError` for messages the agent should read**: Other exceptions are redacted for the agent and reported to `onError`.
- **Treat a timeout as "outcome unknown"**: Pass `signal` into your side effects and make mutations idempotent where possible, because a timed-out tool may still complete.
- **Guard stateful mutations with `concurrency`**: Use `concurrency: 'drop'` or `'serial'` on checkout/payment/write tools to prevent duplicate concurrent executions from an agent.
- **Propagate `context.signal`**: Inside `execute(input, { signal })`, pass `signal` to `fetch()` or cancellable async operations so agent-initiated, `'abort-previous'`, or unmount-initiated cancellations abort in-flight work cleanly.
- **Use `isAvailable()` for state/auth gating**: Return `false` when the tool should not run in the current route, auth state, or application state.

## Development & Publishing

```bash
pnpm install
pnpm run typecheck      # Type-check src, tests and examples
pnpm test               # Run the Vitest unit test suite
pnpm run test:coverage  # Run tests with V8 coverage thresholds (also run in CI)
pnpm run build        # Clean dist/ and compile library via tsconfig.build.json
pnpm run build:pages  # Build library and assemble GitHub Pages site in _site/
pnpm run package      # Type-check, test, build, and generate local .tgz tarball
```

Publish to npm (`prepublishOnly` automatically runs `typecheck`, `test`, and `build`):

```bash
pnpm publish --dry-run --no-git-checks
pnpm publish --no-git-checks
```

## Upgrading from 0.2.x

0.3.0 contains security and correctness fixes that change behaviour. See [CHANGELOG.md](./CHANGELOG.md) for the full list and migration steps.

## License

[MIT](./LICENSE) © 2026 Gil Fink
