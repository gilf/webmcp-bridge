# GEMINI.md — Project Tech Stack, Development Rules & Context References

This document serves as the canonical reference and behavioral guide for AI agents and developers contributing to `@gilfink/webmcp-bridge`.

---

## 1. Project Overview & Philosophy

- **Package Name**: `@gilfink/webmcp-bridge`
- **Repository**: `https://github.com/gilf/webmcp-bridge`
- **Live Playground (GitHub Pages)**: `https://gilf.github.io/webmcp-bridge/`
- **Core Mission**: A production-grade, zero-dependency TypeScript ESM library that lets web applications safely register and execute browser **WebMCP** (`document.modelContext` / `navigator.modelContext`) tools with recursive JSON Schema validation, Standard Schema v1 compatibility, risk-tiered Human-in-the-Loop (HITL) confirmation, concurrency/timeout/rate-limit guardrails, composable middleware, scoped bridges, and structured audit logging.
- **Zero-Dependency Core Rule**:
  - The runtime package (`src/core/`, `src/schema/`, `src/types/`, `src/testing/`) **must have ZERO external runtime dependencies** (no `"dependencies"` block in `package.json`).
  - Framework adapters (`src/adapters/{react,angular,vue,lit}.ts`) are exposed as optional subpath exports with **optional `peerDependencies`** (`peerDependenciesMeta.<pkg>.optional = true`) so installing `@gilfink/webmcp-bridge` never pulls in unwanted frameworks.
  - Standard Schema v1 support (`StandardSchemaV1` in `src/types/schema.ts`) is defined purely as a structural TypeScript interface with zero runtime dependency on Zod, Valibot, or ArkType.

---

## 2. Project Tech Stack & Architecture

