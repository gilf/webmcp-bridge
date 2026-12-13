import { DestroyRef, InjectionToken, inject, type Provider } from '@angular/core';
import type { AgentToolDefinition, AnyAgentToolDefinition } from '../types/index.js';
import { WebMcpBridge, type BridgeOptions } from '../core/bridge.js';

export type { AnyAgentToolDefinition };

export const WEBMCP_BRIDGE = new InjectionToken<WebMcpBridge>('WEBMCP_BRIDGE');

export interface AngularWebMcpOptions {
  bridge?: WebMcpBridge;
  destroyRef?: DestroyRef;
  signal?: AbortSignal;
}

export function provideWebMcpBridge(
  bridgeOrOptions?: WebMcpBridge | BridgeOptions
): Provider {
  if (bridgeOrOptions instanceof WebMcpBridge) {
    return {
      provide: WEBMCP_BRIDGE,
      useValue: bridgeOrOptions,
    };
  }

  return {
    provide: WEBMCP_BRIDGE,
    useFactory: () => {
      const bridge = new WebMcpBridge(bridgeOrOptions);
      inject(DestroyRef).onDestroy(() => bridge.destroy());
      return bridge;
    },
  };
}

export function injectWebMcpBridge(): WebMcpBridge {
  return inject(WEBMCP_BRIDGE);
}

export function registerWebMcpTool<TInput extends Record<string, unknown> = Record<string, unknown>>(
  def: AgentToolDefinition<TInput>,
  options: AngularWebMcpOptions = {}
): () => void {
  const bridge = options.bridge ?? inject(WEBMCP_BRIDGE);
  const destroyRef = options.destroyRef ?? inject(DestroyRef);

  const unregister = bridge.register(def, options.signal);
  const removeOnDestroy = destroyRef.onDestroy(() => unregister());

  return () => {
    removeOnDestroy();
    unregister();
  };
}

export function registerWebMcpTools(
  defs: ReadonlyArray<AnyAgentToolDefinition>,
  options: AngularWebMcpOptions = {}
): () => void {
  const bridge = options.bridge ?? inject(WEBMCP_BRIDGE);
  const destroyRef = options.destroyRef ?? inject(DestroyRef);

  const unregisterAll = bridge.registerMany(defs, options.signal);
  const removeOnDestroy = destroyRef.onDestroy(unregisterAll);

  return () => {
    removeOnDestroy();
    unregisterAll();
  };
}
