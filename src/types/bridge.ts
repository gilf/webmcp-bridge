import type { JSONSchema, StandardSchemaV1 } from './schema.js';
import type { AgentToolResult, ToolAnnotations } from './webmcp.js';

export type ToolRiskLevel = 'read' | 'mutate_low' | 'mutate_high';

export type ConcurrencyMode = 'parallel' | 'serial' | 'drop' | 'abort-previous';

export type TargetSpec = 'document' | 'navigator' | 'fallback' | 'custom';

export interface RateLimitConfig {
  /** Maximum number of invocations permitted within `windowMs`. */
  maxCalls: number;
  /** Sliding window duration in milliseconds. */
  windowMs: number;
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
  /** Optional execution timeout in milliseconds; overrides BridgeOptions.timeoutMs. */
  timeoutMs?: number;
  /** Optional per-tool sliding-window rate limit; overrides BridgeOptions.rateLimit. */
  rateLimit?: RateLimitConfig;
  /** Optional Standard Schema v1 validator (e.g. Zod, Valibot, ArkType). */
  validator?: StandardSchemaV1<unknown, TInput>;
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

export type ConfirmPolicy =
  | 'mutate_high'
  | 'all_mutations'
  | 'always'
  | 'never'
  | ((def: AnyAgentToolDefinition, input: Record<string, unknown>) => boolean);

export interface AuditLogEntry {
  timestamp: string;
  tool: string;
  targetSpec: TargetSpec;
  riskLevel: ToolRiskLevel;
  status: 'success' | 'rejected' | 'aborted' | 'rate_limited' | 'error';
  durationMs: number;
}

export interface BridgeErrorContext {
  source: 'auditLog' | 'toolsChange';
  toolName?: string;
}

export interface ScopedBridgeOptions {
  concurrency?: ConcurrencyMode;
  timeoutMs?: number;
  rateLimit?: RateLimitConfig;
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
  timeoutMs?: number;
  rateLimit?: RateLimitConfig;
  available: boolean;
}

export interface ToolsChangeEvent {
  type: 'registered' | 'unregistered';
  toolName: string;
  tools: RegisteredToolInfo[];
}

export type ToolsChangeListener = (event: ToolsChangeEvent) => void;
