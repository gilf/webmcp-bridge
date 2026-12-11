<div align="center">
  <img src="https://github.com/gilf/webmcp-bridge/blob/main/images/webmcp-bridge-logo.png" alt="webmcp-bridge Logo" width="250" />
</div>

# @gilfink/webmcp-bridge

A zero-dependency TypeScript ESM library for safely registering and executing browser **WebMCP** (`document.modelContext` / `navigator.modelContext`) tools with schema validation, risk-tiered Human-in-the-Loop (HITL) confirmation, `AbortSignal` lifecycle binding, and audit logging.

## Features

- **Spec-resilient context resolution** — Prefers the standard `document.modelContext` surface, falls back to the earlier `navigator.modelContext` draft, and degrades gracefully when WebMCP is unavailable (e.g. SSR or unsupported browsers).
- **Schema validation & input sanitization** — Enforces required fields, primitive/array/object runtime types, `enum` allow-lists, and strips undeclared properties (`additionalProperties: false`).
- **Risk-tiered HITL confirmation** — Classifies tools as `'read'`, `'mutate_low'`, or `'mutate_high'`. High-risk tools are blocked unless a confirmation handler approves execution.
- **Lifecycle & cancellation** — Automatically binds per-tool `AbortController`s, links optional external `AbortSignal`s (e.g. SPA route or component unmount), and combines them with per-call agent abort signals via `AbortSignal.any()`.
- **Structured audit logging** — Emits timestamped audit events (`success`, `rejected`, `aborted`, `error`) with execution duration and resolved spec target.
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

The example below (adapted from [src/example.ts](./src/example.ts)) creates a namespaced bridge with a HITL confirmation dialog and audit logger, then registers read, low-risk mutation, and high-risk checkout tools for a shopping cart:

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
   - Non-null object return values are JSON-serialized into `content[0].text` **and** attached as `structuredContent`.
   - Any thrown error (including `AbortError`) is caught and returned as `{ isError: true, content: [{ type: 'text', text: message }] }` rather than rejecting unhandled.
6. **Audit logging** — Invokes `onAuditLog` with the tool name, resolved spec, risk level, outcome status, and elapsed duration in milliseconds.

## API Reference

### `WebMcpBridge`

Main class for managing WebMCP tool registrations.

#### `new WebMcpBridge(options?: BridgeOptions)`

Creates a new bridge instance.

| Option | Type | Description |
| --- | --- | --- |
| `namespace` | `string` (optional) | Prefix added to every registered tool name as `${namespace}_${def.name}`. |
| `onConfirmRequired` | `HitlConfirmationHandler` (optional) | Async callback invoked before executing any tool with `riskLevel: 'mutate_high'`. Must resolve to `true` to allow execution or `false` to reject. |
| `onAuditLog` | `(entry: AuditLogEntry) => void` (optional) | Receives an audit record after every tool invocation completes, is rejected, aborts, or errors. |

`AuditLogEntry` shape:

```ts
{
  timestamp: string; // ISO-8601 timestamp
  tool: string;      // Full (namespaced) tool name
  targetSpec: 'document' | 'navigator' | 'fallback';
  riskLevel: string; // 'read' | 'mutate_low' | 'mutate_high'
  status: 'success' | 'rejected' | 'aborted' | 'error';
  durationMs: number;
}
```

#### `bridge.resolveContext()`

```ts
resolveContext(): {
  api: ModelContextAPI | null;
  spec: 'document' | 'navigator' | 'fallback';
}
```

Detects the active browser WebMCP surface in priority order:
1. `document.modelContext` (`spec: 'document'`)
2. `navigator.modelContext` (`spec: 'navigator'`)
3. Neither available (`api: null`, `spec: 'fallback'`)

#### `bridge.isSupported()`

```ts
isSupported(): boolean
```

Returns `true` if either `document.modelContext` or `navigator.modelContext` is available in the current environment.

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
- Automatically sets `additionalProperties: false` on the schema passed to the native `registerTool` call.

