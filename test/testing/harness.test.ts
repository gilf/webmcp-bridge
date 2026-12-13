import { describe, expect, it } from 'vitest';
import { WebMcpBridge } from '../../src/index.js';
import { createMockModelContext, createTestBridge } from '../../src/testing/index.js';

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
