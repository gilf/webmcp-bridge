export type JSONSchemaType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null';

export type JSONSchemaPrimitive = string | number | boolean | null;

export interface JSONSchemaProperty {
  type?: JSONSchemaType | readonly JSONSchemaType[];
  title?: string;
  description?: string;
  enum?: ReadonlyArray<JSONSchemaPrimitive>;
  const?: JSONSchemaPrimitive;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** Supported: email, uri, url, uuid, date, date-time, time, ipv4. Other formats are annotations only. */
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  items?: JSONSchemaProperty;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  properties?: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  /**
   * `true` allows (and deep-copies) undeclared keys, a schema validates them,
   * and `false` or omitted rejects them (or strips them when the bridge uses `unknownArguments: 'strip'`).
   */
  additionalProperties?: boolean | JSONSchemaProperty;
  anyOf?: readonly JSONSchemaProperty[];
  oneOf?: readonly JSONSchemaProperty[];
  allOf?: readonly JSONSchemaProperty[];
  /** Local references only: `#/$defs/<name>` or `#/definitions/<name>`. */
  $ref?: string;
}

export interface JSONSchema {
  type: 'object';
  properties: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean | JSONSchemaProperty;
  title?: string;
  description?: string;
  $schema?: string;
  $defs?: Record<string, JSONSchemaProperty>;
  definitions?: Record<string, JSONSchemaProperty>;
}

export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaV1Issue> };

export interface StandardJSONSchemaV1Options {
  readonly target: 'draft-2020-12' | 'draft-07' | 'openapi-3.0' | (string & {});
  readonly libraryOptions?: Record<string, unknown>;
}

/** Standard JSON Schema converter (`~standard.jsonSchema`) exposed by validator libraries that implement it. */
export interface StandardJSONSchemaV1Converter {
  readonly input: (options: StandardJSONSchemaV1Options) => Record<string, unknown>;
  readonly output?: (options: StandardJSONSchemaV1Options) => Record<string, unknown>;
}

/**
 * Zero-dependency structural interface compatible with Standard Schema v1
 * (Zod, Valibot, ArkType, etc.). When the library also implements Standard JSON
 * Schema (`~standard.jsonSchema`), the tool's `inputSchema` can be omitted.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown
    ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
    readonly jsonSchema?: StandardJSONSchemaV1Converter;
  };
}
