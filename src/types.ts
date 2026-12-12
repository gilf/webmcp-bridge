export type ToolRiskLevel = 'read' | 'mutate_low' | 'mutate_high';

export type ConcurrencyMode = 'parallel' | 'serial' | 'drop' | 'abort-previous';

export type TargetSpec = 'document' | 'navigator' | 'fallback' | 'custom';

export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';

export interface JSONSchemaProperty {
  type: JSONSchemaType;
  description?: string;
  enum?: ReadonlyArray<string | number | boolean>;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  items?: JSONSchemaProperty;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, JSONSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface JSONSchema {
  type: 'object';
  properties: Record<string, JSONSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolAnnotations {
  /** If true, the tool does not modify any state and only reads data. */
  readOnlyHint?: boolean;
  /** If true, the tool may perform destructive or irreversible updates. */
  destructiveHint?: boolean;
  /** If true, calling the tool repeatedly with the same arguments has no additional effect. */
  idempotentHint?: boolean;
  /** If true, the tool may interact with external entities outside the local app. */
  openWorldHint?: boolean;
  /** WebMCP hint indicating significant, real-world, or non-reversible consequences. */
  consequentialHint?: boolean;
}

export type AgentToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string } };

export interface AgentToolResult {
  content: AgentToolContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ToolExecutionContext {
  signal: AbortSignal;
  confirmedByHuman: boolean;
}

export interface AgentToolDefinition<TInput = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  riskLevel: ToolRiskLevel;
  /** Optional MCP/WebMCP tool annotations; merged over defaults derived from riskLevel. */
  annotations?: ToolAnnotations;
  /** Optional per-tool concurrency policy; overrides BridgeOptions.concurrency. */
  concurrency?: ConcurrencyMode;
  /** Optional runtime predicate (e.g., auth role or active route check). */
  isAvailable?: () => boolean;
  execute: (input: TInput, context: ToolExecutionContext) => Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAgentToolDefinition = AgentToolDefinition<any>;

export interface HitlConfirmationRequest {
  toolName: string;
  description: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}

export type HitlConfirmationHandler = (
  request: HitlConfirmationRequest
) => Promise<boolean>;

export interface AuditLogEntry {
  timestamp: string;
  tool: string;
  targetSpec: TargetSpec;
  riskLevel: ToolRiskLevel;
  status: 'success' | 'rejected' | 'aborted' | 'error';
  durationMs: number;
}

export interface ToolMiddlewareContext {
  toolName: string;
  rawName: string;
  definition: AnyAgentToolDefinition;
  input: Record<string, unknown>;
  signal: AbortSignal;
  confirmedByHuman: boolean;
  spec: TargetSpec;
}

export type ToolMiddleware = (
  ctx: ToolMiddlewareContext,
  next: () => Promise<AgentToolResult>
) => Promise<AgentToolResult>;

export interface RegisteredToolInfo {
  name: string;
  rawName: string;
  description: string;
  riskLevel: ToolRiskLevel;
  inputSchema: JSONSchema;
  annotations: ToolAnnotations;
  concurrency: ConcurrencyMode;
  available: boolean;
}

export interface ToolsChangeEvent {
  type: 'registered' | 'unregistered';
  toolName: string;
  tools: RegisteredToolInfo[];
}

export type ToolsChangeListener = (event: ToolsChangeEvent) => void;

export interface NativeModelContextTool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  annotations?: ToolAnnotations;
  execute: (
    args: Record<string, unknown>,
    client?: { signal?: AbortSignal }
  ) => Promise<AgentToolResult>;
}

export interface NativeRegisterOptions {
  signal?: AbortSignal;
}

export interface ModelContextAPI {
  registerTool: (
    tool: NativeModelContextTool,
    options?: NativeRegisterOptions
  ) => { unregister?: () => void } | void;
  unregisterTool?: (name: string) => void;
}
