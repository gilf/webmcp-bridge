import { describe, expect, it } from 'vitest';
import { defineTool, type StandardSchemaV1 } from '../src/index.js';
import { createTestBridge } from '../src/testing.js';

describe('defineTool() & Standard Schema v1', () => {
  it('infers input types from JSONSchema without explicit generics', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();

    const checkoutTool = defineTool({
      name: 'checkout',
      description: 'Checkout cart',
      riskLevel: 'mutate_low',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['standard', 'express'] },
          qty: { type: 'integer', default: 1 },
          note: { type: 'string' },
        },
        required: ['method'],
      },
      execute: async (input) => {
        // Type assertions verified at compile time:
        const method: 'standard' | 'express' = input.method;
        const qty: number = input.qty;
        const note: string | undefined = input.note;
        return { method, qty, note: note ?? '' };
      },
    });

    bridge.register(checkoutTool);
    const res = await invoke('checkout', { method: 'express' });
    expect(res.structuredContent).toEqual({ method: 'express', qty: 1, note: '' });
    cleanup();
  });

  it('validates and transforms inputs with a Standard Schema v1 validator', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();

    const emailValidator: StandardSchemaV1<unknown, { email: string }> = {
      '~standard': {
        version: 1,
        vendor: 'custom-test',
        validate(value) {
          const obj = value as { email?: unknown };
          if (typeof obj.email !== 'string' || !obj.email.includes('@')) {
            return {
              issues: [{ message: 'Must be a valid email', path: [{ key: 'email' }] }],
            };
          }
          return { value: { email: obj.email.trim().toLowerCase() } };
        },
      },
    };

    const subscribeTool = defineTool({
      name: 'subscribe',
      description: 'Subscribe email',
      riskLevel: 'mutate_low',
      inputSchema: {
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
      },
      validator: emailValidator,
      execute: async ({ email }) => ({ normalized: email }),
    });

    bridge.register(subscribeTool);

    const bad = await invoke('subscribe', { email: 'not-an-email' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.type === 'text' ? bad.content[0].text : '').toMatch(
      /email: Must be a valid email/
    );

    const good = await invoke('subscribe', { email: '  USER@Example.COM  ' });
    expect(good.isError).toBeUndefined();
    expect(good.structuredContent).toEqual({ normalized: 'user@example.com' });
    cleanup();
  });
});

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

    // Destroying cartScope only tears down cartScope's tools, leaving accountScope intact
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
