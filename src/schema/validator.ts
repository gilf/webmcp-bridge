import { ToolError } from '../core/errors.js';
import { stableStringify } from '../core/json.js';
import type {
  JSONSchema,
  JSONSchemaProperty,
  JSONSchemaType,
  UnknownArgumentsMode,
} from '../types/index.js';

export interface ValidateOptions {
  /** Default `'reject'`: undeclared keys fail validation instead of being silently dropped. */
  unknownArguments?: UnknownArgumentsMode;
}

interface ValidationContext {
  root: JSONSchema;
  mode: UnknownArgumentsMode;
}

type RuntimeType = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'unsupported';

const FORBIDDEN_KEY = '__proto__';
const MAX_DEPTH = 64;
const MAX_REF_HOPS = 32;
const VALID_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
]);

const FORMAT_CHECKS: Record<string, (value: string) => boolean> = {
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  uri: (v) => isAbsoluteUrl(v),
  url: (v) => isAbsoluteUrl(v),
  uuid: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && isRealDate(v),
  'date-time': (v) =>
    /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(v) &&
    !Number.isNaN(Date.parse(v)),
  time: (v) => /^\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})?$/.test(v),
  ipv4: (v) =>
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(v),
};

const regexCache = new Map<string, RegExp>();

function isAbsoluteUrl(value: string): boolean {
  if (typeof URL !== 'function') {
    return /^[a-z][a-z0-9+.-]*:/i.test(value);
  }
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isRealDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function invalid(message: string): ToolError {
  return new ToolError(message, { code: 'invalid_arguments' });
}

function formatPath(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function compilePattern(pattern: string): RegExp {
  const cached = regexCache.get(pattern);
  if (cached) {
    return cached;
  }
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, 'u');
  } catch {
    try {
      regex = new RegExp(pattern);
    } catch {
      throw new Error(`"${pattern}" is not a valid regular expression`);
    }
  }
  regexCache.set(pattern, regex);
  return regex;
}

function getRuntimeType(value: unknown): RuntimeType {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return typeof value as RuntimeType;
    case 'object':
      return 'object';
    default:
      return 'unsupported';
  }
}

function getAllowedTypes(node: JSONSchemaProperty): readonly JSONSchemaType[] | undefined {
  if (node.type === undefined) {
    return undefined;
  }
  return typeof node.type === 'string' ? [node.type] : node.type;
}

function matchesType(value: unknown, actual: RuntimeType, allowed: readonly JSONSchemaType[]) {
  return allowed.some(
    (type) =>
      type === actual || (type === 'integer' && actual === 'number' && Number.isInteger(value))
  );
}

function resolveRef(node: JSONSchemaProperty, root: JSONSchema): JSONSchemaProperty {
  let current = node;
  for (let hops = 0; current.$ref !== undefined; hops++) {
    if (hops >= MAX_REF_HOPS) {
      throw new Error(`$ref chain too deep at "${current.$ref}"`);
    }
    const { $ref, ...siblings } = current;
    current = { ...lookupRef($ref, root), ...siblings };
  }
  return current;
}

function lookupRef(ref: string, root: JSONSchema): JSONSchemaProperty {
  const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  const name = match?.[2]?.replace(/~1/g, '/').replace(/~0/g, '~');
  const container = match?.[1] === '$defs' ? root.$defs : root.definitions;
  const target = name !== undefined && container && hasOwn(container, name) ? container[name] : undefined;
  if (!target) {
    throw new Error(`unresolvable $ref "${ref}" (only local #/$defs and #/definitions are supported)`);
  }
  return target;
}

function mergeSchemas(base: JSONSchemaProperty, extra: JSONSchemaProperty): JSONSchemaProperty {
  const merged: JSONSchemaProperty = { ...base, ...extra };
  if (base.properties || extra.properties) {
    merged.properties = { ...base.properties, ...extra.properties };
  }
  if (base.required || extra.required) {
    merged.required = [...new Set([...(base.required ?? []), ...(extra.required ?? [])])];
  }
  return merged;
}

