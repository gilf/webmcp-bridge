import { createEnvironmentInjector, runInInjectionContext } from '@angular/core';
import { describe, expect, it } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { WebMcpBridge } from '../src/index.js';
import {
  injectWebMcpBridge,
  provideWebMcpBridge,
  registerWebMcpTool,
  registerWebMcpTools,
} from '../src/adapters/angular.js';
import { WebMcpController } from '../src/adapters/lit.js';
import {
  WebMcpContext,
  WebMcpProvider,
  useWebMcpBridge as useReactWebMcpBridge,
  useWebMcpTool as useReactWebMcpTool,
  useWebMcpTools as useReactWebMcpTools,
} from '../src/adapters/react.js';
import {
  useWebMcpTool as useVueWebMcpTool,
  useWebMcpTools as useVueWebMcpTools,
} from '../src/adapters/vue.js';
import { createMockModelContext, createTestBridge } from '../src/testing.js';

describe('Testing harness', () => {
  it('installs and restores global document.modelContext cleanly and supports reset()', async () => {
    const mock = createMockModelContext();
    const restore = mock.install('document');
    try {
      const bridge = new WebMcpBridge({ namespace: 'doc' });
      expect(bridge.resolveContext().spec).toBe('document');
      bridge.register({
        name: 'echo',
        description: 'echo',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => 'ok',
      });
      const res = await mock.invoke('doc_echo', undefined);
      expect(res.content[0]).toEqual({ type: 'text', text: 'ok' });

      const bad = await mock.invoke('doc_echo', null);
      expect(bad.isError).toBe(true);
      bridge.destroy();
    } finally {
      restore();
    }
    expect(typeof globalThis.document).toBe('undefined');

    const harness = createTestBridge({ autoConfirm: true });
    harness.bridge.register({
      name: 'danger',
      description: 'danger',
      riskLevel: 'mutate_high',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'done',
    });
    await harness.invoke('danger');
    expect(harness.auditLogs).toHaveLength(1);
    expect(harness.confirmations).toHaveLength(1);
    harness.reset();
    expect(harness.auditLogs).toHaveLength(0);
    expect(harness.confirmations).toHaveLength(0);
    harness.cleanup();
  });
});

describe('Framework adapters', () => {
  it('Lit WebMcpController registers on connect, cleans up on disconnect, and re-registers on reconnect', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ namespace: 'lit' });
    const mockHost = {
      addController: () => {},
      removeController: () => {},
      requestUpdate: () => {},
      updateComplete: Promise.resolve(true),
    };

    const ctrl = new WebMcpController(mockHost, bridge, [
      {
        name: 'ping',
        description: 'ping',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => 'pong',
      },
    ]);

    expect(bridge.has('ping')).toBe(false);
    ctrl.hostConnected();
    expect(bridge.has('ping')).toBe(true);
    expect((await invoke('ping')).content[0]).toEqual({ type: 'text', text: 'pong' });

    ctrl.hostDisconnected();
    expect(bridge.has('ping')).toBe(false);

    ctrl.hostConnected();
    expect(bridge.has('ping')).toBe(true);
    ctrl.clear();
    expect(bridge.has('ping')).toBe(false);
    cleanup();
  });

  it('Vue composables react to enabled ref and clean up on scope dispose', async () => {
    const { bridge, cleanup } = createTestBridge({ namespace: 'vue' });
    const enabled = ref(true);
    const scope = effectScope();

    scope.run(() => {
      useVueWebMcpTool(
        {
          name: 'greet',
          description: 'greet',
          riskLevel: 'read',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => 'hi',
        },
        { bridge, enabled }
      );
      useVueWebMcpTools(
        [
          {
            name: 'batch',
            description: 'batch',
            riskLevel: 'read',
            inputSchema: { type: 'object', properties: {} },
            execute: async () => 'ok',
          },
        ],
        { bridge }
      );
    });

    expect(bridge.has('greet')).toBe(true);
    expect(bridge.has('batch')).toBe(true);

    enabled.value = false;
    await nextTick();
    expect(bridge.has('greet')).toBe(false);

    enabled.value = true;
    await nextTick();
    expect(bridge.has('greet')).toBe(true);

    scope.stop();
    expect(bridge.has('greet')).toBe(false);
    expect(bridge.has('batch')).toBe(false);
    cleanup();
  });

  it('Angular DI helpers register tools and clean up automatically on injector destroy', async () => {
    const mock = createMockModelContext();
    const injector = createEnvironmentInjector([
      provideWebMcpBridge({ namespace: 'ng', modelContext: mock }),
    ]);

    runInInjectionContext(injector, () => {
      const bridge = injectWebMcpBridge();
      expect(bridge).toBeInstanceOf(WebMcpBridge);
      registerWebMcpTool({
        name: 'one',
        description: 'one',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => '1',
      });
      registerWebMcpTools([
        {
          name: 'two',
          description: 'two',
          riskLevel: 'read',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => '2',
        },
      ]);
    });

    expect(mock.hasTool('ng_one')).toBe(true);
    expect(mock.hasTool('ng_two')).toBe(true);
    expect((await mock.invoke('ng_one')).content[0]).toEqual({ type: 'text', text: '1' });

    injector.destroy();
    expect(mock.hasTool('ng_one')).toBe(false);
    expect(mock.hasTool('ng_two')).toBe(false);
  });

  it('React adapter exposes Provider and hooks', () => {
    const { bridge, cleanup } = createTestBridge({ namespace: 'react' });
    const el = WebMcpProvider({ bridge, children: 'ok' });
    expect(el.type).toBe(WebMcpContext.Provider);
    expect(el.props.value).toBe(bridge);
    expect(typeof useReactWebMcpBridge).toBe('function');
    expect(typeof useReactWebMcpTool).toBe('function');
    expect(typeof useReactWebMcpTools).toBe('function');
    cleanup();
  });
});
