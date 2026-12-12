import type {
  AgentToolResult,
  AuditLogEntry,
  HitlConfirmationHandler,
  HitlConfirmationRequest,
  ModelContextAPI,
  NativeModelContextTool,
  NativeRegisterOptions,
} from './types.js';
import { WebMcpBridge, type BridgeOptions } from './webMCPBridge.js';

export interface MockModelContext extends ModelContextAPI {
  getTools(): NativeModelContextTool[];
  getTool(name: string): NativeModelContextTool | undefined;
  hasTool(name: string): boolean;
  invoke(
    name: string,
    args?: Record<string, unknown>,
    client?: { signal?: AbortSignal }
  ): Promise<AgentToolResult>;
  clear(): void;
  /**
   * Installs this mock on global `document.modelContext` or `navigator.modelContext`.
   * Returns a `restore()` function that reverts the global state.
   */
  install(target?: 'document' | 'navigator'): () => void;
}

interface StoredMockTool {
  id: symbol;
  tool: NativeModelContextTool;
  detachSignal: () => void;
}

export function createMockModelContext(): MockModelContext {
  const tools = new Map<string, StoredMockTool>();

  const removeById = (name: string, id: symbol) => {
    const existing = tools.get(name);
    if (existing && existing.id === id) {
      existing.detachSignal();
      tools.delete(name);
    }
  };

  const api: MockModelContext = {
    registerTool(tool: NativeModelContextTool, options?: NativeRegisterOptions) {
      const existing = tools.get(tool.name);
      if (existing) {
        existing.detachSignal();
        tools.delete(tool.name);
      }

      if (options?.signal?.aborted) {
        return { unregister: () => {} };
      }

      const id = Symbol(tool.name);
      const signal = options?.signal;
      const onAbort = () => removeById(tool.name, id);

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      tools.set(tool.name, {
        id,
        tool,
        detachSignal: () => signal?.removeEventListener('abort', onAbort),
      });

      return {
        unregister: () => removeById(tool.name, id),
      };
    },

    unregisterTool(name: string) {
      const existing = tools.get(name);
      if (existing) {
        existing.detachSignal();
        tools.delete(name);
      }
    },

    getTools() {
      return Array.from(tools.values(), (entry) => entry.tool);
    },

    getTool(name: string) {
      return tools.get(name)?.tool;
    },

    hasTool(name: string) {
      return tools.has(name);
    },

    async invoke(
      name: string,
      args: Record<string, unknown> = {},
      client?: { signal?: AbortSignal }
    ): Promise<AgentToolResult> {
      const entry = tools.get(name);
      if (!entry) {
        throw new Error(`MockModelContext: tool "${name}" is not registered.`);
      }
      return entry.tool.execute(args, client);
    },

    clear() {
      for (const entry of tools.values()) {
        entry.detachSignal();
      }
      tools.clear();
    },

    install(target: 'document' | 'navigator' = 'document'): () => void {
      const g = globalThis as Record<string, unknown>;
      const hadTarget = target in g && g[target] !== undefined;
      const targetObj = (hadTarget ? g[target] : {}) as Record<string, unknown>;

      if (!hadTarget) {
        Object.defineProperty(g, target, {
          value: targetObj,
          configurable: true,
          writable: true,
        });
      }

      const prevDescriptor = Object.getOwnPropertyDescriptor(targetObj, 'modelContext');
      Object.defineProperty(targetObj, 'modelContext', {
        value: api,
        configurable: true,
        writable: true,
      });

      let restored = false;
      return () => {
        if (restored) {
          return;
        }
        restored = true;
        if (!hadTarget) {
          delete g[target];
        } else if (prevDescriptor) {
          Object.defineProperty(targetObj, 'modelContext', prevDescriptor);
        } else {
          delete targetObj.modelContext;
        }
      };
    },
  };

  return api;
}

export interface TestBridgeOptions extends Omit<BridgeOptions, 'modelContext'> {
  /**
   * When set (and `onConfirmRequired` is omitted), automatically approves (`true`)
   * or declines (`false`) high-risk HITL confirmation requests while recording them.
   */
  autoConfirm?: boolean;
}

export interface TestBridgeHarness {
  bridge: WebMcpBridge;
  mockContext: MockModelContext;
  auditLogs: AuditLogEntry[];
  confirmations: HitlConfirmationRequest[];
  invoke(
    name: string,
    args?: Record<string, unknown>,
    client?: { signal?: AbortSignal }
  ): Promise<AgentToolResult>;
  cleanup(): void;
}

export function createTestBridge(options: TestBridgeOptions = {}): TestBridgeHarness {
  const { autoConfirm, onAuditLog, onConfirmRequired, ...rest } = options;
  const mockContext = createMockModelContext();
  const auditLogs: AuditLogEntry[] = [];
  const confirmations: HitlConfirmationRequest[] = [];
  const prefix = rest.namespace ? `${rest.namespace}_` : '';

  const wrappedConfirm: HitlConfirmationHandler | undefined = onConfirmRequired
    ? async (req) => {
        confirmations.push(req);
        return onConfirmRequired(req);
      }
    : autoConfirm !== undefined
      ? async (req) => {
          confirmations.push(req);
          return autoConfirm;
        }
      : undefined;

  const bridge = new WebMcpBridge({
    ...rest,
    modelContext: mockContext,
    onConfirmRequired: wrappedConfirm,
    onAuditLog: (entry) => {
      auditLogs.push(entry);
      onAuditLog?.(entry);
    },
  });

  return {
    bridge,
    mockContext,
    auditLogs,
    confirmations,
    invoke(name, args = {}, client) {
      const resolvedName =
        mockContext.hasTool(name) || !prefix ? name : `${prefix}${name}`;
      return mockContext.invoke(resolvedName, args, client);
    },
    cleanup() {
      bridge.destroy();
      mockContext.clear();
    },
  };
}
