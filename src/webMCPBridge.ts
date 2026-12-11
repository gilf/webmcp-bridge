import type {
  AgentToolDefinition,
  AgentToolResult,
  HitlConfirmationHandler,
  JSONSchema,
  ModelContextAPI,
} from './types.js';

export interface BridgeOptions {
  namespace?: string;
  onConfirmRequired?: HitlConfirmationHandler;
  onAuditLog?: (entry: {
    timestamp: string;
    tool: string;
    targetSpec: 'document' | 'navigator' | 'fallback';
    riskLevel: string;
    status: 'success' | 'rejected' | 'aborted' | 'error';
    durationMs: number;
  }) => void;
}

interface ActiveRegistration {
  controller: AbortController;
  cleanup: () => void;
}

export class WebMcpBridge {
  private readonly namespace: string;
  private readonly onConfirmRequired?: HitlConfirmationHandler;
  private readonly onAuditLog?: BridgeOptions['onAuditLog'];
  private readonly activeTools = new Map<string, ActiveRegistration>();

  constructor(options: BridgeOptions = {}) {
    this.namespace = options.namespace ? `${options.namespace}_` : '';
    this.onConfirmRequired = options.onConfirmRequired;
    this.onAuditLog = options.onAuditLog;
  }

  public resolveContext(): {
    api: ModelContextAPI | null;
    spec: 'document' | 'navigator' | 'fallback';
  } {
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

    const nativeHandle = api
      ? api.registerTool(
          {
            name: fullName,
            description: def.description,
            inputSchema: {
              ...def.inputSchema,
              additionalProperties: false,
            },
            execute: async (
              rawArgs: Record<string, unknown>,
              client?: { signal?: AbortSignal }
            ): Promise<AgentToolResult> => {
              const start = performance.now();

              const { signal: executionSignal, cleanup: cleanupSignals } = client?.signal
                ? this.combineSignals([controller.signal, client.signal])
                : { signal: controller.signal, cleanup: () => {} };

              try {
                if (executionSignal.aborted) {
                  throw new DOMException('Tool execution aborted', 'AbortError');
                }

                if (def.isAvailable && !def.isAvailable()) {
                  throw new Error(`Tool "${fullName}" is unavailable in the current app state.`);
                }

                const validatedInput = this.validateAndSanitize<TInput>(rawArgs, def.inputSchema);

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

                const output = await def.execute(validatedInput, {
                  signal: executionSignal,
                  confirmedByHuman,
                });

                this.log(fullName, spec, def.riskLevel, 'success', start);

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
              } catch (err) {
                const isAbort = err instanceof DOMException && err.name === 'AbortError';
                this.log(fullName, spec, def.riskLevel, isAbort ? 'aborted' : 'error', start);

                const message = err instanceof Error ? err.message : 'Unknown execution error';
                return {
                  isError: true,
                  content: [{ type: 'text', text: message }],
                };
              } finally {
                cleanupSignals();
              }
            },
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
      if (nativeHandle && typeof nativeHandle.unregister === 'function') {
        nativeHandle.unregister();
      } else if (api && typeof api.unregisterTool === 'function') {
        api.unregisterTool(fullName);
      }
      if (this.activeTools.get(fullName)?.cleanup === cleanup) {
        this.activeTools.delete(fullName);
      }
    };

    this.activeTools.set(fullName, { controller, cleanup });

    if (externalSignal) {
      if (externalSignal.aborted) {
        cleanup();
        return () => {};
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    return cleanup;
  }

  public unregister(fullName: string): void {
    this.activeTools.get(fullName)?.cleanup();
  }

  public destroy(): void {
    for (const entry of this.activeTools.values()) {
      entry.cleanup();
    }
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

  private validateAndSanitize<T>(rawArgs: unknown, schema: JSONSchema): T {
    if (
      rawArgs !== undefined &&
      (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
    ) {
      throw new Error('Invalid arguments: expected an object');
    }

    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};

    for (const reqKey of schema.required ?? []) {
      if (args[reqKey] === undefined || args[reqKey] === null) {
        throw new Error(`Missing required parameter: "${reqKey}"`);
      }
    }

    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (args[key] !== undefined) {
        const val = args[key];
        const actualType =
          val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val;
        if (actualType !== propSchema.type) {
          throw new Error(
            `Invalid type for "${key}": expected ${propSchema.type}, got ${actualType}`
          );
        }
        if (propSchema.type === 'number' && !Number.isFinite(val)) {
          throw new Error(
            `Invalid number for "${key}": value must be a finite number`
          );
        }
        if (propSchema.enum && !propSchema.enum.includes(String(val))) {
          throw new Error(
            `Invalid value for "${key}": must be one of ${propSchema.enum.join(', ')}`
          );
        }
        sanitized[key] = val;
      }
    }

    return sanitized as T;
  }

  private log(
    tool: string,
    targetSpec: 'document' | 'navigator' | 'fallback',
    riskLevel: string,
    status: 'success' | 'rejected' | 'aborted' | 'error',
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