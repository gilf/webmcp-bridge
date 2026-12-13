import { describe, expect, it } from 'vitest';
import { defineTool, type StandardSchemaV1 } from '../../src/index.js';
import { createTestBridge } from '../../src/testing/index.js';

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
