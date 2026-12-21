import {
  getCurrentScope,
  inject,
  type InjectionKey,
  type MaybeRefOrGetter,
  onScopeDispose,
  provide,
  toRaw,
  toValue,
  watch,
} from 'vue';
import type { AgentToolDefinition, AnyAgentToolDefinition } from '../types/index.js';
import { type BridgeOptions, WebMcpBridge } from '../core/bridge.js';
import { createLiveToolDefinition, deferUnregister, toToolMetadataKey } from './shared.js';

export type { AnyAgentToolDefinition };

export const WEBMCP_BRIDGE_KEY: InjectionKey<WebMcpBridge> = Symbol('WEBMCP_BRIDGE');

export interface UseVueWebMcpToolOptions {
  bridge?: WebMcpBridge;
  enabled?: MaybeRefOrGetter<boolean>;
  signal?: AbortSignal;
}

export function provideWebMcpBridge(bridgeOrOptions?: WebMcpBridge | BridgeOptions): WebMcpBridge {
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

function isEnabled(options: UseVueWebMcpToolOptions): boolean {
  return options.enabled !== undefined ? toValue(options.enabled) : true;
}

function toDerivedSchemaSource(def: AnyAgentToolDefinition): unknown {
  return def.inputSchema ? null : (def.validator ?? null);
}

/**
 * Registers a tool while the calling scope is alive. Only metadata is tracked
 * reactively; reads inside execute/isAvailable or bridge listeners never
 * trigger re-registration, and re-registration does not abort running calls.
 */
export function useWebMcpTool<TInput extends Record<string, unknown> = Record<string, unknown>>(
  def: MaybeRefOrGetter<AgentToolDefinition<TInput>>,
  options: UseVueWebMcpToolOptions = {}
): () => void {
  const bridge = useWebMcpBridge(options.bridge);
  const readDef = () => toRaw(toValue(def)) as AnyAgentToolDefinition;

  return watchRegistration(
    [
      () => (isEnabled(options) ? toToolMetadataKey(toValue(def) as AnyAgentToolDefinition) : null),
      () => toDerivedSchemaSource(readDef()),
    ],
    () => bridge.register(createLiveToolDefinition(readDef(), readDef), options.signal)
  );
}

export function useWebMcpTools(
  defs: MaybeRefOrGetter<ReadonlyArray<AnyAgentToolDefinition>>,
  options: UseVueWebMcpToolOptions = {}
): () => void {
  const bridge = useWebMcpBridge(options.bridge);
  const readDefs = () =>
    (toRaw(toValue(defs)) as ReadonlyArray<AnyAgentToolDefinition>).map((d) => toRaw(d));

  return watchRegistration(
    [
      () =>
        isEnabled(options) ? JSON.stringify(toValue(defs).map((d) => toToolMetadataKey(d))) : null,
      () => readDefs().map(toDerivedSchemaSource),
    ],
    () =>
      bridge.registerMany(
        readDefs().map((snapshot) =>
          createLiveToolDefinition(snapshot, () => readDefs().find((d) => d.name === snapshot.name))
        ),
        options.signal
      )
  );
}

/**
 * Re-registers when the first source (a metadata key, or null when disabled)
 * changes. Watcher re-runs defer the unregister so running calls survive;
 * stopping the watcher or disposing the scope unregisters synchronously.
 */
function watchRegistration(
  sources: [() => string | null, () => unknown],
  registerTools: () => () => void
): () => void {
  let unregisterCurrent: (() => void) | null = null;
  const unregisterNow = () => {
    unregisterCurrent?.();
    unregisterCurrent = null;
  };

  const stopWatching = watch(
    sources,
    ([metadataKey], _previous, onCleanup) => {
      if (metadataKey === null) {
        return;
      }
      const unregister = registerTools();
      unregisterCurrent = unregister;
      onCleanup(
        deferUnregister(() => {
          unregister();
          if (unregisterCurrent === unregister) {
            unregisterCurrent = null;
          }
        })
      );
    },
    { immediate: true }
  );

  const stop = () => {
    stopWatching();
    unregisterNow();
  };
  if (getCurrentScope()) {
    onScopeDispose(unregisterNow);
  }
  return stop;
}