function normalizeNode(node: JSONSchemaProperty, root: JSONSchema): JSONSchemaProperty {
  const resolved = resolveRef(node, root);
  if (!resolved.allOf) {
    return resolved;
  }
  const { allOf, ...rest } = resolved;
  return allOf.reduce<JSONSchemaProperty>(
    (acc, branch) => mergeSchemas(acc, normalizeNode(branch, root)),
    rest
  );
}

function validateUnion(
  value: unknown,
  node: JSONSchemaProperty,
  path: string,
  ctx: ValidationContext,
  depth: number
): unknown {
  const { anyOf, oneOf, ...base } = node;
  const branches = (oneOf ?? anyOf) as readonly JSONSchemaProperty[];
  const errors: string[] = [];
  const matches: unknown[] = [];

  for (const branch of branches) {
    try {
      matches.push(validateNode(value, mergeSchemas(base, normalizeNode(branch, ctx.root)), path, ctx, depth));
      if (!oneOf) {
        break;
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (oneOf && matches.length > 1) {
    throw invalid(`Invalid value for "${path}": matches more than one allowed schema (oneOf)`);
  }
  if (matches.length === 0) {
    throw invalid(
      `Invalid value for "${path}": does not match any allowed schema (${errors.slice(0, 3).join(' | ')})`
    );
  }
  return matches[0];
}

function cloneJsonValue(value: unknown, path: string, depth: number): unknown {
  if (depth > MAX_DEPTH) {
    throw invalid(`Invalid value for "${path}": nesting is too deep`);
  }
  const actual = getRuntimeType(value);
  if (actual === 'unsupported') {
    throw invalid(`Invalid value for "${path}": unsupported type ${typeof value}`);
  }
  if (actual === 'number' && !Number.isFinite(value)) {
    throw invalid(`Invalid number for "${path}": value must be a finite number`);
  }
  if (actual === 'array') {
    return (value as unknown[]).map((item, idx) => cloneJsonValue(item, `${path}[${idx}]`, depth + 1));
  }
  if (actual === 'object') {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value as object)) {
      if (key === FORBIDDEN_KEY) {
        throw invalid(`Forbidden parameter name "${formatPath(path, key)}"`);
      }
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        copy[key] = cloneJsonValue(item, formatPath(path, key), depth + 1);
      }
    }
    return copy;
  }
  return value;
}

function validateNode(
  value: unknown,
  rawNode: JSONSchemaProperty,
  path: string,
  ctx: ValidationContext,
  depth: number
): unknown {
  if (depth > MAX_DEPTH) {
    throw invalid(`Invalid value for "${path}": nesting is too deep`);
  }
  const node = normalizeNode(rawNode, ctx.root);
  if (node.anyOf || node.oneOf) {
    return validateUnion(value, node, path, ctx, depth);
  }

  const actual = getRuntimeType(value);
  if (actual === 'unsupported') {
    throw invalid(`Invalid type for "${path}": unsupported type ${typeof value}`);
  }
  if (actual === 'number' && !Number.isFinite(value)) {
    throw invalid(`Invalid number for "${path}": value must be a finite number`);
  }

  const allowed = getAllowedTypes(node);
  if (allowed && !matchesType(value, actual, allowed)) {
    const got = actual === 'number' ? String(value) : actual;
    throw invalid(`Invalid type for "${path}": expected ${allowed.join(' | ')}, got ${got}`);
  }
  if (node.const !== undefined && stableStringify(value) !== stableStringify(node.const)) {
    throw invalid(`Invalid value for "${path}": must be ${JSON.stringify(node.const)}`);
  }
  if (node.enum && !node.enum.some((option) => option === value)) {
    throw invalid(`Invalid value for "${path}": must be one of ${node.enum.map(String).join(', ')}`);
  }

  switch (actual) {
    case 'string':
      return validateString(value as string, node, path);
    case 'number':
      return validateNumber(value as number, node, path);
    case 'array':
      return validateArray(value as unknown[], node, path, ctx, depth);
    case 'object':
      return validateObject(value as Record<string, unknown>, node, path, ctx, depth);
    default:
      return value;
  }
}