- **Language & Compiler**: TypeScript (`^7.0.2`), strict mode (`strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `verbatimModuleSyntax`, `isolatedModules`), targeting `ES2022` with `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`.
- **Package Format**: Native ESM (`"type": "module"`). All relative imports inside `src/` and `test/` **must use explicit `.js` extensions** (e.g., `import { WebMcpBridge } from './core/bridge.js'`) so emitted `.js` and `.d.ts` files resolve cleanly in Node.js, browsers, and bundlers.
- **Package Manager**: `pnpm` (Node.js `>=20`).
- **Testing**: `vitest` (`pnpm test`) with mirrored test suites under `test/`.
- **Build & Packaging**:
  - `tsconfig.json` — Type-checking config (`pnpm run typecheck`).
  - `tsconfig.build.json` — Library emit config (`declaration: true`, `declarationMap: false`, `sourceMap: true`) outputting to `dist/`.
  - `scripts/build-pages.mjs` + `.github/workflows/deploy-pages.yml` — Assembles `_site/` (combining `docs/`, compiled `dist/`, and `images/`) for GitHub Pages deployment.
- **Spec-Resilient WebMCP Resolution**:
  - `WebMcpBridge.resolveContext()` resolves surfaces in priority order:
    1. Explicit `options.modelContext` (`spec: 'custom'`)
    2. `document.modelContext` (`spec: 'document'`)
    3. `navigator.modelContext` (`spec: 'navigator'`)
    4. None available (`api: null`, `spec: 'fallback'`)
  - **No Global DOM Augmentation Rule**: Never add `declare global { interface Document { modelContext?: ... } }` to `src/types/`. Modern packages like `@angular/core@22` and official WebMCP DOM types define `readonly modelContext?: WebMCP.ModelContext`, and conflicting global declarations trigger `TS2687`/`TS2717` in downstream apps. Keep `document`/`navigator` lookups scoped inside `WebMcpBridge.resolveContext()`.

---

## 3. Core Capabilities & Module Directory (`Context & Memory References`)

### Entry Points & Subpath Exports ([package.json](./package.json))
- `@gilfink/webmcp-bridge` → [src/index.ts](./src/index.ts)
- `@gilfink/webmcp-bridge/testing` → [src/testing/index.ts](./src/testing/index.ts)
- `@gilfink/webmcp-bridge/react` → [src/adapters/react.ts](./src/adapters/react.ts)
- `@gilfink/webmcp-bridge/angular` → [src/adapters/angular.ts](./src/adapters/angular.ts)
- `@gilfink/webmcp-bridge/vue` → [src/adapters/vue.ts](./src/adapters/vue.ts)
- `@gilfink/webmcp-bridge/lit` → [src/adapters/lit.ts](./src/adapters/lit.ts)

### Core Runtime ([src/core/](./src/core/))
- **[bridge.ts](./src/core/bridge.ts)**: `WebMcpBridge` and `BridgeOptions` — registration (`register`, all-or-nothing `registerMany`, origin-based collision detection, same-origin replacement that keeps running calls and per-name runtime state), native sync (`refresh`, `availability: 'hide'`), and the execution pipeline: admission (size, drop, queue cap, abort-previous) → serial turn → availability → schema + Standard Schema validation → frozen input snapshot → rate limit → guards → HITL (`confirmation`, `confirmPolicy`, `confirmationTimeoutMs`, `requestUserInteraction`) → timeout starts → frozen-context middleware → execute → output formatting/`outputSchema` → error redaction → audit (with `late` entries for detached executions). Also introspection (`listTools`, `getTool`, `has`), `onToolsChange`, `use`, `guard`, `scope`, `unregister`, and `destroy`.
- **[scopedBridge.ts](./src/core/scopedBridge.ts)**: `ScopedWebMcpBridge` — child bridge created via `bridge.scope(subNamespace, options?)` with a `path`, scope-local `use()`/`guard()`, owner-checked `unregister()`/`destroy()`, and isolated `listTools()`/`onToolsChange()`.
- **[hitl.ts](./src/core/hitl.ts)**: `requiresConfirmation()` (per-tool `confirmation.required` first, then `'mutate_high' | 'all_mutations' | 'always' | 'never' | predicate`), `getConfirmationMessage()`, and `createSessionConfirmHandler()` (approvals keyed by tool + arguments by default, `ttlMs`, shared concurrent prompts, never caches rejections).
- **[errors.ts](./src/core/errors.ts)**: `ToolError` (agent-visible message + `code`) and `isToolError()`.
- **[json.ts](./src/core/json.ts)**: `safeJsonStringify()` (BigInt, true cycles, `__proto__`), `toJsonSafe()`, `stableStringify()`, `cloneSnapshot()`, `deepFreeze()`.
- **[signals.ts](./src/core/signals.ts)**: `combineSignals()` (uses `AbortSignal.any` with leak-free fallback), `raceWithSignal()`, `createTimeoutSignal()`, `waitForTurn()`, `throwIfAborted()`, `abortReasonToError()`, `isAbortError()`, and `getErrorMessage()`.
- **[result.ts](./src/core/result.ts)**: `deriveAnnotations()` (auto-maps `riskLevel` to MCP/WebMCP hints), `isAgentToolResult()`, `formatToolOutput()` (always JSON-safe `structuredContent`), and `errorResult()`.

### Schema Validation & Tool Definition ([src/schema/](./src/schema/))
- **[validator.ts](./src/schema/validator.ts)**: `validateAndSanitize(args, schema, { unknownArguments })` — recursive validator & sanitizer: type arrays/`null`, `enum`, `const`, cloned `default`s, code-point `minLength`/`maxLength`, cached unicode `pattern`, `format`, `minimum`/`maximum`/`exclusive*`/`multipleOf`, `minItems`/`maxItems`/`uniqueItems`, `items`, nested objects, `additionalProperties` (boolean or schema), `anyOf`/`oneOf`/`allOf`, local `$ref`, depth limit, unknown-key rejection, and `__proto__` rejection at any depth. `assertValidSchema()` checks schemas at registration.
- **[defineTool.ts](./src/schema/defineTool.ts)**: `defineTool()` (zero-runtime helper inferring `TInput` from `const` JSON Schema — including `const`, nullable and union types — or `StandardSchemaV1`), `resolveInputSchema()` (derives JSON Schema from Standard JSON Schema validators), `InferJSONSchema`, and `formatStandardSchemaIssues()`.

### Type Definitions ([src/types/](./src/types/))
- **[index.ts](./src/types/index.ts)** — Barrel re-exporting [schema.ts](./src/types/schema.ts), [webmcp.ts](./src/types/webmcp.ts), and [bridge.ts](./src/types/bridge.ts).

### Testing Harness ([src/testing/](./src/testing/))
- **[mockModelContext.ts](./src/testing/mockModelContext.ts)**: `createMockModelContext()` — in-memory `ModelContextAPI` simulator with `invoke()`, `getTools()`, `getTool()`, `hasTool()`, `clear()`, and reversible global `install('document' | 'navigator')`.
- **[testBridge.ts](./src/testing/testBridge.ts)**: `createTestBridge()` — isolated test harness capturing `auditLogs` and `confirmations`, with `autoConfirm`, `invoke()`, `reset()`, and `cleanup()`.

### Framework Adapters ([src/adapters/](./src/adapters/))
- **[shared.ts](./src/adapters/shared.ts)**: `toToolMetadataKey()`, `createLiveToolDefinition()` (callbacks always resolve to the latest definition) and `deferUnregister()` (lets same-tick re-registration replace a tool without aborting running calls).
- **[react.ts](./src/adapters/react.ts)**: `WebMcpProvider`, `WebMcpContext`, `useWebMcpBridge`, `useWebMcpTool`, `useWebMcpTools` (StrictMode-safe, stale-closure-free via refs and live definitions).
- **[angular.ts](./src/adapters/angular.ts)**: Pure functional DI (`WEBMCP_BRIDGE`, `provideWebMcpBridge`, `injectWebMcpBridge`, `registerWebMcpTool`, `registerWebMcpTools`) backed by `DestroyRef` — no decorators or `ng-packagr` required.
- **[vue.ts](./src/adapters/vue.ts)**: `WEBMCP_BRIDGE_KEY`, `provideWebMcpBridge`, `useWebMcpBridge`, `useWebMcpTool`, `useWebMcpTools` backed by `watch` (tracks only metadata) and `onScopeDispose` (synchronous unregister on dispose).
- **[lit.ts](./src/adapters/lit.ts)**: `WebMcpController` implementing Lit's `ReactiveController` (type-only import, zero runtime dependency on `lit`).

### Examples, Playground & Tests
- **[examples/cart-store.ts](./examples/cart-store.ts)**: Reference shopping cart example.
- **[docs/](./docs/)**: Interactive GitHub Pages demo playground consuming the compiled library directly.
- **[test/](./test/)**: Mirrored Vitest suites (`core/`, `schema/`, `testing/`, `adapters/`); `test/core/regressions.test.ts` pins every security/logic fix from 0.3.0.

---

## 4. Development & Operational Rules

### 1. Automated Verification Commands
Before completing any code change, run and ensure **0 errors and 0 test failures**:

```bash
pnpm run typecheck      # Strict TypeScript check across src/, test/ and examples/
pnpm test               # Runs all Vitest suites under test/
pnpm run test:coverage  # Tests with V8 coverage thresholds (CI gate)
pnpm run build        # Cleans dist/ and compiles library via tsconfig.build.json
pnpm run package      # Full release check: typecheck + test + build + pnpm pack
pnpm run build:pages  # Builds dist/ and assembles static GitHub Pages bundle in _site/
```

### 2. Code Integrity & Library Guardrails
- **Explicit `.js` Extensions**: Always write `.js` on relative imports in `src/` and `test/`. Do not enable `rewriteRelativeImportExtensions` (TypeScript 7 leaves `.ts` unrewritten inside emitted `.d.ts` files).
- **Observer Isolation**: User callbacks (`onAuditLog`, `onToolsChange`) must always run inside `try/catch` and report failures via `onError` so observer exceptions can never corrupt tool execution results or teardown loops.
- **Abort Semantics**: Always abort internal `AbortController`s with `new DOMException('...', 'AbortError')` (or `'TimeoutError'`) so `signal.throwIfAborted()` is consistently classified as `'aborted'`.
- **Keep Adapter Metadata in Sync**: Whenever a new data field is added to `AgentToolDefinition`, include it in `toToolMetadataKey()`; whenever a new callback field is added, proxy it to the latest definition in `createLiveToolDefinition()` ([src/adapters/shared.ts](./src/adapters/shared.ts)).
- **Security Invariants**: The input passed to HITL, guards and middleware must stay frozen; only `ToolError` messages may reach the agent by default; unknown argument keys are rejected by default; a completed execution must never be reported as aborted; `'serial'`/`'drop'` locks are released only when the underlying execution settles.
- **No Circular Runtime Imports**: Keep module dependencies acyclic (`types/` ← `schema/` & `core/{signals,result,hitl}` ← `core/scopedBridge` ← `core/bridge` ← `index.ts`, `testing/`, `adapters/`). Use `import type` across module boundaries wherever possible.
- **Preserve Documentation & Public API**: Keep [README.md](./README.md) and this file updated whenever public APIs, exports, or directory structure change. Never break existing subpath exports (`@gilfink/webmcp-bridge`, `/react`, `/angular`, `/vue`, `/lit`, `/testing`).
