import type {
  AgentToolDefinition,
  AnyAgentToolDefinition,
  JSONSchema,
  StandardSchemaV1,
  StandardSchemaV1Issue,
} from '../types/index.js';

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type RequiredKeyUnion<TRequired> = TRequired extends readonly (infer K extends string)[]
  ? K
  : never;

type KeysWithDefault<P extends Record<string, unknown>> = {
  [K in keyof P]: P[K] extends { readonly default: unknown } ? K : never;
}[keyof P];

type InferObjectFromProperties<
  P extends Record<string, unknown>,
  TRequired extends PropertyKey,
> = keyof P extends never
  ? Record<string, unknown>
  : Simplify<
      {
        [K in keyof P & (TRequired | KeysWithDefault<P>)]: InferJSONSchemaProperty<P[K]>;
      } & {
        [K in Exclude<keyof P, TRequired | KeysWithDefault<P>>]?: InferJSONSchemaProperty<P[K]>;
      }
    >;

type InferByTypeName<TName, T> = TName extends 'string'
  ? string
  : TName extends 'number' | 'integer'
    ? number
    : TName extends 'boolean'
      ? boolean
      : TName extends 'null'
        ? null
        : TName extends 'array'
          ? T extends { readonly items: infer I }
            ? Array<InferJSONSchemaProperty<I>>
            : unknown[]
          : TName extends 'object'
            ? T extends { readonly properties: infer P extends Record<string, unknown> }
              ? InferObjectFromProperties<
                  P,
                  T extends { readonly required: infer R } ? RequiredKeyUnion<R> : never
                >
              : Record<string, unknown>
            : unknown;

export type InferJSONSchemaProperty<T> = T extends { readonly const: infer C }
  ? C
  : T extends { readonly enum: readonly (infer E)[] }
    ? E
    : T extends { readonly anyOf: readonly (infer A)[] }
      ? InferJSONSchemaProperty<A>
      : T extends { readonly oneOf: readonly (infer A)[] }
        ? InferJSONSchemaProperty<A>
        : T extends { readonly type: infer TType }
          ? TType extends readonly (infer U)[]
            ? InferByTypeName<U, T>
            : InferByTypeName<TType, T>
          : unknown;

export type InferJSONSchema<TSchema extends JSONSchema> = InferObjectFromProperties<
  TSchema['properties'],
  TSchema extends { readonly required: infer R } ? RequiredKeyUnion<R> : never
>;

/**
 * Defines a WebMCP tool with automatic TypeScript input inference either from a
 * Standard Schema v1 `validator` (Zod, Valibot, ArkType, etc.) or directly from
 * `inputSchema` (required keys, defaults, enums, const, nullable types, unions,
 * arrays, and nested objects). With a validator that implements Standard JSON
 * Schema, `inputSchema` may be omitted and is derived automatically.
 */
export function defineTool<TOutput extends Record<string, unknown>>(
  def: Omit<AgentToolDefinition<TOutput>, 'validator'> & {
    validator: StandardSchemaV1<unknown, TOutput>;
  }
): AgentToolDefinition<TOutput>;
export function defineTool<const TSchema extends JSONSchema>(
  def: Omit<AgentToolDefinition<InferJSONSchema<TSchema>>, 'inputSchema' | 'validator'> & {
    inputSchema: TSchema;
  }
): AgentToolDefinition<InferJSONSchema<TSchema>>;
export function defineTool(def: AnyAgentToolDefinition): AnyAgentToolDefinition {
  return def;
}

const JSON_SCHEMA_TARGETS = ['draft-2020-12', 'draft-07'] as const;

/**
 * Returns the tool's JSON Schema: the explicit `inputSchema`, or one derived from
 * a Standard JSON Schema validator. Throws when neither is available.
 */
export function resolveInputSchema(def: AnyAgentToolDefinition): JSONSchema {
  if (def.inputSchema) {
    return def.inputSchema;
  }
  const converter = def.validator?.['~standard'].jsonSchema;
  if (!converter) {
    throw new Error(
      `Tool "${def.name}" needs an inputSchema, or a validator that implements Standard JSON Schema (~standard.jsonSchema).`
    );
  }
  let lastError: unknown;
  for (const target of JSON_SCHEMA_TARGETS) {
    try {
      const { $schema: _ignored, ...schema } = converter.input({ target });
      if (schema.type !== 'object') {
        throw new Error('the validator must describe an object');
      }
      return { ...schema, properties: (schema.properties ?? {}) as JSONSchema['properties'] } as JSONSchema;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Tool "${def.name}": could not derive inputSchema from validator (${lastError instanceof Error ? lastError.message : String(lastError)}).`
  );
}

export function formatStandardSchemaIssues(issues: ReadonlyArray<StandardSchemaV1Issue>): string {
  return issues
    .map((issue) => {
      if (!issue.path || issue.path.length === 0) {
        return issue.message;
      }
      const pathStr = issue.path
        .map((segment) =>
          typeof segment === 'object' && segment !== null && 'key' in segment
            ? String(segment.key)
            : String(segment)
        )
        .join('.');
      return `${pathStr}: ${issue.message}`;
    })
    .join('; ');
}
