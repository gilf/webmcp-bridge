<div align="center">
  <img src="https://github.com/gilf/webmcp-bridge/blob/main/images/webmcp-bridge-logo.png" alt="webmcp-bridge Logo" width="250" />
</div>

# @gilfink/webmcp-bridge

A zero-dependency TypeScript ESM library for safely registering and executing browser **WebMCP** (`document.modelContext` / `navigator.modelContext`) tools with schema validation, risk-tiered Human-in-the-Loop (HITL) confirmation, `AbortSignal` lifecycle binding, and audit logging.

> **Live Interactive Playground:** [https://gilf.github.io/webmcp-bridge/](https://gilf.github.io/webmcp-bridge/) — try registering scoped cart tools, triggering schema validation, rate limits, `drop` concurrency, PII redaction middleware, and the HITL confirmation modal right in your browser (works in both native WebMCP browsers and standard browsers via `createMockModelContext()`).

## Features

- **Spec-resilient context resolution** — Prefers the standard `document.modelContext` surface, falls back to the earlier `navigator.modelContext` draft, accepts an injected `modelContext`, and degrades gracefully when WebMCP is unavailable (e.g. SSR or unsupported browsers).
- **Recursive JSON Schema validation, `defineTool()`, & Standard Schema v1** — Enforces required fields, `string`/`number`/`integer`/`boolean`/`array`/`object` types, `enum`, `default` values, string/number/array constraints, nested `properties`, and strips undeclared/prototype-pollution keys. Includes `defineTool()` for automatic TypeScript input inference and optional Standard Schema v1 validators (Zod, Valibot, ArkType).
- **Configurable HITL policies & WebMCP annotations** — Classifies tools as `'read'`, `'mutate_low'`, or `'mutate_high'`, supports configurable `confirmPolicy` + `createSessionConfirmHandler()`, and auto-derives native MCP/WebMCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `consequentialHint`).
- **Concurrency, timeouts & rate limiting** — Per-bridge or per-tool `'parallel'`, `'serial'`, `'drop'`, and `'abort-previous'` policies, `timeoutMs` execution deadlines, and sliding-window `rateLimit` guards.
- **Scoped bridges & composable middleware** — `bridge.scope()` for feature-isolated sub-namespaces and teardown, plus Koa-style `bridge.use()` middleware for PII redaction, caching, RBAC, or telemetry.
- **Batch registration, introspection & change events** — `registerMany()`, `listTools()`, `getTool()`, `has()`, and `onToolsChange()`.
- **Lifecycle & cancellation** — Automatically binds per-tool `AbortController`s, links optional external `AbortSignal`s, and combines signals via `AbortSignal.any()` (with automatic fallback for older browsers).
- **Structured audit logging** — Emits timestamped audit events (`success`, `rejected`, `aborted`, `rate_limited`, `error`) with execution duration and resolved spec target.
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
- **Browsers**: Modern browsers supporting `AbortController`, `AbortSignal.any()`, `DOMException`, and `performance.now()`.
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

1. **Abort check** — Combines the tool's lifecycle signal and the agent's per-call `client?.signal` using `AbortSignal.any()`. If already aborted, throws an `AbortError`.
2. **Dynamic availability guard** — If `def.isAvailable` is provided and returns `false`, execution stops with an error result.
3. **Validation & sanitization** — Checks all `required` fields are present (neither `undefined` nor `null`), validates each property's runtime type and `enum` constraint, and forwards **only** properties declared in `inputSchema.properties` to `execute`.
4. **HITL confirmation gate** — If `riskLevel === 'mutate_high'`:
   - Fails closed if `onConfirmRequired` is not configured on the bridge.
   - Calls `onConfirmRequired({ toolName, description, input, signal })`.
   - If the user declines (`false`), logs `status: 'rejected'` and returns `{ isError: true, content: [{ type: 'text', text: 'Action declined by the user.' }] }`.
5. **Execution & result wrapping** — Calls `def.execute(validatedInput, { signal, confirmedByHuman })`.
   - String return values become `content: [{ type: 'text', text: output }]`.
   - Non-null plain object return values are JSON-serialized into `content[0].text` **and** attached as `structuredContent`.
   - Pre-formatted `AgentToolResult` return values (including multi-part `text`, `image`, or `resource` content blocks) are passed through directly without double-wrapping.
   - Any thrown error (including `AbortError`) is caught and returned as `{ isError: true, content: [{ type: 'text', text: message }] }` rather than rejecting unhandled.
6. **Middleware & audit logging** — Registered `bridge.use(...)` middleware wraps `execute()` and result formatting; `onAuditLog` records every outcome with timing metadata.