function validateString(str: string, node: JSONSchemaProperty, path: string): string {
  const length = node.minLength !== undefined || node.maxLength !== undefined ? [...str].length : 0;
  if (node.minLength !== undefined && length < node.minLength) {
    throw invalid(`Invalid value for "${path}": length must be at least ${node.minLength}`);
  }
  if (node.maxLength !== undefined && length > node.maxLength) {
    throw invalid(`Invalid value for "${path}": length must be at most ${node.maxLength}`);
  }
  if (node.pattern !== undefined && !compilePattern(node.pattern).test(str)) {
    throw invalid(`Invalid value for "${path}": must match pattern ${node.pattern}`);
  }
  const formatCheck = node.format !== undefined ? FORMAT_CHECKS[node.format] : undefined;
  if (formatCheck && !formatCheck(str)) {
    throw invalid(`Invalid value for "${path}": must be a valid ${node.format}`);
  }
  return str;
}

function validateNumber(num: number, node: JSONSchemaProperty, path: string): number {
  if (node.minimum !== undefined && num < node.minimum) {
    throw invalid(`Invalid value for "${path}": must be at least ${node.minimum}`);
  }
  if (node.maximum !== undefined && num > node.maximum) {
    throw invalid(`Invalid value for "${path}": must be at most ${node.maximum}`);
  }
  if (typeof node.exclusiveMinimum === 'number' && num <= node.exclusiveMinimum) {
    throw invalid(`Invalid value for "${path}": must be greater than ${node.exclusiveMinimum}`);
  }
  if (typeof node.exclusiveMaximum === 'number' && num >= node.exclusiveMaximum) {
    throw invalid(`Invalid value for "${path}": must be less than ${node.exclusiveMaximum}`);
  }
  if (node.multipleOf !== undefined && node.multipleOf > 0) {
    const quotient = num / node.multipleOf;
    if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
      throw invalid(`Invalid value for "${path}": must be a multiple of ${node.multipleOf}`);
    }
  }
  return num;
}

function validateArray(
  arr: unknown[],
  node: JSONSchemaProperty,
  path: string,
  ctx: ValidationContext,
  depth: number
): unknown[] {
  if (node.minItems !== undefined && arr.length < node.minItems) {
    throw invalid(`Invalid value for "${path}": must contain at least ${node.minItems} item(s)`);
  }
  if (node.maxItems !== undefined && arr.length > node.maxItems) {
    throw invalid(`Invalid value for "${path}": must contain at most ${node.maxItems} item(s)`);
  }
  const itemSchema = node.items;
  const items = arr.map((item, idx) =>
    itemSchema
      ? validateNode(item, itemSchema, `${path}[${idx}]`, ctx, depth + 1)
      : cloneJsonValue(item, `${path}[${idx}]`, depth + 1)
  );
  if (node.uniqueItems) {
    const seen = new Set<string>();
    for (const item of items) {
      const key = stableStringify(item);
      if (seen.has(key)) {
        throw invalid(`Invalid value for "${path}": items must be unique`);
      }
      seen.add(key);
    }
  }
  return items;
}

