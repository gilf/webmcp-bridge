import {formatStandardSchemaIssues} from '../schema/defineTool.js';
import {validateAndSanitize} from '../schema/validator.js';
import type {
  AgentToolDefinition,
  AgentToolResult,
  AnyAgentToolDefinition,
  AuditLogEntry,
  BridgeErrorContext,
  ConcurrencyMode,
  ConfirmPolicy,
  HitlConfirmationHandler,
  ModelContextAPI,
  RateLimitConfig,
  RegisteredToolInfo,
  ScopedBridgeOptions,
  TargetSpec,
  ToolMiddleware,
  ToolMiddlewareContext,
  ToolRiskLevel,
  ToolsChangeListener,
} from '../types/index.js';
import {requiresConfirmation} from './hitl.js';
import {deriveAnnotations, formatToolOutput} from './result.js';
import {ScopedWebMcpBridge} from './scopedBridge.js';
import {combineSignals, createTimeoutSignal, getErrorMessage, isAbortError, waitForTurn,} from './signals.js';

export interface BridgeOptions {
  namespace?: string;
  onConfirmRequired?: HitlConfirmationHandler;
  /** Controls which tool invocations require HITL confirmation (default: `'mutate_high'`). */
  confirmPolicy?: ConfirmPolicy;
  onAuditLog?: (entry: AuditLogEntry) => void;
  onToolsChange?: ToolsChangeListener;
  /** Optional error callback invoked if an observer (`onAuditLog` or `onToolsChange`) throws. */
  onError?: (error: unknown, context: BridgeErrorContext) => void;
  concurrency?: ConcurrencyMode;
  /** Default execution timeout in milliseconds for all tools on this bridge. */
  timeoutMs?: number;
  /** Default sliding-window rate limit for all tools on this bridge. */
  rateLimit?: RateLimitConfig;
  middleware?: ToolMiddleware[];
  /** Optional explicit ModelContextAPI (e.g. a mock context for isolated tests). */
  modelContext?: ModelContextAPI;
}

interface ActiveRegistration {
  controller: AbortController;
  cleanup: () => void;
  getInfo: () => RegisteredToolInfo;
  inFlightCount: number;
  currentAbort: AbortController | null;
  serialTail: Promise<void>;
  callTimestamps: number[];
}

export class WebMcpBridge {
  private readonly namespace: string;
  private readonly onConfirmRequired?: HitlConfirmationHandler;
  private readonly confirmPolicy: ConfirmPolicy;
  private readonly onAuditLog?: (entry: AuditLogEntry) => void;
  private readonly onError?: (error: unknown, context: BridgeErrorContext) => void;
  private readonly defaultConcurrency: ConcurrencyMode;
  private readonly defaultTimeoutMs?: number;
  private readonly defaultRateLimit?: RateLimitConfig;
  private readonly customModelContext?: ModelContextAPI;
  private readonly middlewares: ToolMiddleware[];
  private readonly toolsChangeListeners = new Set<ToolsChangeListener>();
  private readonly activeTools = new Map<string, ActiveRegistration>();

  constructor(options: BridgeOptions = {}) {
    this.namespace = options.namespace ? `${options.namespace}_` : '';
    this.onConfirmRequired = options.onConfirmRequired;
    this.confirmPolicy = options.confirmPolicy ?? 'mutate_high';
    this.onAuditLog = options.onAuditLog;
    this.onError = options.onError;
    this.defaultConcurrency = options.concurrency ?? 'parallel';
    this.defaultTimeoutMs = options.timeoutMs;
    this.defaultRateLimit = options.rateLimit;
    this.customModelContext = options.modelContext;
    this.middlewares = options.middleware ? [...options.middleware] : [];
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
    this.middlewares.push(middleware);
    return () => {
      const idx = this.middlewares.indexOf(middleware);
      if (idx !== -1) {
        this.middlewares.splice(idx, 1);
      }
    };
  }

  public onToolsChange(listener: ToolsChangeListener): () => void {
    this.toolsChangeListeners.add(listener);
    return () => {
      this.toolsChangeListeners.delete(listener);
    };
  }

  public listTools(): RegisteredToolInfo[] {
    return Array.from(this.activeTools.values(), (entry) => entry.getInfo());
  }

  public getTool(name: string): RegisteredToolInfo | undefined {
    const entry = this.findActiveRegistration(name);
    return entry?.getInfo();
  }

  public has(name: string): boolean {
    return this.findActiveRegistration(name) !== undefined;
  }