## API Reference

### `WebMcpBridge`

Main class for managing WebMCP tool registrations.

#### `new WebMcpBridge(options?: BridgeOptions)`

Creates a new bridge instance.

| Option | Type | Description |
| --- | --- | --- |
| `namespace` | `string` (optional) | Prefix added to every registered tool name as `${namespace}_${def.name}`. |
| `onConfirmRequired` | `HitlConfirmationHandler` (optional) | Async callback invoked whenever `confirmPolicy` requires human approval. Must resolve to `true` to allow execution or `false` to reject. |
| `confirmPolicy` | `ConfirmPolicy` (optional) | Controls which calls require HITL approval: `'mutate_high'` *(default)*, `'all_mutations'`, `'always'`, `'never'`, or `(def, input) => boolean`. |
| `onAuditLog` | `(entry: AuditLogEntry) => void` (optional) | Receives an audit record after every tool invocation completes, is rejected, aborts, is rate-limited, or errors. |
| `onToolsChange` | `ToolsChangeListener` (optional) | Subscribes to `'registered'` and `'unregistered'` tool lifecycle events. |
| `onError` | `(error: unknown, context: BridgeErrorContext) => void` (optional) | Receives exceptions thrown by `onAuditLog` or `onToolsChange` observers so observer failures never break execution or teardown. |
| `concurrency` | `'parallel' \| 'serial' \| 'drop' \| 'abort-previous'` (optional) | Default concurrency policy for all tools on this bridge (default: `'parallel'`). |
| `timeoutMs` | `number` (optional) | Default execution timeout in milliseconds for all tools on this bridge (overridable per tool). |
| `rateLimit` | `{ maxCalls: number; windowMs: number }` (optional) | Default sliding-window rate limit per tool (overridable per tool). |
| `middleware` | `ToolMiddleware[]` (optional) | Initial middleware chain wrapping tool execution and result formatting. |
| `modelContext` | `ModelContextAPI` (optional) | Explicit WebMCP surface (e.g. a mock context) to use instead of global `document`/`navigator`. |

`AuditLogEntry` shape:

```ts
{
  timestamp: string; // ISO-8601 timestamp
  tool: string;      // Full (namespaced) tool name
  targetSpec: 'document' | 'navigator' | 'fallback' | 'custom';
  riskLevel: 'read' | 'mutate_low' | 'mutate_high';
  status: 'success' | 'rejected' | 'aborted' | 'rate_limited' | 'error';
  durationMs: number;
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

- Re-registering an existing tool name automatically unregisters the previous registration first.
- If `externalSignal` is already aborted, registration is skipped and a no-op cleanup function is returned.
- If WebMCP is unsupported (`fallback`), the tool is tracked locally without throwing and the returned cleanup removes it cleanly.
- Defaults `additionalProperties` to `false` on the schema passed to `registerTool`.
- Auto-derives native `annotations` from `riskLevel` (`read` → `readOnlyHint: true, destructiveHint: false, idempotentHint: true`; `mutate_low` → `readOnlyHint: false, destructiveHint: false`; `mutate_high` → `readOnlyHint: false, destructiveHint: true, consequentialHint: true`) merged with any explicit `def.annotations`.

#### `bridge.registerMany(defs, externalSignal?)`

```ts
registerMany(
  defs: ReadonlyArray<AnyAgentToolDefinition>,
  externalSignal?: AbortSignal
): () => void
```

Registers multiple tools at once (optionally sharing a single `externalSignal`) and returns one combined cleanup function.

#### `bridge.use(middleware)`

```ts
use(middleware: ToolMiddleware): () => void
```

Adds a composable middleware around tool execution and result formatting, returning an unsubscribe function:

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

#### Introspection & Events

- **`bridge.listTools(): RegisteredToolInfo[]`** — Returns snapshots of all currently registered tools (with live `available` status, resolved `annotations`, and `concurrency`).
- **`bridge.getTool(name: string): RegisteredToolInfo | undefined`** — Looks up a registered tool by either its full namespaced name or its unprefixed name.
- **`bridge.has(name: string): boolean`** — Returns `true` if the tool is registered (accepts full or unprefixed name).
- **`bridge.onToolsChange(listener: ToolsChangeListener): () => void`** — Subscribes to `{ type: 'registered' | 'unregistered', toolName, tools }` events and returns an unsubscribe function.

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

Creates a scoped child bridge sharing the parent's `modelContext`, HITL handler, audit logger, and middleware while prefixing tool names (`${parentNs}_${subNamespace}_${name}`) and isolating `listTools()`, `onToolsChange()`, and `destroy()` to only tools registered through that scope:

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

---

### Concurrency Control, Timeouts & Rate Limiting

Set `concurrency`, `timeoutMs`, and `rateLimit` globally in `new WebMcpBridge(...)` or per tool on `AgentToolDefinition`:

| Mode | Behavior |
| --- | --- |
| `'parallel'` *(default)* | Concurrent invocations run simultaneously. |
| `'serial'` | Queues overlapping invocations FIFO per tool; queued calls still abort immediately if their signal fires before their turn. |
| `'drop'` | Immediately returns an error result if an invocation for the same tool is already in flight (ideal for preventing double-submit mutations). |
| `'abort-previous'` | Aborts the previous in-flight invocation's `AbortSignal` and starts the new invocation (ideal for search/read tools). |

- **`timeoutMs`**: Aborts the tool's `AbortSignal` with a `TimeoutError` if execution exceeds the deadline, releasing `'serial'`/`'drop'` locks cleanly.
- **`rateLimit: { maxCalls, windowMs }`**: Enforces a sliding-window call cap per tool; exceeded calls fail immediately with `status: 'rate_limited'` in `onAuditLog`.

---

### Session-Scoped HITL Approvals (`createSessionConfirmHandler`)

Wrap any `HitlConfirmationHandler` with `createSessionConfirmHandler()` so approved tools are remembered for the session (declined requests are never cached):

```ts
import { WebMcpBridge, createSessionConfirmHandler } from '@gilfink/webmcp-bridge';

