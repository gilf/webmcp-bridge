import { describe, expect, it } from 'vitest';
import { validateAndSanitize, type JSONSchema } from '../../src/index.js';

describe('validateAndSanitize', () => {
  it('validates nested objects, arrays, integers, ranges, patterns, and applies cloned defaults', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 3, maxLength: 8, pattern: '^[A-Z]+$' },
        count: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          items: { type: 'string', minLength: 2 },
          default: ['alpha'],
        },
        address: {
          type: 'object',
          properties: {
            zip: { type: 'string', pattern: '^\\d{5}$' },
            country: { type: 'string', enum: ['US', 'IL'], default: 'US' },
          },
          required: ['zip'],
        },
      },
      required: ['address'],
    };

    expect(() =>
      validateAndSanitize({ code: 'SAVE', extra: 123, address: { zip: '10001' } }, schema)
    ).toThrow(/Unknown parameter\(s\) "extra"/);
    expect(() =>
      validateAndSanitize({ address: { zip: '10001', ignored: true } }, schema)
    ).toThrow(/Unknown parameter\(s\) "address.ignored"/);

    const result1 = validateAndSanitize<Record<string, unknown>>(
      { code: 'SAVE', extra: 123, address: { zip: '10001', ignored: true } },
      schema,
      { unknownArguments: 'strip' }
    );
    expect(result1).toEqual({
      code: 'SAVE',
      count: 2,
      tags: ['alpha'],
      address: { zip: '10001', country: 'US' },
    });

    (result1.tags as string[]).push('mutated');
    const result2 = validateAndSanitize<Record<string, unknown>>(
      { address: { zip: '90210' } },
      schema
    );
    expect(result2.tags).toEqual(['alpha']);
  });

  it('rejects null, NaN, Infinity, floats for integer, invalid regex, and non-object inputs', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {
        qty: { type: 'integer' },
        price: { type: 'number' },
        meta: { type: 'object' },
      },
    };

    expect(() => validateAndSanitize(null, schema)).toThrow(/expected an object/);
    expect(() => validateAndSanitize([], schema)).toThrow(/expected an object/);
    expect(() => validateAndSanitize({ qty: 1.5 }, schema)).toThrow(/expected integer/);
    expect(() => validateAndSanitize({ price: Number.NaN }, schema)).toThrow(/finite number/);
    expect(() => validateAndSanitize({ price: Number.POSITIVE_INFINITY }, schema)).toThrow(
      /finite number/
    );
    expect(() => validateAndSanitize({ meta: null }, schema)).toThrow(/expected object, got null/);

    const badRegexSchema: JSONSchema = {
      type: 'object',
      properties: { s: { type: 'string', pattern: '[invalid' } },
    };
    expect(() => validateAndSanitize({ s: 'abc' }, badRegexSchema)).toThrow(
      /not a valid regular expression/
    );
  });

  it('fails required check when a required key is stripped because it is absent from properties', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {},
      required: ['ghost'],
    };

    expect(() => validateAndSanitize({ ghost: 'present' }, schema)).toThrow(
      /Unknown parameter\(s\) "ghost"/
    );
    expect(() =>
      validateAndSanitize({ ghost: 'present' }, schema, { unknownArguments: 'strip' })
    ).toThrow(/Missing required parameter: "ghost"/);
  });

  it('rejects __proto__ keys at any depth and keeps constructor as an ordinary key', () => {
    const schema: JSONSchema = {
      type: 'object',
      properties: {
        freeform: { type: 'object' },
      },
      additionalProperties: true,
    };

    const malicious = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":42,"freeform":{"__proto__":{"x":1},"ok":true}}'
    );
    expect(() => validateAndSanitize(malicious, schema)).toThrow(/Forbidden parameter name "__proto__"/);
    expect(() =>
      validateAndSanitize(JSON.parse('{"freeform":{"__proto__":{"x":1},"ok":true}}'), schema)
    ).toThrow(/Forbidden parameter name "freeform.__proto__"/);
    expect(() =>
      validateAndSanitize(JSON.parse('{"freeform":{"deep":[{"__proto__":{"x":1}}]}}'), schema)
    ).toThrow(/Forbidden parameter name/);

    const out = validateAndSanitize<Record<string, unknown>>(
      JSON.parse('{"constructor":{"bad":1},"safe":42,"freeform":{"ok":true}}'),
      schema
    );
    expect(out.safe).toBe(42);
    expect(out.constructor).toEqual({ bad: 1 });
    expect(out.freeform).toEqual({ ok: true });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('handles undefined properties gracefully when invoked from untyped JS', () => {
    const out = validateAndSanitize(undefined, { type: 'object' } as unknown as JSONSchema);
    expect(out).toEqual({});
  });
});
