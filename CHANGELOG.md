# Changelog

## 0.3.0

A security and correctness release. Several fixes change behaviour; read **Breaking changes** before upgrading.

### Security fixes

- **Approved input can no longer be changed after confirmation.** Middleware previously ran after the human approved a call and could replace `ctx.input` (bypassing both the approval and schema validation). The input shown to the human is now deep-frozen, and the middleware context is frozen; `execute` receives a mutable copy of exactly what was approved.
- **Session approvals are keyed by tool and arguments.** `createSessionConfirmHandler()` used to approve every future call of a tool after one approval (approving a $1 transfer approved a $50,000 one). The default key now includes the arguments. Concurrent identical prompts are shared, and approvals can expire with `ttlMs`.
- **Only an explicit `true` approves a confirmation.** Truthy non-boolean values from a confirmation handler are treated as declined.
- **Internal error messages are hidden from the agent.** Exceptions thrown by `execute` (which can contain hostnames, SQL, tokens) are replaced with a generic message that includes the invocation id. The real error goes to `onError` (`source: 'execute'`) and to the audit entry's `errorMessage`. Throw `ToolError` for messages the agent should see.
- **`__proto__` keys are rejected at any depth**, including inside free-form objects and arrays, instead of being stripped at the top level only.
- **Rate limits can no longer be reset by re-registering a tool**, and only calls that pass validation consume quota.
- **Schemas returned by `listTools()`/`getTool()` are frozen copies**, so reading code cannot weaken validation at runtime.
- **Argument size and nesting depth are capped** (`maxArgumentsSize`, default 1,000,000 characters; depth 64).

### Logic and functional fixes

- `timeoutMs` no longer counts time spent waiting for the human or for a `'serial'` turn.
- Timeouts return at the deadline even when the tool ignores its `AbortSignal`, and the result tells the agent the operation may still complete. The eventual outcome is audited with `late: true`. A call that completed is never reported as aborted.
- `'serial'` and `'drop'` locks are held until a timed-out execution really settles, so a tool never runs twice concurrently.
- Misspelled or unknown argument keys are rejected with a message listing the allowed parameters, instead of being dropped silently (which made a call run with defaults).
- A throwing `isAvailable()` marks the tool unavailable (reported via `onError`) instead of breaking `register()` and leaking a native registration.
- `registerMany()` is all-or-nothing: if one registration fails, the previous ones are rolled back.
- `structuredContent` is always plain JSON (BigInt → string, Date → ISO string, functions dropped, true cycles → `"[Circular]"`).
- Schema properties named `constructor` or `prototype` now work.
- Full tool-name collisions between scopes (e.g. scope `a` + `b_c` vs scope `a_b` + `c`) throw instead of silently replacing each other, and `scope.destroy()` never removes a tool another owner has taken over.
- `scope.use()` middleware applies only to that scope's tools and is removed by `scope.destroy()`.
- Re-registering the same tool (for example after a React re-render or a Vue metadata change) no longer aborts calls that are already running.
- Vue: reactive state read inside `isAvailable`, `execute` or tool-change listeners no longer causes the tool to be re-registered. Disposing the scope still unregisters synchronously.
- React: an inline validator no longer forces a re-registration on every render when an explicit `inputSchema` is given, and `useWebMcpTools` resolves the latest definition by tool name instead of array index.
- `pattern` is compiled once with the unicode flag (with a fallback) and validated at registration; string lengths count code points.
- Broken schemas (invalid `pattern`, unresolvable `$ref`, unknown `type`) throw at registration time instead of on every call.

### New features

- JSON Schema: nullable type arrays, `const`, `format` (`email`, `uri`/`url`, `uuid`, `date`, `date-time`, `time`, `ipv4`), `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `uniqueItems`, `anyOf`/`oneOf`/`allOf`, local `$ref` (`#/$defs`, `#/definitions`), and `additionalProperties` schemas. `defineTool()` infers `const`, nullable, and union types.
- `inputSchema` can be omitted when the validator implements Standard JSON Schema (`~standard.jsonSchema`); see `resolveInputSchema()`.
- `outputSchema`: advertised to the agent, validated, and used to strip undeclared fields from `structuredContent`.
- Per-tool `confirmation: { required, message }`, `confirmationTimeoutMs`, and confirmation through the agent's `client.requestUserInteraction()` when available. Confirmation requests now include `message`, `riskLevel`, `annotations` and `invocationId`.
- Guards (`options.guards`, `bridge.guard()`, `scope.guard()`) that block a call before the user is prompted.
- `bridge.refresh()` and `availability: 'hide'`: register tools natively once a WebMCP polyfill loads, and keep unavailable tools out of the agent's list. `RegisteredToolInfo` gains `exposed`, `scopePath`, `outputSchema` and `maxQueueSize`; `onToolsChange` emits `'updated'`.
- `maxQueueSize` for `'serial'` tools.
- Audit entries gain `invocationId`, `confirmedByHuman`, `errorCode`, `errorMessage`, optional `input` (`auditInput`), and `late`. New statuses: `invalid`, `unavailable`, `blocked`, `timeout`, `dropped`.
- `ToolExecutionContext` gains `invocationId` and `client`.
- `unknownArguments: 'strip'` and `exposeErrorMessages` options to opt back into the previous lenient behaviour.
- Tooling: PR CI workflow (Node 20 and 22), `pnpm run test:coverage` with thresholds, and `pnpm run typecheck` now covers tests and examples.

### Breaking changes and migration

| Change | Migration |
| --- | --- |
| Unknown argument keys are rejected | Declare every parameter, set `additionalProperties: true` on a schema, or pass `unknownArguments: 'strip'` to the bridge. |
| Non-`ToolError` messages are hidden from the agent | Throw `ToolError` for user-facing messages, or set `exposeErrorMessages: true`. |
| Middleware context and input are read-only | Transform input in a Standard Schema `validator` instead of in middleware. Middleware can still transform the result. |
| Session approvals are per tool + arguments | Pass `{ granularity: 'tool' }` to `createSessionConfirmHandler()` for the old behaviour. `isApproved()` takes the new key; use `keyFor(request)` to compute it. |
| New audit statuses | Timeouts are `'timeout'` (was `'aborted'`), dropped calls are `'dropped'` (was `'error'`), validation failures `'invalid'`, unavailable tools `'unavailable'`, missing HITL handler and guard blocks `'blocked'`. Update exhaustive `switch` statements. |
| Name validation | Tool, scope and namespace names may only contain `A-Z a-z 0-9 _ . -`; full names are limited to 128 characters. |
| Name collisions throw | Rename one of the colliding tools or scopes. |
| `HitlConfirmationRequest.input` is frozen | Copy it before modifying it in your confirmation UI. |
| `AgentToolDefinition.inputSchema` is optional in the type | Code that reads `def.inputSchema` should handle `undefined`, or use `resolveInputSchema(def)`. |
| React/Vue unregister on unmount is deferred by one microtask | Await a microtask (`await Promise.resolve()`) in tests that assert removal right after unmount. Vue scope disposal is still synchronous. |
