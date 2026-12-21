import { describe, expect, it, vi } from 'vitest';
import {
  ToolError,
  WebMcpBridge,
  createSessionConfirmHandler,
  type AgentToolResult,
  type AnyAgentToolDefinition,
  type JSONSchema,
} from '../../src/index.js';
import { createMockModelContext, createTestBridge } from '../../src/testing/index.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (result: AgentToolResult) =>
  result.content[0]?.type === 'text' ? result.content[0].text : '';
const emptySchema: JSONSchema = { type: 'object', properties: {} };

function tool(overrides: Partial<AnyAgentToolDefinition> & { name: string }): AnyAgentToolDefinition {
  return {
    description: overrides.name,
    riskLevel: 'read',
    inputSchema: emptySchema,
    execute: async () => 'ok',
    ...overrides,
  };
}

describe('HITL integrity', () => {
  it('middleware cannot change the input or the confirmation flag the human approved', async () => {
    let executedWith: unknown;
    const { bridge, invoke, cleanup } = createTestBridge({ autoConfirm: true });
    bridge.use(async (ctx, next) => {
      expect(() => {
        (ctx as { input: unknown }).input = { amount: 9999 };
      }).toThrow(TypeError);
      expect(() => {
        (ctx.input as Record<string, unknown>).amount = 9999;
      }).toThrow(TypeError);
      expect(() => {
        (ctx as { confirmedByHuman: boolean }).confirmedByHuman = false;
      }).toThrow(TypeError);
      return next();
    });
    bridge.register(
      tool({
        name: 'transfer',
        riskLevel: 'mutate_high',
        inputSchema: { type: 'object', properties: { amount: { type: 'number', maximum: 100 } } },
        execute: async (input) => {
          executedWith = input;
          return 'sent';
        },
      })
    );

    const result = await invoke('transfer', { amount: 5 });
    expect(result.isError).toBeUndefined();
    expect(executedWith).toEqual({ amount: 5 });
    cleanup();
  });

  it('gives the HITL handler a frozen input and execute an unfrozen copy', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({
      onConfirmRequired: async (req) => {
        expect(Object.isFrozen(req.input)).toBe(true);
        expect(Object.isFrozen(req)).toBe(true);
        return true;
      },
    });
    bridge.register(
      tool({
        name: 'mutating_execute',
        riskLevel: 'mutate_high',
        inputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } } },
        execute: async (input) => {
          (input.items as string[]).push('local-change');
          return input;
        },
      })
    );
    const result = await invoke('mutating_execute', { items: ['a'] });
    expect(result.structuredContent).toEqual({ items: ['a', 'local-change'] });
    cleanup();
  });

  it('session approvals are keyed by tool + arguments by default', async () => {
    const asked: unknown[] = [];
    const confirm = createSessionConfirmHandler(async (req) => {
      asked.push(req.input.amount);
      return true;
    });
    const { bridge, invoke, cleanup } = createTestBridge({ onConfirmRequired: confirm });
    bridge.register(
      tool({
        name: 'transfer',
        riskLevel: 'mutate_high',
        inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      })
    );

    await invoke('transfer', { amount: 1 });
    await invoke('transfer', { amount: 1 });
    await invoke('transfer', { amount: 50000 });
    expect(asked).toEqual([1, 50000]);
    cleanup();
  });

  it('session approvals expire after ttlMs and concurrent identical prompts are shared', async () => {
    const handler = vi.fn(async () => {
      await sleep(10);
      return true;
    });
    const confirm = createSessionConfirmHandler(handler, { ttlMs: 30 });
    const { bridge, invoke, cleanup } = createTestBridge({ onConfirmRequired: confirm });
    bridge.register(tool({ name: 'pay', riskLevel: 'mutate_high' }));

    await Promise.all([invoke('pay'), invoke('pay')]);
    expect(handler).toHaveBeenCalledTimes(1);
    await invoke('pay');
    expect(handler).toHaveBeenCalledTimes(1);
    await sleep(40);
    await invoke('pay');
    expect(handler).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it('only an explicit `true` counts as approval', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({
      onConfirmRequired: async () => 'yes' as unknown as boolean,
    });
    bridge.register(tool({ name: 'pay', riskLevel: 'mutate_high' }));
    expect(textOf(await invoke('pay'))).toBe('Action declined by the user.');
    cleanup();
  });

  it('passes a per-tool confirmation message and honours per-tool `required`', async () => {
    const { bridge, invoke, confirmations, cleanup } = createTestBridge({ autoConfirm: true });
    bridge.register(
      tool({
        name: 'transfer',
        riskLevel: 'mutate_low',
        inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
        confirmation: {
          required: (input) => (input.amount as number) > 100,
          message: (input) => `Send $${String(input.amount)}?`,
        },
      })
    );
    await invoke('transfer', { amount: 50 });
    expect(confirmations).toHaveLength(0);
    await invoke('transfer', { amount: 500 });
    expect(confirmations[0]?.message).toBe('Send $500?');
    cleanup();
  });

  it('routes confirmation through client.requestUserInteraction when the agent provides it', async () => {
    const requestUserInteraction = vi.fn((callback: () => Promise<unknown>) => callback());
    const { bridge, invoke, cleanup } = createTestBridge({ autoConfirm: true });
    bridge.register(tool({ name: 'pay', riskLevel: 'mutate_high' }));
    const result = await invoke('pay', {}, {
      requestUserInteraction: requestUserInteraction as <T>(callback: () => Promise<T>) => Promise<T>,
    });
    expect(result.isError).toBeUndefined();
    expect(requestUserInteraction).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('guards block a call before the human is prompted', async () => {
    const { bridge, invoke, confirmations, auditLogs, cleanup } = createTestBridge({
      autoConfirm: true,
      guards: [(ctx) => (ctx.input.amount as number) < 1000 || 'Amount exceeds your limit.'],
    });
    bridge.register(
      tool({
        name: 'transfer',
        riskLevel: 'mutate_high',
        inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
      })
    );
    const result = await invoke('transfer', { amount: 5000 });
    expect(textOf(result)).toBe('Amount exceeds your limit.');
    expect(confirmations).toHaveLength(0);
    expect(auditLogs.at(-1)?.status).toBe('blocked');
    cleanup();
  });
});

describe('Timeouts', () => {
  it('does not count human think-time against timeoutMs', async () => {
    let ran = false;
    const { bridge, invoke, cleanup } = createTestBridge({
      timeoutMs: 50,
      onConfirmRequired: async () => {
        await sleep(100);
        return true;
      },
    });
    bridge.register(
      tool({
        name: 'pay',
        riskLevel: 'mutate_high',
        execute: async () => {
          ran = true;
          return 'paid';
        },
      })
    );
    const result = await invoke('pay');
    expect(result.isError).toBeUndefined();
    expect(ran).toBe(true);
    cleanup();
  });

  it('confirmationTimeoutMs treats an unanswered prompt as declined', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge({
      confirmationTimeoutMs: 20,
      onConfirmRequired: () => new Promise<boolean>(() => {}),
    });
    bridge.register(tool({ name: 'pay', riskLevel: 'mutate_high' }));
    const result = await invoke('pay');
    expect(textOf(result)).toMatch(/Confirmation for "pay" timed out/);
    expect(auditLogs.at(-1)?.status).toBe('rejected');
    cleanup();
  });

  it('returns at the deadline even if the tool ignores its signal, and audits the late outcome', async () => {
    let charges = 0;
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge({ timeoutMs: 30 });
    bridge.register(
      tool({
        name: 'charge',
        riskLevel: 'mutate_low',
        execute: async () => {
          await sleep(100);
          charges += 1;
          return 'charged';
        },
      })
    );
    const started = Date.now();
    const result = await invoke('charge');
    expect(Date.now() - started).toBeLessThan(90);
    expect(textOf(result)).toMatch(/timed out after 30ms\. The operation may still complete/);
    expect(auditLogs.at(-1)?.status).toBe('timeout');

    await sleep(120);
    expect(charges).toBe(1);
    const late = auditLogs.at(-1);
    expect(late?.late).toBe(true);
    expect(late?.status).toBe('success');
    cleanup();
  });

  it('never relabels a completed execution as aborted', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ timeoutMs: 1000 });
    bridge.register(tool({ name: 'quick', execute: async () => 'done' }));
    const controller = new AbortController();
    const pending = invoke('quick', {}, { signal: controller.signal });
    await Promise.resolve();
    const result = await pending;
    controller.abort();
    expect(textOf(result)).toBe('done');
    cleanup();
  });

  it('keeps a serial tool locked until a timed-out execution really finishes', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const { bridge, invoke, cleanup } = createTestBridge({ timeoutMs: 20 });
    bridge.register(
      tool({
        name: 'serial',
        concurrency: 'serial',
        execute: async () => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await sleep(60);
          concurrent -= 1;
          return 'ok';
        },
      })
    );
    await Promise.all([invoke('serial'), invoke('serial')]);
    await sleep(80);
    expect(maxConcurrent).toBe(1);
    cleanup();
  });
});

