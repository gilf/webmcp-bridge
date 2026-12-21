import { describe, expect, it, vi } from 'vitest';
import {
  WebMcpBridge,
  createSessionConfirmHandler,
  type AgentToolResult,
} from '../src/index.js';
import { createTestBridge } from '../src/testing.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('WebMcpBridge core & Phase 1 bug fixes', () => {
  it('does not unregister an existing tool when register() receives an already-aborted externalSignal', async () => {
    const { bridge, invoke, cleanup } = createTestBridge({ namespace: 'app' });

    bridge.register({
      name: 'status',
      description: 'live tool',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'alive',
    });

    const aborted = new AbortController();
    aborted.abort('already-done');

    bridge.register(
      {
        name: 'status',
        description: 'should be skipped',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => 'replaced',
      },
      aborted.signal
    );

    expect(bridge.has('status')).toBe(true);
    const res = await invoke('status');
    expect(res.content[0]).toEqual({ type: 'text', text: 'alive' });
    cleanup();
  });

  it('classifies signal.throwIfAborted() and AbortError rejections as aborted', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge();

    bridge.register({
      name: 'abortable',
      description: 'throws via throwIfAborted',
      riskLevel: 'read',
      concurrency: 'abort-previous',
      inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
      execute: async ({ id }, { signal }) => {
        await sleep(30);
        signal.throwIfAborted();
        return `done-${id}`;
      },
    });

    const p1 = invoke('abortable', { id: 1 });
    await sleep(5);
    const p2 = invoke('abortable', { id: 2 });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.isError).toBe(true);
    expect(r1.content[0]?.type === 'text' ? r1.content[0].text : '').toMatch(/superseded/i);
    expect(r2.isError).toBeUndefined();
    expect(r2.content[0]).toEqual({ type: 'text', text: 'done-2' });

    const abortedLog = auditLogs.find((l) => l.status === 'aborted');
    expect(abortedLog).toBeDefined();
    cleanup();
  });

  it('isolates exceptions thrown by onAuditLog and onToolsChange observers', async () => {
    const observerErrors: Array<{ source: string; toolName?: string }> = [];
    const { bridge, invoke, cleanup } = createTestBridge({
      onAuditLog: () => {
        throw new Error('audit sink crashed');
      },
      onToolsChange: () => {
        throw new Error('ui listener crashed');
      },
      onError: (_err, ctx) => {
        observerErrors.push(ctx);
      },
    });

    const unregisterA = bridge.register({
      name: 'a',
      description: 'a',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ ok: true }),
    });
    bridge.register({
      name: 'b',
      description: 'b',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'b',
    });

    const res = await invoke('a');
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ ok: true });

    unregisterA();
    bridge.destroy();
    expect(bridge.listTools()).toHaveLength(0);
    expect(observerErrors.some((e) => e.source === 'auditLog' && e.toolName === 'a')).toBe(true);
    expect(observerErrors.some((e) => e.source === 'toolsChange')).toBe(true);
    cleanup();
  });

  it('safely serializes BigInt and circular outputs without failing completed tools', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge();

    bridge.register({
      name: 'bigint_tool',
      description: 'returns bigint',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ id: 9007199254740993n }),
    });

    bridge.register({
      name: 'circular_tool',
      description: 'returns circular object',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        const node: Record<string, unknown> = { name: 'root' };
        node.self = node;
        return node;
      },
    });

    const bigRes = await invoke('bigint_tool');
    expect(bigRes.isError).toBeUndefined();
    expect(bigRes.content[0]).toEqual({ type: 'text', text: '{"id":"9007199254740993"}' });

    const circRes = await invoke('circular_tool');
    expect(circRes.isError).toBeUndefined();
    expect(circRes.content[0]).toEqual({
      type: 'text',
      text: '{"name":"root","self":"[Circular]"}',
    });
    expect(auditLogs.every((l) => l.status === 'success')).toBe(true);
    cleanup();
  });

  it('passes through valid AgentToolResult and rejects invalid isError/structuredContent shapes from passthrough', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();

    bridge.register({
      name: 'img_tool',
      description: 'returns image content',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async (): Promise<AgentToolResult> => ({
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      }),
    });

    bridge.register({
      name: 'not_result',
      description: 'has invalid isError type so should be wrapped',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({
        content: [{ type: 'text', text: 'raw' }],
        isError: 'not-a-boolean',
      }),
    });

    const imgRes = await invoke('img_tool');
    expect(imgRes).toEqual({
      content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
    });

    const wrapped = await invoke('not_result');
    expect(wrapped.isError).toBeUndefined();
    expect(wrapped.structuredContent).toEqual({
      content: [{ type: 'text', text: 'raw' }],
      isError: 'not-a-boolean',
    });
    cleanup();
  });

  it('works cleanly when AbortSignal.any is unavailable (fallback)', async () => {
    const origAny = AbortSignal.any;
    // @ts-expect-error testing older runtime without AbortSignal.any
    AbortSignal.any = undefined;

    try {
      const { bridge, invoke, auditLogs, cleanup } = createTestBridge();
      bridge.register({
        name: 'slow',
        description: 'slow',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async (_input, { signal }) =>
          new Promise((resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
            setTimeout(() => resolve('ok'), 50);
          }),
      });

      const client = new AbortController();
      const promise = invoke('slow', {}, { signal: client.signal });
      setTimeout(() => client.abort(), 10);
      const res = await promise;
      expect(res.isError).toBe(true);
      expect(auditLogs.at(-1)?.status).toBe('aborted');
      cleanup();
    } finally {
      AbortSignal.any = origAny;
    }
  });
});