  public register<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>,
    externalSignal?: AbortSignal
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }

    const fullName = `${this.namespace}${def.name}`;
    this.unregister(fullName);

    const controller = new AbortController();
    const { api, spec } = this.resolveContext();
    const annotations = deriveAnnotations(def.riskLevel, def.annotations);
    const concurrency = def.concurrency ?? this.defaultConcurrency;
    const timeoutMs = def.timeoutMs ?? this.defaultTimeoutMs;
    const rateLimit = def.rateLimit ?? this.defaultRateLimit;
    const nativeInputSchema = {
      ...def.inputSchema,
      additionalProperties: def.inputSchema.additionalProperties ?? false,
    };

    const registration: ActiveRegistration = {
      controller,
      cleanup: () => {},
      getInfo: () => ({
        name: fullName,
        rawName: def.name,
        description: def.description,
        riskLevel: def.riskLevel,
        inputSchema: nativeInputSchema,
        annotations: { ...annotations },
        concurrency,
        timeoutMs,
        rateLimit: rateLimit ? { ...rateLimit } : undefined,
        available: def.isAvailable ? def.isAvailable() : true,
      }),
      inFlightCount: 0,
      currentAbort: null,
      serialTail: Promise.resolve(),
      callTimestamps: [],
    };

    const executePipeline = async (
      rawArgs: Record<string, unknown>,
      client?: { signal?: AbortSignal }
    ): Promise<AgentToolResult> => {
      const start = performance.now();

      if (rateLimit && rateLimit.maxCalls > 0 && rateLimit.windowMs > 0) {
        const now = Date.now();
        const cutoff = now - rateLimit.windowMs;
        while (
          registration.callTimestamps.length > 0 &&
          (registration.callTimestamps[0] ?? 0) <= cutoff
        ) {
          registration.callTimestamps.shift();
        }
        if (registration.callTimestamps.length >= rateLimit.maxCalls) {
          const message = `Tool "${fullName}" rate limit exceeded (${rateLimit.maxCalls} calls per ${rateLimit.windowMs}ms).`;
          this.log(fullName, spec, def.riskLevel, 'rate_limited', start);
          return {
            isError: true,
            content: [{ type: 'text', text: message }],
          };
        }
        registration.callTimestamps.push(now);
      }

      if (concurrency === 'drop' && registration.inFlightCount > 0) {
        const message = `Tool "${fullName}" is already running and concurrent calls are dropped.`;
        this.log(fullName, spec, def.riskLevel, 'error', start);
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
        };
      }

      let invocationAbort: AbortController | null = null;
      if (concurrency === 'abort-previous') {
        if (registration.currentAbort && !registration.currentAbort.signal.aborted) {
          registration.currentAbort.abort(
            new DOMException(`Tool "${fullName}" superseded by newer invocation`, 'AbortError')
          );
        }
        invocationAbort = new AbortController();
        registration.currentAbort = invocationAbort;
      }

      const timeoutHandle =
        timeoutMs !== undefined && timeoutMs > 0
          ? createTimeoutSignal(timeoutMs, fullName)
          : null;

      const signalsToCombine: AbortSignal[] = [controller.signal];
      if (invocationAbort) {
        signalsToCombine.push(invocationAbort.signal);
      }
      if (timeoutHandle) {
        signalsToCombine.push(timeoutHandle.signal);
      }
      if (client?.signal) {
        signalsToCombine.push(client.signal);
      }

      const { signal: executionSignal, cleanup: cleanupSignals } =
        signalsToCombine.length > 1
          ? combineSignals(signalsToCombine)
          : { signal: controller.signal, cleanup: () => {} };

      const runCore = async (): Promise<AgentToolResult> => {
        registration.inFlightCount += 1;
        try {
          if (executionSignal.aborted) {
            throw executionSignal.reason instanceof Error
              ? executionSignal.reason
              : new DOMException('Tool execution aborted', 'AbortError');
          }

          if (def.isAvailable && !def.isAvailable()) {
            throw new Error(`Tool "${fullName}" is unavailable in the current app state.`);
          }

          let validatedInput = validateAndSanitize<TInput>(rawArgs, nativeInputSchema);

          if (def.validator) {
            const validationResult = await def.validator['~standard'].validate(validatedInput);
            if (executionSignal.aborted) {
              throw executionSignal.reason instanceof Error
                ? executionSignal.reason
                : new DOMException('Tool execution aborted', 'AbortError');
            }
            if (validationResult.issues) {
              throw new Error(
                `Validation failed for "${fullName}": ${formatStandardSchemaIssues(validationResult.issues)}`
              );
            }
            validatedInput = validationResult.value;
          }

          let confirmedByHuman = false;
          if (requiresConfirmation(this.confirmPolicy, def, validatedInput)) {
            if (!this.onConfirmRequired) {
              throw new Error(
                `Tool "${fullName}" blocked: confirmation required, but no HITL handler configured.`
              );
            }

            confirmedByHuman = await this.onConfirmRequired({
              toolName: fullName,
              description: def.description,
              input: validatedInput,
              signal: executionSignal,
            });

            if (executionSignal.aborted) {
              throw executionSignal.reason instanceof Error
                ? executionSignal.reason
                : new DOMException('Confirmation aborted', 'AbortError');
            }

            if (!confirmedByHuman) {
              this.log(fullName, spec, def.riskLevel, 'rejected', start);
              return {
                isError: true,
                content: [{ type: 'text', text: 'Action declined by the user.' }],
              };
            }
          }

          const middlewareCtx: ToolMiddlewareContext = {
            toolName: fullName,
            rawName: def.name,
            definition: def,
            input: validatedInput,
            signal: executionSignal,
            confirmedByHuman,
            spec,
          };

          const result = await this.runMiddlewares(middlewareCtx, async () => {
            const output = await def.execute(middlewareCtx.input as TInput, {
              signal: middlewareCtx.signal,
              confirmedByHuman: middlewareCtx.confirmedByHuman,
            });
            return formatToolOutput(output);
          });

          if (executionSignal.aborted) {
            throw executionSignal.reason instanceof Error
              ? executionSignal.reason
              : new DOMException('Tool execution aborted', 'AbortError');
          }

          this.log(fullName, spec, def.riskLevel, result.isError ? 'error' : 'success', start);
          return result;
        } finally {
          registration.inFlightCount -= 1;
        }
      };

      try {
        if (concurrency === 'serial') {
          const prev = registration.serialTail;
          let releaseTurn!: () => void;
          registration.serialTail = new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });

          try {
            await waitForTurn(prev, executionSignal);
          } catch (err) {
            void prev.finally(() => releaseTurn());
            throw err;
          }

          try {
            return await runCore();
          } finally {
            releaseTurn();
          }
        }

        return await runCore();
      } catch (err) {
        const aborted = isAbortError(err, executionSignal);
        this.log(fullName, spec, def.riskLevel, aborted ? 'aborted' : 'error', start);

        const message = getErrorMessage(err, executionSignal);
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
        };
      } finally {
        if (invocationAbort && registration.currentAbort === invocationAbort) {
          registration.currentAbort = null;
        }
        timeoutHandle?.cleanup();
        cleanupSignals();
      }
    };

    const nativeHandle = api
      ? api.registerTool(
          {
            name: fullName,
            description: def.description,
            inputSchema: nativeInputSchema,
            annotations,
            execute: executePipeline,
          },
          { signal: controller.signal }
        )
      : undefined;

    let cleanedUp = false;
    const onExternalAbort = () => cleanup();

    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      externalSignal?.removeEventListener('abort', onExternalAbort);

      if (!controller.signal.aborted) {
        controller.abort(new DOMException(`Tool "${fullName}" unregistered`, 'AbortError'));
      }
      if (registration.currentAbort && !registration.currentAbort.signal.aborted) {
        registration.currentAbort.abort(
          new DOMException(`Tool "${fullName}" unregistered`, 'AbortError')
        );
      }
      if (nativeHandle && typeof nativeHandle.unregister === 'function') {
        nativeHandle.unregister();
      } else if (api && typeof api.unregisterTool === 'function') {
        api.unregisterTool(fullName);
      }

      const wasActive = this.activeTools.get(fullName) === registration;
      if (wasActive) {
        this.activeTools.delete(fullName);
        this.emitToolsChange('unregistered', fullName);
      }
    };

    registration.cleanup = cleanup;
    this.activeTools.set(fullName, registration);

    if (externalSignal) {
      if (externalSignal.aborted) {
        cleanup();
        return () => {};
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    this.emitToolsChange('registered', fullName);
    return cleanup;
  }

  public registerMany(
    defs: ReadonlyArray<AnyAgentToolDefinition>,
    externalSignal?: AbortSignal
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }

    const cleanups = defs.map((def) => this.register(def, externalSignal));
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }

  public unregister(name: string): void {
    this.findActiveRegistration(name)?.cleanup();
  }

  public destroy(): void {
    for (const entry of Array.from(this.activeTools.values())) {
      entry.cleanup();
    }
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

  private emitToolsChange(type: 'registered' | 'unregistered', toolName: string): void {
    if (this.toolsChangeListeners.size === 0) {
      return;
    }
    const tools = this.listTools();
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
        return Promise.reject(new Error('Middleware next() called multiple times.'));
      }
      index = i;
      const fn = chain[i];
      if (!fn) {
        return terminal();
      }
      return fn(ctx, () => dispatch(i + 1));
    };

    return dispatch(0);
  }

  private log(
    tool: string,
    targetSpec: TargetSpec,
    riskLevel: ToolRiskLevel,
    status: AuditLogEntry['status'],
    startMs: number
  ): void {
    if (!this.onAuditLog) {
      return;
    }
    try {
      this.onAuditLog({
        timestamp: new Date().toISOString(),
        tool,
        targetSpec,
        riskLevel,
        status,
        durationMs: Math.round(performance.now() - startMs),
      });
    } catch (err) {
      this.reportObserverError(err, { source: 'auditLog', toolName: tool });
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
