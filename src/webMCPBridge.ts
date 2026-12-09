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
    if (typeof document !== 'undefined' && document.modelContext) {
      return { api: document.modelContext, spec: 'document' };
    }
    if (typeof navigator !== 'undefined' && navigator.modelContext) {
      return { api: navigator.modelContext, spec: 'navigator' };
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

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
        return () => {};
      }
      externalSignal.addEventListener(
        'abort',
        () => this.unregister(fullName),
        { once: true }
      );
    }

    const { api, spec } = this.resolveContext();

    if (!api) {
      const cleanup = () => {
        controller.abort('unregistered');
        this.activeTools.delete(fullName);
      };
      this.activeTools.set(fullName, { controller, cleanup });
      return cleanup;
    }

    const nativeHandle = api.registerTool(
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

          const executionSignal = client?.signal
            ? AbortSignal.any([controller.signal, client.signal])
            : controller.signal;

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

            return {
              content: [
                {
                  type: 'text',
                  text: typeof output === 'string' ? output : JSON.stringify(output),
                },
              ],
              structuredContent:
                typeof output === 'object' && output !== null
                  ? (output as Record<string, unknown>)
                  : undefined,
            };
          } catch (err) {
            const isAbort = err instanceof DOMException && err.name === 'AbortError';
            this.log(fullName, spec, def.riskLevel, isAbort ? 'aborted' : 'error', start);

            const message = err instanceof Error ? err.message : 'Unknown execution error';
            return {
              isError: true,
              content: [{ type: 'text', text: message }],
            };
          }
        },
      },
      { signal: controller.signal }
    );

    const cleanup = () => {
      if (!controller.signal.aborted) {
        controller.abort('unregistered');
      }
      if (nativeHandle && typeof nativeHandle.unregister === 'function') {
        nativeHandle.unregister();
      } else if (typeof api.unregisterTool === 'function') {
        api.unregisterTool(fullName);
      }
      this.activeTools.delete(fullName);
    };

    this.activeTools.set(fullName, { controller, cleanup });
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

  private validateAndSanitize<T>(args: Record<string, unknown>, schema: JSONSchema): T {
    const sanitized: Record<string, unknown> = {};

    for (const reqKey of schema.required ?? []) {
      if (args[reqKey] === undefined || args[reqKey] === null) {
        throw new Error(`Missing required parameter: "${reqKey}"`);
      }
    }

    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (args[key] !== undefined) {
        const val = args[key];
        const actualType = Array.isArray(val) ? 'array' : typeof val;
        if (actualType !== propSchema.type) {
          throw new Error(
            `Invalid type for "${key}": expected ${propSchema.type}, got ${actualType}`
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