function validateObject(
  input: Record<string, unknown>,
  node: JSONSchemaProperty,
  path: string,
  ctx: ValidationContext,
  depth: number
): Record<string, unknown> {
  if (hasOwn(input, FORBIDDEN_KEY)) {
    throw invalid(`Forbidden parameter name "${formatPath(path, FORBIDDEN_KEY)}"`);
  }
  const { properties, additionalProperties } = node;
  if (!properties && additionalProperties === undefined) {
    return cloneJsonValue(input, path, depth) as Record<string, unknown>;
  }

  const declared = properties ?? {};
  const sanitized: Record<string, unknown> = {};

  for (const [key, propSchema] of Object.entries(declared)) {
    const raw = hasOwn(input, key) ? input[key] : undefined;
    if (raw === undefined) {
      const defaultValue = normalizeNode(propSchema, ctx.root).default;
      if (defaultValue !== undefined) {
        sanitized[key] = validateNode(
          cloneJsonValue(defaultValue, formatPath(path, key), depth + 1),
          propSchema,
          formatPath(path, key),
          ctx,
          depth + 1
        );
      }
      continue;
    }
    sanitized[key] = validateNode(raw, propSchema, formatPath(path, key), ctx, depth + 1);
  }

  const unknownKeys: string[] = [];
  for (const key of Object.keys(input)) {
    const val = input[key];
    if (hasOwn(declared, key) || val === undefined) {
      continue;
    }
    if (additionalProperties === true) {
      sanitized[key] = cloneJsonValue(val, formatPath(path, key), depth + 1);
    } else if (typeof additionalProperties === 'object') {
      sanitized[key] = validateNode(val, additionalProperties, formatPath(path, key), ctx, depth + 1);
    } else if (ctx.mode === 'reject') {
      unknownKeys.push(formatPath(path, key));
    }
  }

  if (unknownKeys.length > 0) {
    const allowedKeys = Object.keys(declared).map((k) => `"${k}"`).join(', ') || 'none';
    throw invalid(
      `Unknown parameter(s) ${unknownKeys.map((k) => `"${k}"`).join(', ')}. Allowed parameters${path ? ` of "${path}"` : ''}: ${allowedKeys}`
    );
  }

  for (const reqKey of node.required ?? []) {
    if (!hasOwn(sanitized, reqKey)) {
      throw invalid(`Missing required parameter: "${formatPath(path, reqKey)}"`);
    }
  }

  return sanitized;
}

function walkSchema(node: JSONSchemaProperty, root: JSONSchema, path: string): void {
  if (node.type !== undefined) {
    const types = typeof node.type === 'string' ? [node.type] : node.type;
    for (const type of types) {
      if (!VALID_TYPES.has(type)) {
        throw new Error(`unknown type "${String(type)}" at "${path || '<root>'}"`);
      }
    }
  }
  if (node.pattern !== undefined) {
    compilePattern(node.pattern);
  }
  if (node.$ref !== undefined) {
    lookupRef(node.$ref, root);
  }
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    if (key === FORBIDDEN_KEY) {
      throw new Error(`property name "${FORBIDDEN_KEY}" is not allowed`);
    }
    walkSchema(child, root, formatPath(path, key));
  }
  if (node.items) {
    walkSchema(node.items, root, `${path}[]`);
  }
  if (typeof node.additionalProperties === 'object') {
    walkSchema(node.additionalProperties, root, `${path}{}`);
  }
  for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) {
    walkSchema(branch, root, path);
  }
}

/** Throws a descriptive error when a schema uses unsupported or broken constructs. */
export function assertValidSchema(schema: JSONSchema): void {
  if (typeof schema !== 'object' || schema === null || schema.type !== 'object') {
    throw new Error('the root schema must be { type: "object" }');
  }
  walkSchema(schema, schema, '');
  for (const defs of [schema.$defs, schema.definitions]) {
    for (const [name, def] of Object.entries(defs ?? {})) {
      walkSchema(def, schema, `#/${name}`);
    }
  }
}

export function validateAndSanitize<T>(
  rawArgs: unknown,
  schema: JSONSchema,
  options: ValidateOptions = {}
): T {
  if (
    rawArgs !== undefined &&
    (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
  ) {
    throw invalid('Invalid arguments: expected an object');
  }
  const ctx: ValidationContext = { root: schema, mode: options.unknownArguments ?? 'reject' };
  const rootNode: JSONSchemaProperty = { ...schema, properties: schema.properties ?? {} };
  return validateNode(rawArgs ?? {}, rootNode, '', ctx, 0) as T;
}
