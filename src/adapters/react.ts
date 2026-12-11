import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import type { AgentToolDefinition } from '../types.js';
import type { WebMcpBridge } from '../webMCPBridge.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAgentToolDefinition = AgentToolDefinition<any>;

export interface WebMcpProviderProps {
  bridge: WebMcpBridge;
  children?: ReactNode;
}

export interface UseWebMcpToolOptions {
  bridge?: WebMcpBridge;
  enabled?: boolean;
  signal?: AbortSignal;
}

export const WebMcpContext = createContext<WebMcpBridge | null>(null);

export function WebMcpProvider({ bridge, children }: WebMcpProviderProps) {
  return createElement(WebMcpContext.Provider, { value: bridge }, children);
}

export function useWebMcpBridge(override?: WebMcpBridge): WebMcpBridge {
  const contextBridge = useContext(WebMcpContext);
  const bridge = override ?? contextBridge;

  if (!bridge) {
    throw new Error(
      'WebMcpBridge not found. Wrap your component tree in <WebMcpProvider bridge={...}> or pass options.bridge.'
    );
  }

  return bridge;
}

export function useWebMcpTool<TInput extends Record<string, unknown> = Record<string, unknown>>(
  def: AgentToolDefinition<TInput>,
  options: UseWebMcpToolOptions = {}
): void {
  const bridge = useWebMcpBridge(options.bridge);
  const enabled = options.enabled ?? true;
  const { signal } = options;

  const latestRef = useRef(def);
  useEffect(() => {
    latestRef.current = def;
  });

  const schemaKey = JSON.stringify(def.inputSchema);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const current = latestRef.current;
    return bridge.register<TInput>(
      {
        name: current.name,
        description: current.description,
        inputSchema: current.inputSchema,
        riskLevel: current.riskLevel,
        isAvailable: () =>
          latestRef.current.isAvailable ? latestRef.current.isAvailable() : true,
        execute: (input, context) => latestRef.current.execute(input, context),
      },
      signal
    );
  }, [bridge, enabled, signal, def.name, def.description, def.riskLevel, schemaKey]);
}

export function useWebMcpTools(
  defs: ReadonlyArray<AnyAgentToolDefinition>,
  options: UseWebMcpToolOptions = {}
): void {
  const bridge = useWebMcpBridge(options.bridge);
  const enabled = options.enabled ?? true;
  const { signal } = options;

  const latestDefsRef = useRef(defs);
  useEffect(() => {
    latestDefsRef.current = defs;
  });

  const metadataKey = JSON.stringify(
    defs.map((d) => [d.name, d.description, d.riskLevel, d.inputSchema])
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const currentDefs = latestDefsRef.current;
    const cleanups = currentDefs.map((def, index) =>
      bridge.register(
        {
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
          riskLevel: def.riskLevel,
          isAvailable: () => {
            const latest = latestDefsRef.current[index];
            return latest?.isAvailable ? latest.isAvailable() : true;
          },
          execute: (input, context) => {
            const latest = latestDefsRef.current[index];
            if (!latest) {
              throw new Error(`Tool "${def.name}" is no longer registered.`);
            }
            return latest.execute(input, context);
          },
        },
        signal
      )
    );

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [bridge, enabled, signal, metadataKey]);
}
