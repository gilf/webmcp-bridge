import { formatStandardSchemaIssues, resolveInputSchema } from '../schema/defineTool.js';
import { assertValidSchema, validateAndSanitize } from '../schema/validator.js';
import type {
  AgentToolDefinition,
  AgentToolResult,
  AnyAgentToolDefinition,
  AuditLogEntry,
  AuditStatus,
  AvailabilityMode,
  BridgeErrorContext,
  ConcurrencyMode,
  ConfirmPolicy,
  HitlConfirmationHandler,
  HitlConfirmationRequest,
  JSONSchema,
  ModelContextAPI,
  ModelContextClient,
  NativeModelContextTool,
  RateLimitConfig,
  RegisteredToolInfo,
  ScopedBridgeOptions,
  TargetSpec,
  ToolAnnotations,
  ToolGuard,
  ToolGuardContext,
  ToolMiddleware,
  ToolMiddlewareContext,
  ToolsChangeListener,
  UnknownArgumentsMode,
} from '../types/index.js';
import { ToolError, type ToolErrorCode } from './errors.js';
import { getConfirmationMessage, requiresConfirmation } from './hitl.js';
import { cloneSnapshot, deepFreeze, safeJsonStringify } from './json.js';
import { deriveAnnotations, errorResult, formatToolOutput, isAgentToolResult } from './result.js';
import { ScopedWebMcpBridge } from './scopedBridge.js';
import {
  combineSignals,
  createTimeoutSignal,
  getErrorMessage,
  isAbortError,
  raceWithSignal,
  throwIfAborted,
  waitForTurn,
} from './signals.js';

export interface BridgeOptions {
  namespace?: string;
  onConfirmRequired?: HitlConfirmationHandler;
  /** Controls which tool invocations require HITL confirmation (default: `'mutate_high'`). */
  confirmPolicy?: ConfirmPolicy;
  /** Maximum time to wait for a human decision; expiry counts as declined. */
  confirmationTimeoutMs?: number;
  onAuditLog?: (entry: AuditLogEntry) => void;
  onToolsChange?: ToolsChangeListener;
  /** Called when an observer, availability predicate, output check or tool execution throws. */
  onError?: (error: unknown, context: BridgeErrorContext) => void;
  concurrency?: ConcurrencyMode;
  /** Default execution timeout in ms. Starts after confirmation, so human think-time never counts. */
  timeoutMs?: number;
  /** Default sliding-window rate limit; state survives re-registration of the same tool name. */
  rateLimit?: RateLimitConfig;
  /** Default maximum number of calls waiting in a `serial` queue (default: unbounded). */
  maxQueueSize?: number;
  middleware?: ToolMiddleware[];
  /** Run after validation and before confirmation; can block a call without prompting the user. */
  guards?: ToolGuard[];
  /** Optional explicit ModelContextAPI (e.g. a mock context for isolated tests). */
  modelContext?: ModelContextAPI;
  /** Undeclared argument keys are rejected by default; `'strip'` restores silent removal. */
  unknownArguments?: UnknownArgumentsMode;
  /** `'hide'` keeps unavailable tools out of the agent's tool list (call `refresh()` on state changes). */
  availability?: AvailabilityMode;
  /**
   * Messages of non-`ToolError` exceptions are hidden from the agent by default.
   * `true` exposes them; a function maps them to agent-safe text.
   */
  exposeErrorMessages?: boolean | ((error: unknown, toolName: string) => string);
  /** Include validated input in audit entries (`true`), or a redacted projection (function). */
  auditInput?: boolean | ((input: Readonly<Record<string, unknown>>, toolName: string) => unknown);
  /** Maximum serialized size of incoming arguments in characters (default 1,000,000; 0 disables). */
  maxArgumentsSize?: number;
}

/** @internal Identifies who registered a tool, so scopes cannot clobber each other. */
export interface RegistrationOrigin {
  scopePath: readonly string[];
  owner: object;
}

interface ToolRuntimeState {
  inFlight: number;
  /** Serial calls that are running or waiting for their turn. */
  serialPending: number;
  currentAbort: AbortController | null;
  serialTail: Promise<void>;
  callTimestamps: number[];
}

interface NativeBinding {
  api: ModelContextAPI;
  spec: TargetSpec;
  controller: AbortController;
  handle: { unregister?: () => void } | void;
}

interface ToolConfig {
  inputSchema: JSONSchema;
  outputSchema?: JSONSchema;
  annotations: ToolAnnotations;
  concurrency: ConcurrencyMode;
  timeoutMs?: number;
  rateLimit?: RateLimitConfig;
  maxQueueSize?: number;
}

interface ActiveRegistration {
  fullName: string;
  origin: string;
  owner: object;
  scopePath: readonly string[];
  def: AnyAgentToolDefinition;
  config: ToolConfig;
  controller: AbortController;
  native: NativeBinding | null;
  nativeTool: NativeModelContextTool;
  isAvailable: () => boolean;
  cleanup: (abortInFlight: boolean) => void;
}

