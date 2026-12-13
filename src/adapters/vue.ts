import {
  getCurrentScope,
  inject,
  type InjectionKey,
  type MaybeRefOrGetter,
  onScopeDispose,
  provide,
  toValue,
  watchEffect,
} from 'vue';
import type {AgentToolDefinition, AnyAgentToolDefinition} from '../types/index.js';
import {type BridgeOptions, WebMcpBridge} from '../core/bridge.js';

export type { AnyAgentToolDefinition };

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

  return watchEffect((onCleanup) => {
    const enabled = options.enabled !== undefined ? toValue(options.enabled) : true;
    if (!enabled) {
      return;
    }

    const currentDef = toValue(def);
    const unregister = bridge.register(currentDef, options.signal);
    onCleanup(unregister);
  });
}

export function useWebMcpTools(
  defs: MaybeRefOrGetter<ReadonlyArray<AnyAgentToolDefinition>>,
  options: UseVueWebMcpToolOptions = {}
): () => void {
  const bridge = useWebMcpBridge(options.bridge);

  return watchEffect((onCleanup) => {
    const enabled = options.enabled !== undefined ? toValue(options.enabled) : true;
    if (!enabled) {
      return;
    }

    const currentDefs = toValue(defs);
    const unregisterAll = bridge.registerMany(currentDefs, options.signal);
    onCleanup(unregisterAll);
  });
}