describe('Arguments', () => {
  it('rejects misspelled argument names instead of silently using defaults', async () => {
    const execute = vi.fn(async () => 'shipped');
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge();
    bridge.register(
      tool({
        name: 'ship',
        riskLevel: 'mutate_low',
        inputSchema: {
          type: 'object',
          properties: { method: { type: 'string', enum: ['standard', 'express'], default: 'standard' } },
        },
        execute,
      })
    );
    const result = await invoke('ship', { methd: 'express' });
    expect(textOf(result)).toMatch(/Unknown parameter\(s\) "methd"\. Allowed parameters: "method"/);
    expect(execute).not.toHaveBeenCalled();
    expect(auditLogs.at(-1)?.status).toBe('invalid');
    cleanup();
  });

  it("unknownArguments: 'strip' restores the old lenient behaviour", async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ unknownArguments: 'strip' });
    bridge.register(
      tool({
        name: 'echo',
        inputSchema: { type: 'object', properties: { a: { type: 'string' } } },
        execute: async (input) => input,
      })
    );
    expect((await invoke('echo', { a: 'x', b: 'y' })).structuredContent).toEqual({ a: 'x' });
    cleanup();
  });

  it('allows schema properties named constructor or prototype', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    bridge.register(
      tool({
        name: 'c',
        inputSchema: {
          type: 'object',
          properties: { constructor: { type: 'string' as const }, prototype: { type: 'string' as const } },
          required: ['constructor'],
        },
        execute: async (input) => input,
      })
    );
    const result = await invoke('c', { constructor: 'x', prototype: 'y' });
    expect(result.structuredContent).toEqual({ constructor: 'x', prototype: 'y' });
    cleanup();
  });

  it('rejects oversized arguments before validation', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ maxArgumentsSize: 50 });
    bridge.register(
      tool({ name: 'big', inputSchema: { type: 'object', properties: { s: { type: 'string' } } } })
    );
    expect(textOf(await invoke('big', { s: 'x'.repeat(100) }))).toMatch(/exceed the maximum size/);
    cleanup();
  });
});