interface Invocation {
  id: string;
  start: number;
  spec: TargetSpec;
  confirmedByHuman: boolean;
  input?: unknown;
}

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const NAME_PART_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DEFAULT_MAX_ARGUMENTS_SIZE = 1_000_000;
const STILL_RUNNING_NOTE =
  ' The operation may still complete in the background; verify the current state before retrying.';

const STATUS_BY_CODE: Partial<Record<ToolErrorCode, AuditStatus>> = {
  invalid_arguments: 'invalid',
  unavailable: 'unavailable',
  blocked: 'blocked',
  declined: 'rejected',
  rate_limited: 'rate_limited',
  dropped: 'dropped',
  timeout: 'timeout',
  aborted: 'aborted',
};

let invocationCounter = 0;

export class WebMcpBridge {
  private readonly namespace: string;
  private readonly onConfirmRequired?: HitlConfirmationHandler;
  private readonly confirmPolicy: ConfirmPolicy;
  private readonly confirmationTimeoutMs?: number;
  private readonly onAuditLog?: (entry: AuditLogEntry) => void;
  private readonly onError?: (error: unknown, context: BridgeErrorContext) => void;
  private readonly defaultConcurrency: ConcurrencyMode;
  private readonly defaultTimeoutMs?: number;
  private readonly defaultRateLimit?: RateLimitConfig;
  private readonly defaultMaxQueueSize?: number;
  private readonly customModelContext?: ModelContextAPI;
  private readonly unknownArguments: UnknownArgumentsMode;
  private readonly availabilityMode: AvailabilityMode;
  private readonly exposeErrorMessages: BridgeOptions['exposeErrorMessages'];
  private readonly auditInput: BridgeOptions['auditInput'];
  private readonly maxArgumentsSize: number;
  private readonly middlewares: ToolMiddleware[];
  private readonly guards: ToolGuard[];
  private readonly toolsChangeListeners = new Set<ToolsChangeListener>();
  private readonly activeTools = new Map<string, ActiveRegistration>();
  private readonly runtime = new Map<string, ToolRuntimeState>();

  constructor(options: BridgeOptions = {}) {
    if (options.namespace) {
      this.assertNamePart(options.namespace, 'namespace');
    }
    this.namespace = options.namespace ? `${options.namespace}_` : '';
    this.onConfirmRequired = options.onConfirmRequired;
    this.confirmPolicy = options.confirmPolicy ?? 'mutate_high';
    this.confirmationTimeoutMs = options.confirmationTimeoutMs;
    this.onAuditLog = options.onAuditLog;
    this.onError = options.onError;
    this.defaultConcurrency = options.concurrency ?? 'parallel';
    this.defaultTimeoutMs = options.timeoutMs;
    this.defaultRateLimit = options.rateLimit;
    this.defaultMaxQueueSize = options.maxQueueSize;
    this.customModelContext = options.modelContext;
    this.unknownArguments = options.unknownArguments ?? 'reject';
    this.availabilityMode = options.availability ?? 'advertise';
    this.exposeErrorMessages = options.exposeErrorMessages ?? false;
    this.auditInput = options.auditInput;
    this.maxArgumentsSize = options.maxArgumentsSize ?? DEFAULT_MAX_ARGUMENTS_SIZE;
    this.middlewares = options.middleware ? [...options.middleware] : [];
    this.guards = options.guards ? [...options.guards] : [];
    if (options.onToolsChange) {
      this.toolsChangeListeners.add(options.onToolsChange);
    }
  }

  public getFullToolName(rawName: string): string {
    return `${this.namespace}${rawName}`;
  }

  public scope(subNamespace: string, options: ScopedBridgeOptions = {}): ScopedWebMcpBridge {
    return new ScopedWebMcpBridge(this, subNamespace, options);
  }

  public resolveContext(): {
    api: ModelContextAPI | null;
    spec: TargetSpec;
  } {
    if (this.customModelContext) {
      return { api: this.customModelContext, spec: 'custom' };
    }
    if (typeof document !== 'undefined') {
      const docApi = (document as unknown as { modelContext?: ModelContextAPI }).modelContext;
      if (docApi) {
        return { api: docApi, spec: 'document' };
      }
    }
    if (typeof navigator !== 'undefined') {
      const navApi = (navigator as unknown as { modelContext?: ModelContextAPI }).modelContext;
      if (navApi) {
        return { api: navApi, spec: 'navigator' };
      }
    }
    return { api: null, spec: 'fallback' };
  }

  public isSupported(): boolean {
    return this.resolveContext().api !== null;
  }

  public use(middleware: ToolMiddleware): () => void {
    return this.addToList(this.middlewares, middleware);
  }

