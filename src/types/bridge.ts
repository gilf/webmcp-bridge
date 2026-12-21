import type { JSONSchema, StandardSchemaV1 } from './schema.js';
import type { AgentToolResult, ModelContextClient, ToolAnnotations } from './webmcp.js';

export type ToolRiskLevel = 'read' | 'mutate_low' | 'mutate_high';

export type ConcurrencyMode = 'parallel' | 'serial' | 'drop' | 'abort-previous';

export type TargetSpec = 'document' | 'navigator' | 'fallback' | 'custom';

/** What to do with argument keys the schema does not declare. */
export type UnknownArgumentsMode = 'reject' | 'strip';

/** `advertise` keeps unavailable tools visible to the agent; `hide` unregisters them natively until available. */
export type AvailabilityMode = 'advertise' | 'hide';

export interface RateLimitConfig {
  /** Maximum number of invocations permitted within `windowMs`. */
  maxCalls: number;
  /** Sliding window duration in milliseconds. */
  windowMs: number;
}

export interface ToolExecutionContext {
  signal: AbortSignal;
  confirmedByHuman: boolean;
  invocationId: string;
  client?: ModelContextClient;
}

export interface ToolConfirmationConfig<TInput = Record<string, unknown>> {
  /** Overrides the bridge `confirmPolicy` for this tool. */
  required?: boolean | ((input: Readonly<TInput>) => boolean);
  /** Human-readable summary shown in the confirmation UI instead of raw JSON. */
  message?: string | ((input: Readonly<TInput>) => string);
}

export interface AgentToolDefinition<TInput = Record<string, unknown>> {
  name: string;
  description: string;
  /** Optional when `validator` implements Standard JSON Schema (`~standard.jsonSchema`). */
  inputSchema?: JSONSchema;
  /** Declares the shape of `structuredContent`; outputs are validated and stripped to it. */
  outputSchema?: JSONSchema;
  riskLevel: ToolRiskLevel;
  /** Optional MCP/WebMCP tool annotations; merged over defaults derived from riskLevel. */
  annotations?: ToolAnnotations;
  /** Optional per-tool concurrency policy; overrides BridgeOptions.concurrency. */
  concurrency?: ConcurrencyMode;
  /** Optional execution timeout in milliseconds; overrides BridgeOptions.timeoutMs. */
  timeoutMs?: number;
  /** Optional per-tool sliding-window rate limit; overrides BridgeOptions.rateLimit. */
  rateLimit?: RateLimitConfig;
  /** Maximum calls waiting in a `serial` queue; overrides BridgeOptions.maxQueueSize. */
  maxQueueSize?: number;
  /** Optional Standard Schema v1 validator (e.g. Zod, Valibot, ArkType). */
  validator?: StandardSchemaV1<unknown, TInput>;
  /** Per-tool human-in-the-loop settings. */
  confirmation?: ToolConfirmationConfig<TInput>;
  /** Optional runtime predicate (e.g., auth role or active route check). */
  isAvailable?: () => boolean;
  execute: (input: TInput, context: ToolExecutionContext) => Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAgentToolDefinition = AgentToolDefinition<any>;

export interface HitlConfirmationRequest {
  toolName: string;
  description: string;
  /** Frozen: the exact input that will execute if approved. */
  input: Readonly<Record<string, unknown>>;
  /** Tool-provided human-readable summary, when defined. */
  message?: string;
  riskLevel: ToolRiskLevel;
  annotations: ToolAnnotations;
  invocationId: string;
  signal: AbortSignal;
}

export type HitlConfirmationHandler = (request: HitlConfirmationRequest) => Promise<boolean>;

export type ConfirmPolicy =
  | 'mutate_high'
  | 'all_mutations'
  | 'always'
  | 'never'
  | ((def: AnyAgentToolDefinition, input: Readonly<Record<string, unknown>>) => boolean);

export type AuditStatus =
  | 'success'
  | 'error'
  | 'invalid'
  | 'unavailable'
  | 'blocked'
  | 'rejected'
  | 'aborted'
  | 'timeout'
  | 'rate_limited'
  | 'dropped';

export interface AuditLogEntry {
  timestamp: string;
  invocationId: string;
  tool: string;
  targetSpec: TargetSpec;
  riskLevel: ToolRiskLevel;
  status: AuditStatus;
  durationMs: number;
  confirmedByHuman: boolean;
  /** Machine-readable error code for non-success statuses. */
  errorCode?: string;
  /** Full internal error message; never redacted (audit sinks are app-owned). */
  errorMessage?: string;
  /** Present only when `BridgeOptions.auditInput` is enabled. */
  input?: unknown;
  /** True when a timed-out or superseded execution settled after its result was returned. */
  late?: boolean;
}

export interface BridgeErrorContext {
  source:
    | 'auditLog'
    | 'toolsChange'
    | 'isAvailable'
    | 'execute'
    | 'outputSchema'
    | 'native'
    | 'auditInput';
  toolName?: string;
  invocationId?: string;
}

export interface ScopedBridgeOptions {
  concurrency?: ConcurrencyMode;
  timeoutMs?: number;
  rateLimit?: RateLimitConfig;
  maxQueueSize?: number;
}

/** Frozen: middleware can observe and wrap execution, but cannot change what the human approved. */
export interface ToolMiddlewareContext {
  readonly toolName: string;
  readonly rawName: string;
  readonly scopePath: readonly string[];
  readonly invocationId: string;
  readonly definition: AnyAgentToolDefinition;
  readonly input: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly confirmedByHuman: boolean;
  readonly spec: TargetSpec;
}

export type ToolMiddleware = (
  ctx: ToolMiddlewareContext,
  next: () => Promise<AgentToolResult>
) => Promise<AgentToolResult>;

export type ToolGuardContext = Omit<ToolMiddlewareContext, 'confirmedByHuman'>;

/**
 * Runs after validation and before human confirmation. Return `false` or a
 * message string (or throw) to block the call without prompting the user.
 */
export type ToolGuard = (
  ctx: ToolGuardContext
) => boolean | string | void | Promise<boolean | string | void>;

export interface RegisteredToolInfo {
  name: string;
  rawName: string;
  scopePath: readonly string[];
  description: string;
  riskLevel: ToolRiskLevel;
  inputSchema: JSONSchema;
  outputSchema?: JSONSchema;
  annotations: ToolAnnotations;
  concurrency: ConcurrencyMode;
  timeoutMs?: number;
  rateLimit?: RateLimitConfig;
  maxQueueSize?: number;
  available: boolean;
  /** Whether the tool is currently registered with the browser's model context. */
  exposed: boolean;
}

export interface ToolsChangeEvent {
  type: 'registered' | 'unregistered' | 'updated';
  toolName: string;
  tools: RegisteredToolInfo[];
}

export type ToolsChangeListener = (event: ToolsChangeEvent) => void;
