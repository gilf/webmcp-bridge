import { describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, ref } from 'vue';
import { createLiveToolDefinition, toToolMetadataKey } from '../../src/adapters/shared.js';
import { useWebMcpTool as useVueWebMcpTool } from '../../src/adapters/vue.js';
import type { AnyAgentToolDefinition } from '../../src/index.js';
import { createTestBridge } from '../../src/testing/index.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function baseTool(overrides: Partial<AnyAgentToolDefinition> = {}): AnyAgentToolDefinition {
  return {
    name: 'live',
    description: 'live',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => 'v1',
    ...overrides,
  };
}

describe('Live tool definitions (React/Vue)', () => {
  it('metadata key ignores callbacks but tracks schema and description', () => {
    const a = baseTool();
    expect(toToolMetadataKey(a)).toBe(toToolMetadataKey({ ...a, execute: async () => 'other' }));
    expect(toToolMetadataKey(a)).not.toBe(toToolMetadataKey({ ...a, description: 'changed' }));
  });

  it('always executes the latest callbacks without re-registering', async () => {
    let latest = baseTool();
    const { bridge, invoke, cleanup } = createTestBridge();
    bridge.register(createLiveToolDefinition(latest, () => latest));
    latest = baseTool({ execute: async () => 'v2', isAvailable: () => false });
    expect((await invoke('live')).isError).toBe(true);
    latest = baseTool({ execute: async () => 'v2' });
    expect((await invoke('live')).content[0]).toEqual({ type: 'text', text: 'v2' });
    cleanup();
  });

  it('Vue: reactive reads inside isAvailable do not cause re-registration', async () => {
    const { bridge, cleanup } = createTestBridge({ onToolsChange: () => {} });
    const state = reactive({ loggedIn: true });
    const registerSpy = vi.spyOn(bridge, 'register');
    const scope = effectScope();
    scope.run(() => {
      useVueWebMcpTool(baseTool({ isAvailable: () => state.loggedIn }), { bridge });
    });
    expect(registerSpy).toHaveBeenCalledTimes(1);

    state.loggedIn = false;
    await nextTick();
    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(bridge.getTool('live')?.available).toBe(false);

    scope.stop();
    await Promise.resolve();
    expect(bridge.has('live')).toBe(false);
    cleanup();
  });

  it('Vue: a metadata change re-registers without aborting a running call', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    const description = ref('first');
    const scope = effectScope();
    scope.run(() => {
      useVueWebMcpTool(
        () =>
          baseTool({
            description: description.value,
            execute: async (_input, { signal }) => {
              await sleep(20);
              signal.throwIfAborted();
              return 'finished';
            },
          }),
        { bridge }
      );
    });

    const running = invoke('live');
    await sleep(5);
    description.value = 'second';
    await nextTick();
    expect(bridge.getTool('live')?.description).toBe('second');
    expect((await running).content[0]).toEqual({ type: 'text', text: 'finished' });
    scope.stop();
    cleanup();
  });
});