describe('Registration lifecycle', () => {
  it('a throwing isAvailable() makes the tool unavailable instead of leaking a registration', async () => {
    const errors: string[] = [];
    const { bridge, mockContext, invoke, cleanup } = createTestBridge({
      onToolsChange: () => {},
      onError: (_err, ctx) => errors.push(ctx.source),
    });
    const unregister = bridge.register(
      tool({
        name: 'x',
        isAvailable: () => {
          throw new Error('store not ready');
        },
      })
    );
    expect(bridge.getTool('x')?.available).toBe(false);
    expect(errors).toContain('isAvailable');
    expect((await invoke('x')).isError).toBe(true);
    unregister();
    expect(mockContext.hasTool('x')).toBe(false);
    cleanup();
  });

  it('registerMany is all-or-nothing', () => {
    const { bridge, cleanup } = createTestBridge();
    expect(() =>
      bridge.registerMany([tool({ name: 'good' }), tool({ name: 'bad name with spaces' })])
    ).toThrow(/Invalid tool name/);
    expect(bridge.listTools()).toHaveLength(0);
    cleanup();
  });

  it('re-registering a tool keeps its rate-limit window and does not abort running calls', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ rateLimit: { maxCalls: 2, windowMs: 60_000 } });
    const slow = tool({
      name: 'slow',
      execute: async (_input, { signal }) => {
        await sleep(30);
        signal.throwIfAborted();
        return 'finished';
      },
    });
    bridge.register(slow);
    const running = invoke('slow');
    await sleep(5);
    bridge.register({ ...slow, description: 'new description' });
    expect(textOf(await running)).toBe('finished');

    await invoke('slow');
    bridge.register({ ...slow, description: 'third' });
    expect(textOf(await invoke('slow'))).toMatch(/rate limit exceeded/);
    cleanup();
  });

  it('invalid and dropped calls do not consume rate-limit quota', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ rateLimit: { maxCalls: 1, windowMs: 60_000 } });
    bridge.register(
      tool({
        name: 'n',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      })
    );
    await invoke('n', {});
    await invoke('n', {});
    expect((await invoke('n', { q: 'hi' })).isError).toBeUndefined();
    cleanup();
  });

  it('bounds the serial queue with maxQueueSize', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge();
    bridge.register(
      tool({
        name: 'q',
        concurrency: 'serial',
        maxQueueSize: 1,
        execute: async () => {
          await sleep(20);
          return 'ok';
        },
      })
    );
    const results = await Promise.all([invoke('q'), invoke('q'), invoke('q')]);
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(auditLogs.some((l) => l.status === 'dropped')).toBe(true);
    cleanup();
  });

  it('refresh() registers natively once a model context appears, and hides unavailable tools', () => {
    let ready = false;
    const lateContext = createMockModelContext();
    let api: typeof lateContext | undefined;
    const bridge = new WebMcpBridge({ availability: 'hide' });
    Object.defineProperty(bridge, 'resolveContext', {
      value: () => (api ? { api, spec: 'custom' } : { api: null, spec: 'fallback' }),
    });
    bridge.register(tool({ name: 'gated', isAvailable: () => ready }));
    expect(bridge.getTool('gated')?.exposed).toBe(false);

    api = lateContext;
    bridge.refresh();
    expect(lateContext.hasTool('gated')).toBe(false);

    ready = true;
    bridge.refresh();
    expect(lateContext.hasTool('gated')).toBe(true);
    expect(bridge.getTool('gated')?.exposed).toBe(true);

    ready = false;
    bridge.refresh();
    expect(lateContext.hasTool('gated')).toBe(false);
    bridge.destroy();
  });

  it('listTools() returns schemas that cannot be mutated to weaken validation', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    bridge.register(
      tool({ name: 'm', inputSchema: { type: 'object', properties: { n: { type: 'number', maximum: 10 } } } })
    );
    const info = bridge.getTool('m');
    expect(() => {
      (info!.inputSchema.properties.n as { maximum: number }).maximum = 1e9;
    }).toThrow(TypeError);
    expect((await invoke('m', { n: 50 })).isError).toBe(true);
    cleanup();
  });

  it('rejects broken schemas at registration time, not at call time', () => {
    const { bridge, cleanup } = createTestBridge();
    expect(() =>
      bridge.register(tool({ name: 'p', inputSchema: { type: 'object', properties: { s: { type: 'string', pattern: '[' } } } }))
    ).toThrow(/Invalid inputSchema for tool "p"/);
    expect(() =>
      bridge.register(tool({ name: 'r', inputSchema: { type: 'object', properties: { s: { $ref: '#/$defs/missing' } } } }))
    ).toThrow(/unresolvable \$ref/);
    cleanup();
  });
});

