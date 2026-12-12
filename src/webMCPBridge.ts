import { validateAndSanitize } from './schemaValidator.js';
import type {
  AgentToolDefinition,
  AgentToolResult,
  AnyAgentToolDefinition,
  AuditLogEntry,
  ConcurrencyMode,
  HitlConfirmationHandler,
  ModelContextAPI,
  RegisteredToolInfo,
  TargetSpec,
  ToolAnnotations,
  ToolMiddleware,
  ToolMiddlewareContext,
  ToolRiskLevel,
  ToolsChangeListener,
} from './types.js';

export interface BridgeOptions {
  namespace?: string;
  onConfirmRequired?: HitlConfirmationHandler;
  onAuditLog?: (entry: AuditLogEntry) => void;
  onToolsChange?: ToolsChangeListener;
  concurrency?: ConcurrencyMode;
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
}

function deriveAnnotations(
  riskLevel: ToolRiskLevel,
  overrides?: ToolAnnotations
): ToolAnnotations {
  let defaults: ToolAnnotations;
  switch (riskLevel) {
    case 'read':
      defaults = {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      };
      break;
    case 'mutate_low':
      defaults = {
        readOnlyHint: false,
        destructiveHint: false,
      };
      break;
    case 'mutate_high':
      defaults = {
        readOnlyHint: false,
        destructiveHint: true,
        consequentialHint: true,
      };
      break;
  }

  return overrides ? { ...defaults, ...overrides } : defaults;
}

function isAgentToolResult(value: unknown): value is AgentToolResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.content)) {
    return false;
  }

  for (const key of Object.keys(obj)) {
    if (key !== 'content' && key !== 'isError' && key !== 'structuredContent') {
      return false;
    }
  }

  return obj.content.every((block) => {
    if (typeof block !== 'object' || block === null) {
      return false;
    }
    const candidate = block as Record<string, unknown>;
    if (candidate.type === 'text') {
      return typeof candidate.text === 'string';
    }
    if (candidate.type === 'image') {
      return typeof candidate.data === 'string' && typeof candidate.mimeType === 'string';
    }
    if (candidate.type === 'resource') {
      return (
        typeof candidate.resource === 'object' &&
        candidate.resource !== null &&
        typeof (candidate.resource as Record<string, unknown>).uri === 'string'
      );
    }
    return false;
  });
}

function formatToolOutput(output: unknown): AgentToolResult {
  if (isAgentToolResult(output)) {
    return output;
  }

  const text =
    typeof output === 'string'
      ? output
      : output === undefined
        ? ''
        : (JSON.stringify(output) ?? '');
  const structuredContent =
    typeof output === 'object' && output !== null && !Array.isArray(output)
      ? (output as Record<string, unknown>)
      : undefined;

  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function waitForTurn(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Tool execution aborted', 'AbortError'));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Tool execution aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    prev.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
    );
  });
}

export class WebMcpBridge {
  private readonly namespace: string;
  private readonly onConfirmRequired?: HitlConfirmationHandler;
  private readonly onAuditLog?: (entry: AuditLogEntry) => void;
  private readonly defaultConcurrency: ConcurrencyMode;
  private readonly customModelContext?: ModelContextAPI;
  private readonly middlewares: ToolMiddleware[];
  private readonly toolsChangeListeners = new Set<ToolsChangeListener>();
  private readonly activeTools = new Map<string, ActiveRegistration>();

