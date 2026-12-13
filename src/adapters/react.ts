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

  const metadataKey = JSON.stringify([
    def.name,
    def.description,
    def.riskLevel,
    def.inputSchema,
    def.annotations ?? null,
    def.concurrency ?? null,
    def.timeoutMs ?? null,
    def.rateLimit ?? null,
  ]);
  const validator = def.validator;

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
        annotations: current.annotations,
        concurrency: current.concurrency,
        timeoutMs: current.timeoutMs,
        rateLimit: current.rateLimit,
        validator: current.validator,
        isAvailable: () =>
          latestRef.current.isAvailable ? latestRef.current.isAvailable() : true,
        execute: (input, context) => latestRef.current.execute(input, context),
      },
      signal
    );
  }, [bridge, enabled, signal, metadataKey, validator]);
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
    defs.map((d) => [
      d.name,
      d.description,
      d.riskLevel,
      d.inputSchema,
      d.annotations ?? null,
      d.concurrency ?? null,
      d.timeoutMs ?? null,
      d.rateLimit ?? null,
    ])
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const currentDefs = latestDefsRef.current;
    const wrappedDefs: AnyAgentToolDefinition[] = currentDefs.map((def, index) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
      riskLevel: def.riskLevel,
      annotations: def.annotations,
      concurrency: def.concurrency,
      timeoutMs: def.timeoutMs,
      rateLimit: def.rateLimit,
      validator: def.validator,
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
    }));

    return bridge.registerMany(wrappedDefs, signal);
  }, [bridge, enabled, signal, metadataKey]);
}