  public guard(guard: ToolGuard): () => void {
    return this.addToList(this.guards, guard);
  }

  public onToolsChange(listener: ToolsChangeListener): () => void {
    this.toolsChangeListeners.add(listener);
    return () => {
      this.toolsChangeListeners.delete(listener);
    };
  }

  public listTools(): RegisteredToolInfo[] {
    return Array.from(this.activeTools.values(), (entry) => this.toToolInfo(entry));
  }

  public getTool(name: string): RegisteredToolInfo | undefined {
    const entry = this.findActiveRegistration(name);
    return entry ? this.toToolInfo(entry) : undefined;
  }

  public has(name: string): boolean {
    return this.findActiveRegistration(name) !== undefined;
  }

  /**
   * Re-resolves the browser model context and each tool's availability, then
   * registers or unregisters tools natively to match. Call it after a WebMCP
   * polyfill loads, or (with `availability: 'hide'`) after app state changes.
   */
  public refresh(): void {
    for (const registration of Array.from(this.activeTools.values())) {
      let changed = false;
      try {
        changed = this.syncNativeRegistration(registration);
      } catch (err) {
        this.reportObserverError(err, { source: 'native', toolName: registration.fullName });
      }
      if (changed) {
        this.emitToolsChange('updated', registration.fullName);
      }
    }
  }