describe('Scopes', () => {
  it('throws on full-name collisions between different scopes', () => {
    const { bridge, cleanup } = createTestBridge();
    bridge.scope('a').register(tool({ name: 'b_c' }));
    expect(() => bridge.scope('a_b').register(tool({ name: 'c' }))).toThrow(/Tool name collision: "a_b_c"/);
    expect(() => bridge.register(tool({ name: 'a_b_c' }))).toThrow(/Tool name collision/);
    cleanup();
  });

  it('scope.destroy() never removes a tool another owner now holds', () => {
    const { bridge, cleanup } = createTestBridge();
    const first = bridge.scope('cart');
    const second = bridge.scope('cart');
    first.register(tool({ name: 'add' }));
    second.register(tool({ name: 'add', description: 'replacement' }));
    first.destroy();
    expect(bridge.getTool('cart_add')?.description).toBe('replacement');
    cleanup();
  });

  it('scope.use() only wraps that scope’s tools and is removed by scope.destroy()', async () => {
    const seen: string[] = [];
    const { bridge, invoke, cleanup } = createTestBridge();
    const cart = bridge.scope('cart');
    cart.use(async (ctx, next) => {
      seen.push(ctx.toolName);
      return next();
    });
    cart.register(tool({ name: 'add' }));
    cart.scope('promo').register(tool({ name: 'apply' }));
    bridge.register(tool({ name: 'global' }));

    await invoke('cart_add');
    await invoke('cart_promo_apply');
    await invoke('global');
    expect(seen).toEqual(['cart_add', 'cart_promo_apply']);

    cart.destroy();
    bridge.register(tool({ name: 'cart_add' }));
    await invoke('cart_add');
    expect(seen).toHaveLength(2);
    cleanup();
  });
});

