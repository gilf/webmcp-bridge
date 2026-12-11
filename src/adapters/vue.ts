import {
  getCurrentScope,
  inject,
  onScopeDispose,
  provide,
  toValue,
  watchEffect,
  type InjectionKey,
  type MaybeRefOrGetter,
} from 'vue';
import type { AgentToolDefinition } from '../types.js';
import { WebMcpBridge, type BridgeOptions } from '../webMCPBridge.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAgentToolDefinition = AgentToolDefinition<any>;

export const WEBMCP_BRIDGE_KEY: InjectionKey<WebMcpBridge> = Symbol('WEBMCP_BRIDGE');

export interface UseVueWebMcpToolOptions {
  bridge?: WebMcpBridge;
  enabled?: MaybeRefOrGetter<boolean>;
  signal?: AbortSignal;
}

export function provideWebMcpBridge(
  bridgeOrOptions?: WebMcpBridge | BridgeOptions
): WebMcpBridge {
  if (bridgeOrOptions instanceof WebMcpBridge) {
    provide(WEBMCP_BRIDGE_KEY, bridgeOrOptions);
    return bridgeOrOptions;
  }

  const bridge = new WebMcpBridge(bridgeOrOptions);
  provide(WEBMCP_BRIDGE_KEY, bridge);

  if (getCurrentScope()) {
    onScopeDispose(() => bridge.destroy());
  }

  return bridge;
}

export function useWebMcpBridge(override?: WebMcpBridge): WebMcpBridge {
  const bridge = override ?? inject(WEBMCP_BRIDGE_KEY, undefined);

  if (!bridge) {
    throw new Error(
      'WebMcpBridge not found. Call provideWebMcpBridge() in an ancestor component or pass options.bridge.'
    );
  }

  return bridge;
}

export function useWebMcpTool<TInput extends Record<string, unknown> = Record<string, unknown>>(
  def: MaybeRefOrGetter<AgentToolDefinition<TInput>>,
  options: UseVueWebMcpToolOptions = {}
): () => void {
  const bridge = useWebMcpBridge(options.bridge);

  const stop = watchEffect((onCleanup) => {
    const enabled = options.enabled !== undefined ? toValue(options.enabled) : true;
    if (!enabled) {
      return;
    }

    const currentDef = toValue(def);
    const unregister = bridge.register(currentDef, options.signal);
    onCleanup(unregister);
  });

  return stop;
}

export function useWebMcpTools(
  defs: MaybeRefOrGetter<ReadonlyArray<AnyAgentToolDefinition>>,
  options: UseVueWebMcpToolOptions = {}
): () => void {
  const bridge = useWebMcpBridge(options.bridge);

  const stop = watchEffect((onCleanup) => {
    const enabled = options.enabled !== undefined ? toValue(options.enabled) : true;
    if (!enabled) {
      return;
    }

    const currentDefs = toValue(defs);
    const cleanups = currentDefs.map((def) => bridge.register(def, options.signal));
    onCleanup(() => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    });
  });

  return stop;
}