  public register<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>,
    externalSignal?: AbortSignal
  ): () => void {
    return this.registerWithOrigin(def, externalSignal, { scopePath: [], owner: this });
  }

  /** @internal Used by ScopedWebMcpBridge. */
  public registerWithOrigin<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>,
    externalSignal: AbortSignal | undefined,
    origin: RegistrationOrigin
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }

    this.assertNamePart(def.name, 'tool name');
    for (const part of origin.scopePath) {
      this.assertNamePart(part, 'scope name');
    }
    const fullName = `${this.namespace}${[...origin.scopePath, def.name].join('_')}`;
    if (!TOOL_NAME_PATTERN.test(fullName)) {
      throw new Error(
        `Tool name "${fullName}" is invalid: use 1-128 characters from A-Z, a-z, 0-9, "_", "." and "-".`
      );
    }

    const originKey = JSON.stringify([...origin.scopePath, def.name]);
    const existing = this.activeTools.get(fullName);
    if (existing && existing.origin !== originKey) {
      throw new Error(
        `Tool name collision: "${fullName}" is already registered by ${this.describeOrigin(existing)}. Rename one of the tools or scopes.`
      );
    }

    const config = this.toToolConfig(def as AnyAgentToolDefinition, fullName);
    const controller =
      existing && !existing.controller.signal.aborted ? existing.controller : new AbortController();
    existing?.cleanup(false);

    let cleanedUp = false;
    const registration: ActiveRegistration = {
      fullName,
      origin: originKey,
      owner: origin.owner,
      scopePath: [...origin.scopePath],
      def: def as AnyAgentToolDefinition,
      config,
      controller,
      native: null,
      nativeTool: {
        name: fullName,
        description: def.description,
        inputSchema: config.inputSchema,
        ...(config.outputSchema ? { outputSchema: config.outputSchema } : {}),
        annotations: config.annotations,
        execute: (rawArgs, client) => this.invokeTool(registration, rawArgs, client),
      },
      isAvailable: () => this.evaluateAvailability(def as AnyAgentToolDefinition, fullName),
      cleanup: (abortInFlight) => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (abortInFlight) {
          this.abortInFlight(registration);
        }
        try {
          this.detachNative(registration);
        } catch (err) {
          this.reportObserverError(err, { source: 'native', toolName: fullName });
        }
        if (this.activeTools.get(fullName) === registration) {
          this.activeTools.delete(fullName);
          this.emitToolsChange('unregistered', fullName);
        }
      },
    };
    const onExternalAbort = () => registration.cleanup(true);

    this.activeTools.set(fullName, registration);
    try {
      this.syncNativeRegistration(registration);
    } catch (err) {
      cleanedUp = true;
      this.activeTools.delete(fullName);
      throw err;
    }

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    this.emitToolsChange('registered', fullName);
    return () => registration.cleanup(true);
  }

  /** Registers all tools, or none: if any registration throws, the earlier ones are rolled back. */
  public registerMany(
    defs: ReadonlyArray<AnyAgentToolDefinition>,
    externalSignal?: AbortSignal
  ): () => void {
    return this.registerAll(defs, (def) => this.register(def, externalSignal), externalSignal);
  }

  /** @internal Shared by WebMcpBridge and ScopedWebMcpBridge. */
  public registerAll(
    defs: ReadonlyArray<AnyAgentToolDefinition>,
    registerOne: (def: AnyAgentToolDefinition) => () => void,
    externalSignal?: AbortSignal
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }
    const cleanups: Array<() => void> = [];
    try {
      for (const def of defs) {
        cleanups.push(registerOne(def));
      }
    } catch (err) {
      for (const cleanup of cleanups.reverse()) {
        cleanup();
      }
      throw err;
    }
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }

  public unregister(name: string): void {
    this.findActiveRegistration(name)?.cleanup(true);
  }

  /** @internal Returns whether `fullName` is currently registered by `owner`. */
  public isOwnedBy(fullName: string, owner: object): boolean {
    return this.activeTools.get(fullName)?.owner === owner;
  }

  /** @internal Unregisters `fullName` only if `owner` registered it. */
  public unregisterOwned(fullName: string, owner: object): void {
    const entry = this.activeTools.get(fullName);
    if (entry?.owner === owner) {
      entry.cleanup(true);
    }
  }

  public destroy(): void {
    for (const entry of Array.from(this.activeTools.values())) {
      entry.cleanup(true);
    }
    this.runtime.clear();
  }

  private addToList<T>(list: T[], item: T): () => void {
    list.push(item);
    return () => {
      const idx = list.indexOf(item);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
    };
  }

  private assertNamePart(value: string, label: string): void {
    if (typeof value !== 'string' || !NAME_PART_PATTERN.test(value)) {
      throw new Error(
        `Invalid ${label} "${String(value)}": use only A-Z, a-z, 0-9, "_", "." and "-".`
      );
    }
  }

  private describeOrigin(entry: ActiveRegistration): string {
    return entry.scopePath.length > 0
      ? `scope "${entry.scopePath.join('/')}" (tool "${entry.def.name}")`
      : `tool "${entry.def.name}"`;
  }

  private toToolConfig(def: AnyAgentToolDefinition, fullName: string): ToolConfig {
    const inputSchema = this.toFrozenSchema(resolveInputSchema(def), fullName, 'inputSchema');
    const outputSchema = def.outputSchema
      ? this.toFrozenSchema(def.outputSchema, fullName, 'outputSchema')
      : undefined;
    return {
      inputSchema: deepFreeze({
        ...inputSchema,
        additionalProperties: inputSchema.additionalProperties ?? false,
      }),
      outputSchema,
      annotations: deepFreeze(deriveAnnotations(def.riskLevel, def.annotations)),
      concurrency: def.concurrency ?? this.defaultConcurrency,
      timeoutMs: def.timeoutMs ?? this.defaultTimeoutMs,
      rateLimit: def.rateLimit ?? this.defaultRateLimit,
      maxQueueSize: def.maxQueueSize ?? this.defaultMaxQueueSize,
    };
  }

  private toFrozenSchema(schema: JSONSchema, fullName: string, label: string): JSONSchema {
    const copy = JSON.parse(JSON.stringify(schema)) as JSONSchema;
    copy.properties = copy.properties ?? {};
    try {
      assertValidSchema(copy);
    } catch (err) {
      throw new Error(`Invalid ${label} for tool "${fullName}": ${getErrorMessage(err)}`);
    }
    return deepFreeze(copy);
  }

  private toToolInfo(entry: ActiveRegistration): RegisteredToolInfo {
    const { config } = entry;
    return {
      name: entry.fullName,
      rawName: entry.def.name,
      scopePath: entry.scopePath,
      description: entry.def.description,
      riskLevel: entry.def.riskLevel,
      inputSchema: config.inputSchema,
      outputSchema: config.outputSchema,
      annotations: { ...config.annotations },
      concurrency: config.concurrency,
      timeoutMs: config.timeoutMs,
      rateLimit: config.rateLimit ? { ...config.rateLimit } : undefined,
      maxQueueSize: config.maxQueueSize,
      available: entry.isAvailable(),
      exposed: entry.native !== null,
    };
  }

  private evaluateAvailability(def: AnyAgentToolDefinition, fullName: string): boolean {
    if (!def.isAvailable) {
      return true;
    }
    try {
      return Boolean(def.isAvailable());
    } catch (err) {
      this.reportObserverError(err, { source: 'isAvailable', toolName: fullName });
      return false;
    }
  }

  private syncNativeRegistration(registration: ActiveRegistration): boolean {
    const { api, spec } = this.resolveContext();
    const shouldExpose =
      api !== null && (this.availabilityMode === 'advertise' || registration.isAvailable());
    let changed = false;

    if (registration.native && (!shouldExpose || registration.native.api !== api)) {
      this.detachNative(registration);
      changed = true;
    }
    if (shouldExpose && api && !registration.native) {
      const controller = new AbortController();
      const handle = api.registerTool({ ...registration.nativeTool }, { signal: controller.signal });
      registration.native = { api, spec, controller, handle };
      changed = true;
    }
    return changed;
  }

  private detachNative(registration: ActiveRegistration): void {
    const binding = registration.native;
    if (!binding) {
      return;
    }
    registration.native = null;
    binding.controller.abort(
      new DOMException(`Tool "${registration.fullName}" unregistered`, 'AbortError')
    );
    if (binding.handle && typeof binding.handle.unregister === 'function') {
      binding.handle.unregister();
    } else if (typeof binding.api.unregisterTool === 'function') {
      binding.api.unregisterTool(registration.fullName);
    }
  }

  private abortInFlight(registration: ActiveRegistration): void {
    const reason = new DOMException(`Tool "${registration.fullName}" unregistered`, 'AbortError');
    if (!registration.controller.signal.aborted) {
      registration.controller.abort(reason);
    }
    const state = this.runtime.get(registration.fullName);
    if (state?.currentAbort && !state.currentAbort.signal.aborted) {
      state.currentAbort.abort(reason);
    }
  }

  private getRuntimeState(fullName: string): ToolRuntimeState {
    let state = this.runtime.get(fullName);
    if (!state) {
      state = {
        inFlight: 0,
        serialPending: 0,
        currentAbort: null,
        serialTail: Promise.resolve(),
        callTimestamps: [],
      };
      this.runtime.set(fullName, state);
    }
    return state;
  }

  private createInvocationId(): string {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof cryptoApi?.randomUUID === 'function') {
      return cryptoApi.randomUUID();
    }
    invocationCounter += 1;
    return `inv-${Date.now().toString(36)}-${invocationCounter}`;
  }

  private async invokeTool(
    registration: ActiveRegistration,
    rawArgs: Record<string, unknown>,
    client?: ModelContextClient
  ): Promise<AgentToolResult> {
    const invocation: Invocation = {
      id: this.createInvocationId(),
      start: performance.now(),
      spec: registration.native?.spec ?? 'fallback',
      confirmedByHuman: false,
    };
    const { config, fullName } = registration;
    const state = this.getRuntimeState(fullName);

    try {
      this.admitInvocation(registration, state, rawArgs);
    } catch (err) {
      return this.toFailureResult(registration, invocation, err, {});
    }

    state.inFlight += 1;
    let releaseTurn = () => {};
    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        state.inFlight -= 1;
        releaseTurn();
      }
    };

    let invocationAbort: AbortController | null = null;
    if (config.concurrency === 'abort-previous') {
      if (state.currentAbort && !state.currentAbort.signal.aborted) {
        state.currentAbort.abort(
          new DOMException(`Tool "${fullName}" superseded by newer invocation`, 'AbortError')
        );
      }
      invocationAbort = new AbortController();
      state.currentAbort = invocationAbort;
    }

    const preExecution = combineSignals([
      registration.controller.signal,
      invocationAbort?.signal,
      client?.signal,
    ]);
    let timeout: { signal: AbortSignal; cleanup: () => void } | null = null;
    let execution: { signal: AbortSignal; cleanup: () => void } | null = null;
    let detached = false;

    try {
      if (config.concurrency === 'serial') {
        releaseTurn = await this.waitForSerialTurn(state, preExecution.signal);
      }

      const input = await this.prepareInput(registration, rawArgs, preExecution.signal, invocation);
      this.consumeRateLimit(registration, state);
      await this.runGuards(registration, input, preExecution.signal, invocation);
      invocation.confirmedByHuman = await this.confirmInvocation(
        registration,
        input,
        preExecution.signal,
        invocation,
        client
      );
      if (!registration.isAvailable()) {
        throw new ToolError(`Tool "${fullName}" is no longer available in the current app state.`, {
          code: 'unavailable',
        });
      }
      throwIfAborted(preExecution.signal);

      if (config.timeoutMs !== undefined && config.timeoutMs > 0) {
        timeout = createTimeoutSignal(
          config.timeoutMs,
          `Tool "${fullName}" timed out after ${config.timeoutMs}ms.`
        );
      }
      execution = combineSignals([preExecution.signal, timeout?.signal]);
      const pending = this.executeWithMiddleware(registration, input, execution.signal, invocation, client);

      try {
        const result = await raceWithSignal(pending, execution.signal);
        this.log(registration, invocation, result.isError ? 'error' : 'success');
        return result;
      } catch (err) {
        if (execution.signal.aborted && !(await this.settlesPromptly(pending))) {
          detached = true;
          this.trackLateSettlement(registration, invocation, pending, settle);
        }
        throw err;
      }
    } catch (err) {
      return this.toFailureResult(registration, invocation, err, {
        preSignal: preExecution.signal,
        timeoutSignal: timeout?.signal,
        detached,
      });
    } finally {
      if (invocationAbort && state.currentAbort === invocationAbort) {
        state.currentAbort = null;
      }
      timeout?.cleanup();
      execution?.cleanup();
      preExecution.cleanup();
      if (!detached) {
        settle();
      }
    }
  }

  private admitInvocation(
    registration: ActiveRegistration,
    state: ToolRuntimeState,
    rawArgs: unknown
  ): void {
    const { config, fullName } = registration;
    if (this.maxArgumentsSize > 0) {
      const size = safeJsonStringify(rawArgs ?? {}).length;
      if (size > this.maxArgumentsSize) {
        throw new ToolError(
          `Arguments for "${fullName}" exceed the maximum size of ${this.maxArgumentsSize} characters.`,
          { code: 'invalid_arguments' }
        );
      }
    }
    if (config.concurrency === 'drop' && state.inFlight > 0) {
      throw new ToolError(`Tool "${fullName}" is already running and concurrent calls are dropped.`, {
        code: 'dropped',
      });
    }
    if (
      config.concurrency === 'serial' &&
      config.maxQueueSize !== undefined &&
      Math.max(0, state.serialPending - 1) >= config.maxQueueSize
    ) {
      throw new ToolError(
        `Tool "${fullName}" has too many queued calls (max ${config.maxQueueSize}). Try again later.`,
        { code: 'dropped' }
      );
    }
  }

  private async waitForSerialTurn(
    state: ToolRuntimeState,
    signal: AbortSignal
  ): Promise<() => void> {
    const prev = state.serialTail;
    let release!: () => void;
    state.serialTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.serialPending += 1;
    try {
      await waitForTurn(prev, signal);
    } catch (err) {
      state.serialPending -= 1;
      void prev.then(release, release);
      throw err;
    }
    return () => {
      state.serialPending -= 1;
      release();
    };
  }

  private async prepareInput(
    registration: ActiveRegistration,
    rawArgs: unknown,
    signal: AbortSignal,
    invocation: Invocation
  ): Promise<Readonly<Record<string, unknown>>> {
    const { def, config, fullName } = registration;
    throwIfAborted(signal);
    if (!registration.isAvailable()) {
      throw new ToolError(`Tool "${fullName}" is unavailable in the current app state.`, {
        code: 'unavailable',
      });
    }

    let input = validateAndSanitize<Record<string, unknown>>(rawArgs, config.inputSchema, {
      unknownArguments: this.unknownArguments,
    });

    if (def.validator) {
      const validation = await def.validator['~standard'].validate(input);
      throwIfAborted(signal);
      if (validation.issues) {
        throw new ToolError(
          `Validation failed for "${fullName}": ${formatStandardSchemaIssues(validation.issues)}`,
          { code: 'invalid_arguments' }
        );
      }
      input = validation.value as Record<string, unknown>;
    }

    const approved = deepFreeze(cloneSnapshot(input));
    if (this.auditInput) {
      try {
        invocation.input =
          typeof this.auditInput === 'function' ? this.auditInput(approved, fullName) : approved;
      } catch (err) {
        this.reportObserverError(err, { source: 'auditInput', toolName: fullName, invocationId: invocation.id });
      }
    }
    return approved;
  }

  private consumeRateLimit(registration: ActiveRegistration, state: ToolRuntimeState): void {
    const { rateLimit } = registration.config;
    if (!rateLimit || rateLimit.maxCalls <= 0 || rateLimit.windowMs <= 0) {
      return;
    }
    const now = Date.now();
    const cutoff = now - rateLimit.windowMs;
    while (state.callTimestamps.length > 0 && (state.callTimestamps[0] ?? 0) <= cutoff) {
      state.callTimestamps.shift();
    }
    if (state.callTimestamps.length >= rateLimit.maxCalls) {
      throw new ToolError(
        `Tool "${registration.fullName}" rate limit exceeded (${rateLimit.maxCalls} calls per ${rateLimit.windowMs}ms).`,
        { code: 'rate_limited' }
      );
    }
    state.callTimestamps.push(now);
  }

  private async runGuards(
    registration: ActiveRegistration,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    invocation: Invocation
  ): Promise<void> {
    if (this.guards.length === 0) {
      return;
    }
    const ctx: ToolGuardContext = Object.freeze({
      toolName: registration.fullName,
      rawName: registration.def.name,
      scopePath: registration.scopePath,
      invocationId: invocation.id,
      definition: registration.def,
      input,
      signal,
      spec: invocation.spec,
    });
    const blockedMessage = `Tool "${registration.fullName}" was blocked by a policy check.`;

    for (const guard of Array.from(this.guards)) {
      let verdict: boolean | string | void;
      try {
        verdict = await guard(ctx);
      } catch (err) {
        if (err instanceof ToolError) {
          throw err;
        }
        throw new ToolError(blockedMessage, { code: 'blocked', cause: err });
      }
      throwIfAborted(signal);
      if (verdict === false) {
        throw new ToolError(blockedMessage, { code: 'blocked' });
      }
      if (typeof verdict === 'string') {
        throw new ToolError(verdict, { code: 'blocked' });
      }
    }
  }

  private async confirmInvocation(
    registration: ActiveRegistration,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    invocation: Invocation,
    client?: ModelContextClient
  ): Promise<boolean> {
    const { def, fullName, config } = registration;
    if (!requiresConfirmation(this.confirmPolicy, def, input)) {
      return false;
    }
    const handler = this.onConfirmRequired;
    if (!handler) {
      throw new ToolError(
        `Tool "${fullName}" blocked: confirmation required, but no HITL handler configured.`,
        { code: 'blocked' }
      );
    }

    const confirmationTimeout =
      this.confirmationTimeoutMs !== undefined && this.confirmationTimeoutMs > 0
        ? createTimeoutSignal(
            this.confirmationTimeoutMs,
            `Confirmation for "${fullName}" timed out after ${this.confirmationTimeoutMs}ms.`
          )
        : null;
    const confirmSignal = combineSignals([signal, confirmationTimeout?.signal]);
    const request: HitlConfirmationRequest = Object.freeze({
      toolName: fullName,
      description: def.description,
      input,
      message: getConfirmationMessage(def, input),
      riskLevel: def.riskLevel,
      annotations: config.annotations,
      invocationId: invocation.id,
      signal: confirmSignal.signal,
    });

    try {
      const ask = () => handler(request);
      const decision =
        typeof client?.requestUserInteraction === 'function'
          ? client.requestUserInteraction(ask)
          : ask();
      const approved = await raceWithSignal(Promise.resolve(decision), confirmSignal.signal);
      if (approved !== true) {
        throw new ToolError('Action declined by the user.', { code: 'declined' });
      }
      return true;
    } catch (err) {
      if (confirmationTimeout?.signal.aborted && !signal.aborted) {
        throw new ToolError(
          `Confirmation for "${fullName}" timed out after ${this.confirmationTimeoutMs}ms; the action was not performed.`,
          { code: 'declined' }
        );
      }
      throw err;
    } finally {
      confirmationTimeout?.cleanup();
      confirmSignal.cleanup();
    }
  }

  private executeWithMiddleware(
    registration: ActiveRegistration,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    invocation: Invocation,
    client?: ModelContextClient
  ): Promise<AgentToolResult> {
    const ctx: ToolMiddlewareContext = Object.freeze({
      toolName: registration.fullName,
      rawName: registration.def.name,
      scopePath: registration.scopePath,
      invocationId: invocation.id,
      definition: registration.def,
      input,
      signal,
      confirmedByHuman: invocation.confirmedByHuman,
      spec: invocation.spec,
    });

    return this.runMiddlewares(ctx, async () => {
      const output = await registration.def.execute(cloneSnapshot(input), {
        signal,
        confirmedByHuman: invocation.confirmedByHuman,
        invocationId: invocation.id,
        client,
      });
      return this.toCheckedOutput(registration, output, invocation);
    });
  }

  private toCheckedOutput(
    registration: ActiveRegistration,
    output: unknown,
    invocation: Invocation
  ): AgentToolResult {
    const result = formatToolOutput(output);
    const { outputSchema } = registration.config;
    if (!outputSchema || result.isError) {
      return result;
    }
    try {
      if (!result.structuredContent) {
        throw new Error('the tool returned no object to use as structuredContent');
      }
      const structuredContent = validateAndSanitize<Record<string, unknown>>(
        result.structuredContent,
        outputSchema,
        { unknownArguments: 'strip' }
      );
      const regenerateText =
        !isAgentToolResult(output) && result.content.length === 1 && result.content[0]?.type === 'text';
      return {
        ...result,
        content: regenerateText ? [{ type: 'text', text: safeJsonStringify(structuredContent) }] : result.content,
        structuredContent,
      };
    } catch (err) {
      this.reportObserverError(err, {
        source: 'outputSchema',
        toolName: registration.fullName,
        invocationId: invocation.id,
      });
      throw new ToolError(
        `Tool "${registration.fullName}" produced output that does not match its outputSchema.`,
        { code: 'invalid_output', cause: err }
      );
    }
  }

  /** Gives a tool that honours its abort signal one macrotask to settle before it is considered detached. */
  private async settlesPromptly(pending: Promise<unknown>): Promise<boolean> {
    let done = false;
    const markDone = () => {
      done = true;
    };
    pending.then(markDone, markDone);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return done;
  }

  private trackLateSettlement(
    registration: ActiveRegistration,
    invocation: Invocation,
    pending: Promise<AgentToolResult>,
    settle: () => void
  ): void {
    pending
      .then(
        (result) => this.log(registration, invocation, result.isError ? 'error' : 'success', { late: true }),
        (err: unknown) =>
          this.log(registration, invocation, isAbortError(err) ? 'aborted' : 'error', {
            late: true,
            errorMessage: getErrorMessage(err),
          })
      )
      .then(settle, settle);
  }

  private toFailureResult(
    registration: ActiveRegistration,
    invocation: Invocation,
    err: unknown,
    context: { preSignal?: AbortSignal; timeoutSignal?: AbortSignal; detached?: boolean }
  ): AgentToolResult {
    const { fullName } = registration;
    let status: AuditStatus;
    let code: ToolErrorCode;
    let agentMessage: string;

    if (context.timeoutSignal?.aborted && (context.detached || isAbortError(err))) {
      status = 'timeout';
      code = 'timeout';
      agentMessage = `Tool "${fullName}" timed out after ${registration.config.timeoutMs}ms.`;
    } else if (err instanceof ToolError) {
      status = STATUS_BY_CODE[err.code] ?? 'error';
      code = err.code;
      agentMessage = err.message;
    } else if (isAbortError(err, context.preSignal)) {
      status = 'aborted';
      code = 'aborted';
      agentMessage = getErrorMessage(err, context.preSignal);
    } else {
      status = 'error';
      code = 'failed';
      agentMessage = this.toAgentSafeMessage(err, fullName, invocation);
    }

    if (context.detached) {
      agentMessage += STILL_RUNNING_NOTE;
    }

    const cause = err instanceof ToolError ? err.cause : undefined;
    const errorMessage =
      cause !== undefined ? `${getErrorMessage(err)} (${getErrorMessage(cause)})` : getErrorMessage(err);
    this.log(registration, invocation, status, { errorCode: code, errorMessage });
    return errorResult(agentMessage);
  }

  private toAgentSafeMessage(err: unknown, toolName: string, invocation: Invocation): string {
    this.reportObserverError(err, { source: 'execute', toolName, invocationId: invocation.id });
    if (this.exposeErrorMessages === true) {
      return getErrorMessage(err);
    }
    if (typeof this.exposeErrorMessages === 'function') {
      try {
        return this.exposeErrorMessages(err, toolName);
      } catch {
        // Fall through to the generic message.
      }
    }
    return `Tool "${toolName}" failed. (reference: ${invocation.id})`;
  }

  private findActiveRegistration(name: string): ActiveRegistration | undefined {
    const direct = this.activeTools.get(name);
    if (direct) {
      return direct;
    }
    if (this.namespace) {
      return this.activeTools.get(`${this.namespace}${name}`);
    }
    return undefined;
  }

  private emitToolsChange(type: 'registered' | 'unregistered' | 'updated', toolName: string): void {
    if (this.toolsChangeListeners.size === 0) {
      return;
    }
    let tools: RegisteredToolInfo[];
    try {
      tools = this.listTools();
    } catch (err) {
      this.reportObserverError(err, { source: 'toolsChange', toolName });
      return;
    }
    for (const listener of Array.from(this.toolsChangeListeners)) {
      try {
        listener({ type, toolName, tools });
      } catch (err) {
        this.reportObserverError(err, { source: 'toolsChange', toolName });
      }
    }
  }

  private runMiddlewares(
    ctx: ToolMiddlewareContext,
    terminal: () => Promise<AgentToolResult>
  ): Promise<AgentToolResult> {
    const chain = [...this.middlewares];
    let index = -1;

    const dispatch = (i: number): Promise<AgentToolResult> => {
      if (i <= index) {
        return Promise.reject(new ToolError('Middleware next() called multiple times.'));
      }
      index = i;
      const fn = chain[i];
      if (!fn) {
        return terminal();
      }
      try {
        return Promise.resolve(fn(ctx, () => dispatch(i + 1)));
      } catch (err) {
        return Promise.reject(err);
      }
    };

    return dispatch(0);
  }

  private log(
    registration: ActiveRegistration,
    invocation: Invocation,
    status: AuditStatus,
    extra: { errorCode?: string; errorMessage?: string; late?: boolean } = {}
  ): void {
    if (!this.onAuditLog) {
      return;
    }
    const entry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      invocationId: invocation.id,
      tool: registration.fullName,
      targetSpec: invocation.spec,
      riskLevel: registration.def.riskLevel,
      status,
      durationMs: Math.round(performance.now() - invocation.start),
      confirmedByHuman: invocation.confirmedByHuman,
    };
    if (extra.errorCode !== undefined) entry.errorCode = extra.errorCode;
    if (extra.errorMessage !== undefined) entry.errorMessage = extra.errorMessage;
    if (invocation.input !== undefined) entry.input = invocation.input;
    if (extra.late) entry.late = true;

    try {
      this.onAuditLog(entry);
    } catch (err) {
      this.reportObserverError(err, { source: 'auditLog', toolName: registration.fullName });
    }
  }

  private reportObserverError(error: unknown, context: BridgeErrorContext): void {
    try {
      this.onError?.(error, context);
    } catch {
      // Never allow an observer error handler to break bridge execution or teardown.
    }
  }
}