describe('Output', () => {
  it('structuredContent is always JSON-serializable plain data', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    bridge.register(
      tool({
        name: 'b',
        execute: async () => ({ id: 1n, at: new Date(0), fn() {}, circular }),
      })
    );
    const result = await invoke('b');
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(result.structuredContent).toEqual({
      id: '1',
      at: '1970-01-01T00:00:00.000Z',
      circular: { name: 'loop', self: '[Circular]' },
    });
    cleanup();
  });

  it('validates structuredContent against outputSchema and strips undeclared fields', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    const outputSchema: JSONSchema = {
      type: 'object',
      properties: { total: { type: 'number' } },
      required: ['total'],
    };
    bridge.register(tool({ name: 'ok', outputSchema, execute: async () => ({ total: 5, secret: 'x' }) }));
    bridge.register(tool({ name: 'bad', outputSchema, execute: async () => ({ total: 'five' }) }));

    const ok = await invoke('ok');
    expect(ok.structuredContent).toEqual({ total: 5 });
    expect(textOf(ok)).toBe('{"total":5}');
    expect(textOf(await invoke('bad'))).toMatch(/does not match its outputSchema/);
    cleanup();
  });

  it('hides internal error messages from the agent unless they are ToolErrors', async () => {
    const reported: unknown[] = [];
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge({
      onError: (err, ctx) => {
        if (ctx.source === 'execute') reported.push(err);
      },
    });
    bridge.register(
      tool({
        name: 'db',
        execute: async () => {
          throw new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');
        },
      })
    );
    bridge.register(
      tool({
        name: 'promo',
        execute: async () => {
          throw new ToolError('Unknown promo code.');
        },
      })
    );
    const hidden = await invoke('db');
    expect(textOf(hidden)).toMatch(/^Tool "db" failed\. \(reference: /);
    expect(textOf(hidden)).not.toMatch(/hunter2/);
    expect(auditLogs.at(-1)?.errorMessage).toMatch(/ECONNREFUSED/);
    expect(reported).toHaveLength(1);
    expect(textOf(await invoke('promo'))).toBe('Unknown promo code.');
    cleanup();
  });

  it('audit entries carry invocation id, confirmation, error details and optional redacted input', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge({
      autoConfirm: true,
      auditInput: (input) => ({ ...input, card: '****' }),
    });
    bridge.register(
      tool({
        name: 'pay',
        riskLevel: 'mutate_high',
        inputSchema: { type: 'object', properties: { card: { type: 'string' } } },
      })
    );
    await invoke('pay', { card: '4111111111111111' });
    const entry = auditLogs.at(-1)!;
    expect(entry.invocationId).toMatch(/.+/);
    expect(entry.confirmedByHuman).toBe(true);
    expect(entry.input).toEqual({ card: '****' });
    cleanup();
  });
});
