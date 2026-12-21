import type {
  AgentToolResult,
  ModelContextAPI,
  ModelContextClient,
  NativeModelContextTool,
  NativeRegisterOptions,
} from '../types/index.js';

export interface MockModelContext extends ModelContextAPI {
  getTools(): NativeModelContextTool[];
  getTool(name: string): NativeModelContextTool | undefined;
  hasTool(name: string): boolean;
  invoke(
    name: string,
    args?: unknown,
    client?: ModelContextClient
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
      args?: unknown,
      client?: ModelContextClient
    ): Promise<AgentToolResult> {
      const entry = tools.get(name);
      if (!entry) {
        throw new Error(`MockModelContext: tool "${name}" is not registered.`);
      }
      return entry.tool.execute(args as Record<string, unknown>, client);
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