  constructor(options: BridgeOptions = {}) {
    this.namespace = options.namespace ? `${options.namespace}_` : '';
    this.onConfirmRequired = options.onConfirmRequired;
    this.onAuditLog = options.onAuditLog;
    this.defaultConcurrency = options.concurrency ?? 'parallel';
    this.customModelContext = options.modelContext;
    this.middlewares = options.middleware ? [...options.middleware] : [];
    if (options.onToolsChange) {
      this.toolsChangeListeners.add(options.onToolsChange);
    }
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
    const fullName = `${this.namespace}${def.name}`;

    this.unregister(fullName);

    const controller = new AbortController();

    if (externalSignal?.aborted) {
      controller.abort(externalSignal.reason);
      return () => {};
    }

    const { api, spec } = this.resolveContext();
    const annotations = deriveAnnotations(def.riskLevel, def.annotations);
    const concurrency = def.concurrency ?? this.defaultConcurrency;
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
        available: def.isAvailable ? def.isAvailable() : true,
      }),
      inFlightCount: 0,
      currentAbort: null,
      serialTail: Promise.resolve(),
    };

    const executePipeline = async (
      rawArgs: Record<string, unknown>,
      client?: { signal?: AbortSignal }
    ): Promise<AgentToolResult> => {
      const start = performance.now();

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
          registration.currentAbort.abort('superseded');
        }
        invocationAbort = new AbortController();
        registration.currentAbort = invocationAbort;
      }

      const signalsToCombine: AbortSignal[] = [controller.signal];
      if (invocationAbort) {
        signalsToCombine.push(invocationAbort.signal);
      }
      if (client?.signal) {
        signalsToCombine.push(client.signal);
      }

      const { signal: executionSignal, cleanup: cleanupSignals } =
        signalsToCombine.length > 1
          ? this.combineSignals(signalsToCombine)
          : { signal: controller.signal, cleanup: () => {} };

      const runCore = async (): Promise<AgentToolResult> => {
        registration.inFlightCount += 1;
        try {
          if (executionSignal.aborted) {
            throw new DOMException('Tool execution aborted', 'AbortError');
          }

          if (def.isAvailable && !def.isAvailable()) {
            throw new Error(`Tool "${fullName}" is unavailable in the current app state.`);
          }

          const validatedInput = validateAndSanitize<TInput>(rawArgs, nativeInputSchema);

          let confirmedByHuman = false;
          if (def.riskLevel === 'mutate_high') {
            if (!this.onConfirmRequired) {
              throw new Error(`High-risk tool "${fullName}" blocked: no HITL handler configured.`);
            }

            confirmedByHuman = await this.onConfirmRequired({
              toolName: fullName,
              description: def.description,
              input: validatedInput,
              signal: executionSignal,
            });

            if (executionSignal.aborted) {
              throw new DOMException('Confirmation aborted', 'AbortError');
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
            throw new DOMException('Tool execution aborted', 'AbortError');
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
          const turnDone = new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          registration.serialTail = turnDone;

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
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        this.log(fullName, spec, def.riskLevel, isAbort ? 'aborted' : 'error', start);

        const message = err instanceof Error ? err.message : 'Unknown execution error';
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
        };
      } finally {
        if (invocationAbort && registration.currentAbort === invocationAbort) {
          registration.currentAbort = null;
        }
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
        controller.abort('unregistered');
      }
      if (registration.currentAbort && !registration.currentAbort.signal.aborted) {
        registration.currentAbort.abort('unregistered');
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
    for (const listener of this.toolsChangeListeners) {
      listener({ type, toolName, tools });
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

  private combineSignals(signals: AbortSignal[]): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any(signals), cleanup: () => {} };
    }

    const combined = new AbortController();
    for (const sig of signals) {
      if (sig.aborted) {
        combined.abort(sig.reason);
        return { signal: combined.signal, cleanup: () => {} };
      }
    }

    const listeners: Array<{ sig: AbortSignal; handler: () => void }> = [];
    const cleanup = () => {
      for (const { sig, handler } of listeners) {
        sig.removeEventListener('abort', handler);
      }
      listeners.length = 0;
    };

    for (const sig of signals) {
      const handler = () => {
        cleanup();
        combined.abort(sig.reason);
      };
      listeners.push({ sig, handler });
      sig.addEventListener('abort', handler, { once: true });
    }

    return { signal: combined.signal, cleanup };
  }

  private log(
    tool: string,
    targetSpec: TargetSpec,
    riskLevel: ToolRiskLevel,
    status: AuditLogEntry['status'],
    startMs: number
  ): void {
    this.onAuditLog?.({
      timestamp: new Date().toISOString(),
      tool,
      targetSpec,
      riskLevel,
      status,
      durationMs: Math.round(performance.now() - startMs),
    });
  }
}