const confirmOnce = createSessionConfirmHandler(async ({ toolName, description }) =>
  window.confirm(`Allow "${toolName}" (${description}) for this session?`)
);

const bridge = new WebMcpBridge({
  confirmPolicy: 'all_mutations',
  onConfirmRequired: confirmOnce,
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

- **`BridgeOptions`**, **`ScopedBridgeOptions`**, **`BridgeErrorContext`**, **`AuditLogEntry`**, **`TargetSpec`**, **`ConcurrencyMode`**, **`RateLimitConfig`**, **`ConfirmPolicy`**
- **`ToolRiskLevel`** — `'read' | 'mutate_low' | 'mutate_high'`.
- **`JSONSchema`**, **`JSONSchemaProperty`**, **`InferJSONSchema`**, **`InferJSONSchemaProperty`** — Recursive schema types and compile-time inference helpers.
- **`StandardSchemaV1`**, **`StandardSchemaV1Result`**, **`StandardSchemaV1Issue`** — Zero-dependency Standard Schema v1 interfaces (Zod, Valibot, ArkType).
- **`ToolAnnotations`** — `{ readOnlyHint?, destructiveHint?, idempotentHint?, openWorldHint?, consequentialHint? }`.
- **`AgentToolDefinition<TInput>`** & **`AnyAgentToolDefinition`** — Tool specification passed to `register()` / `registerMany()`.
- **`ToolExecutionContext`** — `{ signal: AbortSignal; confirmedByHuman: boolean }`.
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

Automatically registers tools on mount, cleans up on unmount (StrictMode-safe), and keeps `execute` / `isAvailable` closures fresh without re-registering on every render:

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

Provides composition helpers backed by `watchEffect` and `onScopeDispose`, supporting reactive `Ref` / getter definitions and an optional reactive `enabled` flag:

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
- **Declare every expected input property in `inputSchema.properties`**: Undeclared keys (including inside nested objects with `properties`) are stripped during sanitization unless `additionalProperties: true` is set.
- **Guard stateful mutations with `concurrency`**: Use `concurrency: 'drop'` or `'serial'` on checkout/payment/write tools to prevent duplicate concurrent executions from an agent.
- **Propagate `context.signal`**: Inside `execute(input, { signal })`, pass `signal` to `fetch()` or cancellable async operations so agent-initiated, `'abort-previous'`, or unmount-initiated cancellations abort in-flight work cleanly.
- **Use `isAvailable()` for state/auth gating**: Return `false` when the tool should not run in the current route, auth state, or application state.

## Development & Publishing

```bash
pnpm install
pnpm run typecheck    # Type-check all source files
pnpm test             # Run the Vitest unit test suite
pnpm run build        # Clean dist/ and compile library via tsconfig.build.json
pnpm run build:pages  # Build library and assemble GitHub Pages site in _site/
pnpm run package      # Type-check, test, build, and generate local .tgz tarball
```

Publish to npm (`prepublishOnly` automatically runs `typecheck`, `test`, and `build`):

```bash
pnpm publish --dry-run --no-git-checks
pnpm publish --no-git-checks
```

## License

[MIT](./LICENSE) © 2026 Gil Fink
