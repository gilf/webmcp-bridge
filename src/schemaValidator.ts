import type { JSONSchema, JSONSchemaProperty } from './types.js';

function cloneDefault(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function getRuntimeType(val: unknown): string {
  if (val === null) {
    return 'null';
  }
  if (Array.isArray(val)) {
    return 'array';
  }
  return typeof val;
}

function validateValue(val: unknown, schema: JSONSchemaProperty, path: string): unknown {
  const actualType = getRuntimeType(val);

  if (schema.type === 'integer') {
    if (actualType !== 'number' || !Number.isInteger(val)) {
      throw new Error(
        `Invalid type for "${path}": expected integer, got ${actualType === 'number' ? String(val) : actualType}`
      );
    }
  } else if (actualType !== schema.type) {
    throw new Error(`Invalid type for "${path}": expected ${schema.type}, got ${actualType}`);
  }

  if (schema.type === 'number' && !Number.isFinite(val)) {
    throw new Error(`Invalid number for "${path}": value must be a finite number`);
  }

  if (schema.enum && !schema.enum.some((allowed) => allowed === val)) {
    throw new Error(`Invalid value for "${path}": must be one of ${schema.enum.join(', ')}`);
  }

  if (schema.type === 'string') {
    const str = val as string;
    if (schema.minLength !== undefined && str.length < schema.minLength) {
      throw new Error(
        `Invalid value for "${path}": length must be at least ${schema.minLength}`
      );
    }
    if (schema.maxLength !== undefined && str.length > schema.maxLength) {
      throw new Error(
        `Invalid value for "${path}": length must be at most ${schema.maxLength}`
      );
    }
    if (schema.pattern !== undefined) {
      const regex = new RegExp(schema.pattern);
      if (!regex.test(str)) {
        throw new Error(
          `Invalid value for "${path}": must match pattern ${schema.pattern}`
        );
      }
    }
    return str;
  }

  if (schema.type === 'number' || schema.type === 'integer') {
    const num = val as number;
    if (schema.minimum !== undefined && num < schema.minimum) {
      throw new Error(`Invalid value for "${path}": must be at least ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && num > schema.maximum) {
      throw new Error(`Invalid value for "${path}": must be at most ${schema.maximum}`);
    }
    return num;
  }

  if (schema.type === 'array') {
    const arr = val as unknown[];
    if (schema.minItems !== undefined && arr.length < schema.minItems) {
      throw new Error(
        `Invalid value for "${path}": must contain at least ${schema.minItems} item(s)`
      );
    }
    if (schema.maxItems !== undefined && arr.length > schema.maxItems) {
      throw new Error(
        `Invalid value for "${path}": must contain at most ${schema.maxItems} item(s)`
      );
    }
    if (schema.items) {
      const itemSchema = schema.items;
      return arr.map((item, idx) => validateValue(item, itemSchema, `${path}[${idx}]`));
    }
    return [...arr];
  }

  if (schema.type === 'object') {
    const obj = val as Record<string, unknown>;
    if (!schema.properties) {
      return { ...obj };
    }
    return validateObject(
      obj,
      schema.properties,
      schema.required,
      schema.additionalProperties === true,
      path
    );
  }

  return val;
}

function validateObject(
  input: Record<string, unknown>,
  properties: Record<string, JSONSchemaProperty>,
  required: string[] | undefined,
  allowAdditional: boolean,
  parentPath: string
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  const formatPath = (key: string) => (parentPath ? `${parentPath}.${key}` : key);

  for (const [key, propSchema] of Object.entries(properties)) {
    const rawVal = input[key];
    if (rawVal === undefined) {
      if (propSchema.default !== undefined) {
        sanitized[key] = validateValue(
          cloneDefault(propSchema.default),
          propSchema,
          formatPath(key)
        );
      }
      continue;
    }

    sanitized[key] = validateValue(rawVal, propSchema, formatPath(key));
  }

  if (allowAdditional) {
    for (const [key, val] of Object.entries(input)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key) && val !== undefined) {
        sanitized[key] = val;
      }
    }
  }

  for (const reqKey of required ?? []) {
    const val = sanitized[reqKey] !== undefined ? sanitized[reqKey] : input[reqKey];
    if (val === undefined || val === null) {
      throw new Error(`Missing required parameter: "${formatPath(reqKey)}"`);
    }
  }

  return sanitized;
}

export function validateAndSanitize<T>(rawArgs: unknown, schema: JSONSchema): T {
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
  ) {
    throw new Error('Invalid arguments: expected an object');
  }

  const args = (rawArgs ?? {}) as Record<string, unknown>;
  return validateObject(
    args,
    schema.properties,
    schema.required,
    schema.additionalProperties === true,
    ''
  ) as T;
}
