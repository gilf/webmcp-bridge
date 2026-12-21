import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import type { AgentToolDefinition, AnyAgentToolDefinition } from '../types/index.js';
import type { WebMcpBridge } from '../core/bridge.js';
import { createLiveToolDefinition, deferUnregister, toToolMetadataKey } from './shared.js';

export type { AnyAgentToolDefinition };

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

/**
 * Registers a tool for the component's lifetime. Changing callbacks (execute,
 * isAvailable, validator logic) never re-registers; metadata changes re-register
 * without aborting calls that are already running.
 */
export function useWebMcpTool<TInput extends Record<string, unknown> = Record<string, unknown>>(
  def: AgentToolDefinition<TInput>,
  options: UseWebMcpToolOptions = {}
): void {
  const bridge = useWebMcpBridge(options.bridge);
  const enabled = options.enabled ?? true;
  const { signal } = options;

  const latestRef = useRef<AnyAgentToolDefinition>(def as AnyAgentToolDefinition);
  useEffect(() => {
    latestRef.current = def as AnyAgentToolDefinition;
  });

  const metadataKey = toToolMetadataKey(def as AnyAgentToolDefinition);
  const derivedSchemaSource = def.inputSchema ? null : (def.validator ?? null);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const snapshot = latestRef.current;
    return deferUnregister(
      bridge.register(createLiveToolDefinition(snapshot, () => latestRef.current), signal)
    );
  }, [bridge, enabled, signal, metadataKey, derivedSchemaSource]);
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

  const metadataKey = JSON.stringify(defs.map(toToolMetadataKey));
  const derivedSchemaSources = defs.map((d) => (d.inputSchema ? null : (d.validator ?? null)));
  const derivedSchemaKey = useStableArray(derivedSchemaSources);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const liveDefs = latestDefsRef.current.map((snapshot) =>
      createLiveToolDefinition(snapshot, () =>
        latestDefsRef.current.find((candidate) => candidate.name === snapshot.name)
      )
    );
    return deferUnregister(bridge.registerMany(liveDefs, signal));
  }, [bridge, enabled, signal, metadataKey, derivedSchemaKey]);
}

function useStableArray<T>(values: readonly T[]): readonly T[] {
  const ref = useRef(values);
  const changed =
    ref.current.length !== values.length || ref.current.some((value, idx) => value !== values[idx]);
  if (changed) {
    ref.current = values;
  }
  return ref.current;
}
