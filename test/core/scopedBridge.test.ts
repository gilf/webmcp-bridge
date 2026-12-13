import { describe, expect, it } from 'vitest';
import { createTestBridge } from '../../src/testing/index.js';

describe('ScopedWebMcpBridge (bridge.scope)', () => {
  it('prefixes tool names, isolates destroy/listTools/onToolsChange, and supports nested scopes', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({
      namespace: 'acme',
      autoConfirm: true,
    });

    const cartScope = bridge.scope('cart', { concurrency: 'drop' });
    const promoScope = cartScope.scope('promo');
    const accountScope = bridge.scope('account');

    const cartEvents: Array<{ type: string; toolName: string; count: number }> = [];
    cartScope.onToolsChange((ev) => {
      cartEvents.push({ type: ev.type, toolName: ev.toolName, count: ev.tools.length });
    });

    cartScope.register({
      name: 'add',
      description: 'add to cart',
      riskLevel: 'mutate_low',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'added',
    });

    promoScope.register({
      name: 'apply',
      description: 'apply promo',
      riskLevel: 'mutate_low',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'applied',
    });

    accountScope.register({
      name: 'whoami',
      description: 'current user',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'alice',
    });

    expect(bridge.listTools().map((t) => t.name).sort()).toEqual([
      'acme_account_whoami',
      'acme_cart_add',
      'acme_cart_promo_apply',
    ]);
    expect(cartScope.has('add')).toBe(true);
    expect(cartScope.getTool('add')?.concurrency).toBe('drop');
    expect(cartScope.listTools().map((t) => t.name)).toEqual(['acme_cart_add']);
    expect(promoScope.has('apply')).toBe(true);

    const promoRes = await invoke('acme_cart_promo_apply');
    expect(promoRes.content[0]).toEqual({ type: 'text', text: 'applied' });

    cartScope.destroy();
    expect(cartScope.listTools()).toHaveLength(0);
    expect(accountScope.has('whoami')).toBe(true);
    expect(promoScope.has('apply')).toBe(true);
    expect(cartEvents).toEqual([
      { type: 'registered', toolName: 'acme_cart_add', count: 1 },
      { type: 'unregistered', toolName: 'acme_cart_add', count: 0 },
    ]);

    cleanup();
  });
});