describe('Timeouts, rate limiting, concurrency, middleware & HITL policies', () => {
  it('enforces execution timeoutMs and frees serial/drop locks', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge({
      timeoutMs: 30,
    });

    bridge.register({
      name: 'hangs',
      description: 'hangs then next call succeeds',
      riskLevel: 'read',
      concurrency: 'drop',
      inputSchema: {
        type: 'object',
        properties: { delayMs: { type: 'number' } },
        required: ['delayMs'],
      },
      execute: async ({ delayMs }, { signal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve('fast-ok'), delayMs as number);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          });
        }),
    });

    const timedOut = await invoke('hangs', { delayMs: 200 });
    expect(timedOut.isError).toBe(true);
    expect(timedOut.content[0]?.type === 'text' ? timedOut.content[0].text : '').toMatch(
      /timed out after 30ms/
    );
    expect(auditLogs.at(-1)?.status).toBe('aborted');

    // Lock must be released after timeout
    const ok = await invoke('hangs', { delayMs: 5 });
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0]).toEqual({ type: 'text', text: 'fast-ok' });
    cleanup();
  });

  it('enforces sliding-window rateLimit and logs rate_limited status', async () => {
    const { bridge, invoke, auditLogs, cleanup } = createTestBridge();

    bridge.register({
      name: 'limited',
      description: 'rate limited tool',
      riskLevel: 'mutate_low',
      rateLimit: { maxCalls: 2, windowMs: 60 },
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'ok',
    });

    const r1 = await invoke('limited');
    const r2 = await invoke('limited');
    const r3 = await invoke('limited');

    expect(r1.isError).toBeUndefined();
    expect(r2.isError).toBeUndefined();
    expect(r3.isError).toBe(true);
    expect(r3.content[0]?.type === 'text' ? r3.content[0].text : '').toMatch(/rate limit exceeded/);
    expect(auditLogs.at(-1)?.status).toBe('rate_limited');

    await sleep(70);
    const r4 = await invoke('limited');
    expect(r4.isError).toBeUndefined();
    cleanup();
  });

  it('supports configurable confirmPolicy and createSessionConfirmHandler', async () => {
    const rawConfirm = vi.fn(async () => true);
    const sessionConfirm = createSessionConfirmHandler(rawConfirm);

    const { bridge, invoke, confirmations, cleanup } = createTestBridge({
      confirmPolicy: 'all_mutations',
      onConfirmRequired: sessionConfirm,
    });

    bridge.registerMany([
      {
        name: 'read_it',
        description: 'read',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => 'read-ok',
      },
      {
        name: 'low_mut',
        description: 'low mutation',
        riskLevel: 'mutate_low',
        inputSchema: { type: 'object', properties: {} },
        execute: async (_input, { confirmedByHuman }) => ({ confirmedByHuman }),
      },
    ]);

    await invoke('read_it');
    expect(rawConfirm).not.toHaveBeenCalled();

    const m1 = await invoke('low_mut');
    expect(m1.structuredContent).toEqual({ confirmedByHuman: true });
    expect(rawConfirm).toHaveBeenCalledTimes(1);
    expect(sessionConfirm.isApproved('low_mut')).toBe(true);

    // Second invocation uses session cache without prompting rawConfirm again
    const m2 = await invoke('low_mut');
    expect(m2.structuredContent).toEqual({ confirmedByHuman: true });
    expect(rawConfirm).toHaveBeenCalledTimes(1);
    expect(confirmations).toHaveLength(2);

    sessionConfirm.clear('low_mut');
    expect(sessionConfirm.isApproved('low_mut')).toBe(false);
    await invoke('low_mut');
    expect(rawConfirm).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it('supports predicate confirmPolicy and never policy', async () => {
    const predicate = vi.fn(
      (_def: unknown, input: Record<string, unknown>) => Number(input.amount) >= 100
    );
    const { bridge, invoke, confirmations, cleanup } = createTestBridge({
      confirmPolicy: predicate,
      autoConfirm: true,
    });

    bridge.register({
      name: 'transfer',
      description: 'transfer funds',
      riskLevel: 'mutate_low',
      inputSchema: {
        type: 'object',
        properties: { amount: { type: 'number' } },
        required: ['amount'],
      },
      execute: async ({ amount }, { confirmedByHuman }) => ({ amount, confirmedByHuman }),
    });

    const small = await invoke('transfer', { amount: 25 });
    expect(small.structuredContent).toEqual({ amount: 25, confirmedByHuman: false });
    expect(confirmations).toHaveLength(0);

    const large = await invoke('transfer', { amount: 500 });
    expect(large.structuredContent).toEqual({ amount: 500, confirmedByHuman: true });
    expect(confirmations).toHaveLength(1);
    cleanup();
  });

  it('executes serial concurrency in order and aborts queued waiters immediately', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    const order: string[] = [];

    bridge.register({
      name: 'serial_op',
      description: 'serial',
      riskLevel: 'mutate_low',
      concurrency: 'serial',
      inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
      execute: async ({ n }) => {
        order.push(`start-${n}`);
        await sleep(20);
        order.push(`end-${n}`);
        return n;
      },
    });

    const cancel2 = new AbortController();
    const p1 = invoke('serial_op', { n: 1 });
    const p2 = invoke('serial_op', { n: 2 }, { signal: cancel2.signal });
    const p3 = invoke('serial_op', { n: 3 });
    cancel2.abort('skip');

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.content[0]).toEqual({ type: 'text', text: '1' });
    expect(r2.isError).toBe(true);
    expect(r3.content[0]).toEqual({ type: 'text', text: '3' });
    expect(order).toEqual(['start-1', 'end-1', 'start-3', 'end-3']);
    cleanup();
  });

  it('runs middleware in onion order and prevents calling next() twice', async () => {
    const { bridge, invoke, cleanup } = createTestBridge();
    const trace: string[] = [];

    const unsub = bridge.use(async (ctx, next) => {
      trace.push(`in:${ctx.toolName}`);
      const res = await next();
      trace.push(`out:${ctx.toolName}`);
      return res;
    });

    bridge.register({
      name: 'ping',
      description: 'ping',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'pong',
    });

    await invoke('ping');
    expect(trace).toEqual(['in:ping', 'out:ping']);
    unsub();

    bridge.use(async (_ctx, next) => {
      await next();
      return next();
    });
    const doubleNext = await invoke('ping');
    expect(doubleNext.isError).toBe(true);
    expect(doubleNext.content[0]?.type === 'text' ? doubleNext.content[0].text : '').toMatch(
      /multiple times/
    );
    cleanup();
  });

  it('falls back gracefully when no WebMCP surface exists', () => {
    const bridge = new WebMcpBridge();
    expect(bridge.resolveContext()).toEqual({ api: null, spec: 'fallback' });
    expect(bridge.isSupported()).toBe(false);
    const cleanup = bridge.register({
      name: 'noop',
      description: 'noop',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'ok',
    });
    expect(bridge.has('noop')).toBe(true);
    cleanup();
    expect(bridge.has('noop')).toBe(false);
  });
});