#### `bridge.unregister(fullName)`

```ts
unregister(fullName: string): void
```

Unregisters a single active tool by its **full name** (including `${namespace}_` if a `namespace` was configured) and aborts its internal `AbortController`.

#### `bridge.destroy()`

```ts
destroy(): void
```

Unregisters and aborts all active tools managed by this bridge instance.

---

### Exported Types

All types are exported from the package root (`@gilfink/webmcp-bridge`):

- **`BridgeOptions`** — Configuration object for `new WebMcpBridge(options)`.
- **`ToolRiskLevel`** — `'read' | 'mutate_low' | 'mutate_high'`.
- **`JSONSchema`** — Object schema describing tool input parameters:
  ```ts
  export interface JSONSchema {
    type: 'object';
    properties: Record<
      string,
      {
        type: 'string' | 'number' | 'boolean' | 'array' | 'object';
        description?: string;
        enum?: string[];
      }
    >;
    required?: string[];
    additionalProperties?: boolean;
  }
  ```
- **`AgentToolDefinition<TInput = Record<string, unknown>>`** — Tool specification passed to `bridge.register()`:
  ```ts
  export interface AgentToolDefinition<TInput = Record<string, unknown>> {
    name: string;
    description: string;
    inputSchema: JSONSchema;
    riskLevel: ToolRiskLevel;
    isAvailable?: () => boolean;
    execute: (input: TInput, context: ToolExecutionContext) => Promise<unknown>;
  }
  ```
- **`ToolExecutionContext`** — Second argument passed to `def.execute(input, context)`:
  ```ts
  export interface ToolExecutionContext {
    signal: AbortSignal;
    confirmedByHuman: boolean;
  }
  ```
- **`AgentToolResult`** — Standard MCP-style tool response returned to the browser agent:
  ```ts
  export interface AgentToolResult {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  }
  ```
- **`HitlConfirmationHandler`** — Confirmation callback signature:
  ```ts
  export type HitlConfirmationHandler = (request: {
    toolName: string;
    description: string;
    input: Record<string, unknown>;
    signal: AbortSignal;
  }) => Promise<boolean>;
  ```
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

- **Always use the returned cleanup function (or pass an `AbortSignal`)** when registering tools inside UI components or routes to prevent stale handlers or memory leaks.
- **Namespace-aware `unregister()`**: If `new WebMcpBridge({ namespace: 'app' })` is used, tool `'get_user'` is registered as `'app_get_user'`. Prefer calling the cleanup function returned by `register()` rather than hardcoding the prefixed string.
- **Always configure `onConfirmRequired` for `'mutate_high'` tools**: High-risk tools (payments, deletions, irreversible state changes) fail closed with an error if no HITL handler is supplied.
- **Declare every expected input property in `inputSchema.properties`**: Undeclared keys are stripped during sanitization before `execute` runs.
- **Flat property validation**: Built-in validation checks top-level properties (`required`, `type`, and `enum` compared against `String(val)`). Perform deeper nested validation inside `execute` if your tool accepts nested objects or typed arrays.
- **Propagate `context.signal`**: Inside `execute(input, { signal })`, pass `signal` to `fetch()` or cancellable async operations so agent-initiated or unmount-initiated cancellations abort in-flight work cleanly.
- **Use `isAvailable()` for state/auth gating**: Return `false` when the tool should not run in the current route, auth state, or application state.

## Development & Publishing

```bash
pnpm install
pnpm run typecheck   # Type-check all source files (including src/example.ts)
pnpm run build       # Clean dist/ and compile library via tsconfig.build.json
pnpm run package     # Type-check, build, and generate local .tgz tarball
```

Publish to npm (`prepublishOnly` automatically runs `typecheck` and `build`):

```bash
pnpm publish --dry-run --no-git-checks
pnpm publish --no-git-checks
```

## License

[MIT](./LICENSE) © 2026 Gil Fink
