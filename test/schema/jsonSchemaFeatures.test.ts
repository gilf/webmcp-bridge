import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  defineTool,
  resolveInputSchema,
  validateAndSanitize,
  type JSONSchema,
  type StandardSchemaV1,
} from '../../src/index.js';
import { createTestBridge } from '../../src/testing/index.js';

describe('JSON Schema coverage', () => {
  it('supports nullable type arrays and const', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {
        note: { type: ['string', 'null'] },
        kind: { const: 'order' },
      },
      required: ['note'],
    };
    expect(validateAndSanitize({ note: null, kind: 'order' }, schema)).toEqual({ note: null, kind: 'order' });
    expect(() => validateAndSanitize({ note: 1 }, schema)).toThrow(/expected string \| null/);
    expect(() => validateAndSanitize({ note: 'x', kind: 'refund' }, schema)).toThrow(/must be "order"/);
  });

  it('supports anyOf, oneOf (discriminated) and allOf', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {
        id: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'integer', minimum: 1 }] },
        payment: {
          oneOf: [
            { type: 'object', properties: { kind: { const: 'card' }, last4: { type: 'string' } }, required: ['kind'] },
            { type: 'object', properties: { kind: { const: 'iban' }, iban: { type: 'string' } }, required: ['kind'] },
          ],
        },
        merged: {
          allOf: [
            { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', properties: { b: { type: 'number' } } },
          ],
        },
      },
    };
    expect(validateAndSanitize({ id: 7 }, schema)).toEqual({ id: 7 });
    expect(() => validateAndSanitize({ id: 'nope' }, schema)).toThrow(/does not match any allowed schema/);
    expect(validateAndSanitize({ payment: { kind: 'iban', iban: 'DE00' } }, schema)).toEqual({
      payment: { kind: 'iban', iban: 'DE00' },
    });
    expect(() => validateAndSanitize({ payment: { kind: 'iban', last4: '1234' } }, schema)).toThrow();
    expect(validateAndSanitize({ merged: { a: 'x', b: 2 } }, schema)).toEqual({ merged: { a: 'x', b: 2 } });
    expect(() => validateAndSanitize({ merged: { b: 2 } }, schema)).toThrow(/merged.a/);
  });

  it('supports local $ref, numeric and array keywords, formats and additionalProperties schemas', () => {
    const schema: JSONSchema = {
      type: 'object',
      $defs: { money: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.01 } },
      properties: {
        price: { $ref: '#/$defs/money' },
        tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
        email: { type: 'string', format: 'email' },
        at: { type: 'string', format: 'date-time' },
        labels: { type: 'object', properties: {}, additionalProperties: { type: 'string', maxLength: 3 } },
      },
    };
    expect(validateAndSanitize({ price: 9.99, labels: { a: 'abc' } }, schema)).toEqual({
      price: 9.99,
      labels: { a: 'abc' },
    });
    expect(() => validateAndSanitize({ price: 0 }, schema)).toThrow(/greater than 0/);
    expect(() => validateAndSanitize({ price: 1.234 }, schema)).toThrow(/multiple of 0.01/);
    expect(() => validateAndSanitize({ tags: ['a', 'a'] }, schema)).toThrow(/unique/);
    expect(() => validateAndSanitize({ email: 'nope' }, schema)).toThrow(/valid email/);
    expect(() => validateAndSanitize({ at: '2026-13-45' }, schema)).toThrow(/valid date-time/);
    expect(() => validateAndSanitize({ labels: { a: 'toolong' } }, schema)).toThrow(/labels.a/);
  });

  it('counts string length in code points and compiles patterns with the unicode flag', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: { emoji: { type: 'string', maxLength: 2, pattern: '^\\p{Emoji}+$' } },
    };
    expect(validateAndSanitize({ emoji: '😀😀' }, schema)).toEqual({ emoji: '😀😀' });
  });

  it('rejects pathological nesting depth', () => {
    let nested: Record<string, unknown> = {};
    const root = nested;
    for (let i = 0; i < 100; i++) {
      nested.child = {};
      nested = nested.child as Record<string, unknown>;
    }
    const schema: JSONSchema = { type: 'object', properties: { child: { type: 'object' } } };
    expect(() => validateAndSanitize(root, schema)).toThrow(/nesting is too deep/);
  });

  it('infers nullable, const and union types in defineTool', () => {
    const def = defineTool({
      name: 't',
      description: 't',
      riskLevel: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          note: { type: ['string', 'null'] },
          kind: { const: 'order' },
          id: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        },
        required: ['note', 'kind'],
      },
      execute: async (input) => input,
    });
    expectTypeOf(def.execute).parameter(0).toEqualTypeOf<{
      note: string | null;
      kind: 'order';
      id?: string | number;
    }>();
  });
});

describe('Standard JSON Schema derivation', () => {
  const validator: StandardSchemaV1<unknown, { q: string }> = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => {
        const q = (value as { q?: unknown }).q;
        return typeof q === 'string' ? { value: { q: q.trim() } } : { issues: [{ message: 'q required', path: ['q'] }] };
      },
      jsonSchema: {
        input: () => ({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        }),
      },
    },
  };

  it('derives inputSchema from a validator that implements ~standard.jsonSchema', async () => {
    const def = defineTool({ name: 'search', description: 's', riskLevel: 'read', validator, execute: async (i) => i });
    expect(resolveInputSchema(def)).toEqual({ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });

    const { bridge, invoke, cleanup } = createTestBridge();
    bridge.register(def);
    expect(bridge.getTool('search')?.inputSchema.required).toEqual(['q']);
    expect((await invoke('search', { q: '  hi ' })).structuredContent).toEqual({ q: 'hi' });
    expect((await invoke('search', { q: 'x', extra: 1 })).isError).toBe(true);
    cleanup();
  });

  it('explains when neither inputSchema nor a JSON-Schema-capable validator is present', () => {
    const { bridge, cleanup } = createTestBridge();
    expect(() =>
      bridge.register({
        name: 'nope',
        description: 'n',
        riskLevel: 'read',
        validator: { '~standard': { version: 1, vendor: 'x', validate: (v) => ({ value: v as Record<string, unknown> }) } },
        execute: async () => 'x',
      })
    ).toThrow(/needs an inputSchema/);
    cleanup();
  });
});
