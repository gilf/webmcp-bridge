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

export type InferJSONSchemaProperty<T> = T extends { readonly enum: readonly (infer E)[] }
  ? E
  : T extends { readonly type: 'string' }
    ? string
    : T extends { readonly type: 'number' | 'integer' }
      ? number
      : T extends { readonly type: 'boolean' }
        ? boolean
        : T extends { readonly type: 'array'; readonly items: infer I }
          ? Array<InferJSONSchemaProperty<I>>
          : T extends { readonly type: 'array' }
            ? unknown[]
            : T extends {
                  readonly type: 'object';
                  readonly properties: infer P extends Record<string, unknown>;
                }
              ? InferObjectFromProperties<
                  P,
                  T extends { readonly required: infer R } ? RequiredKeyUnion<R> : never
                >
              : T extends { readonly type: 'object' }
                ? Record<string, unknown>
                : unknown;

export type InferJSONSchema<TSchema extends JSONSchema> = InferObjectFromProperties<
  TSchema['properties'],
  TSchema extends { readonly required: infer R } ? RequiredKeyUnion<R> : never
>;

/**
 * Defines a WebMCP tool with automatic TypeScript input inference either from a
 * Standard Schema v1 `validator` (Zod, Valibot, ArkType, etc.) or directly from
 * `inputSchema` (including required keys, defaults, enums, arrays, and nested objects).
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

export function formatStandardSchemaIssues(
  issues: ReadonlyArray<StandardSchemaV1Issue>
): string {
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
