export type ToolRiskLevel = 'read' | 'mutate_low' | 'mutate_high';

export interface JSONSchema {
  type: 'object';
  properties: Record<
    string,
    {
      type: 'string' | 'number' | 'boolean' | 'array' | 'object';
      description?: string;
      enum?: string[];
    }
  >;
  required?: string[];
  additionalProperties?: boolean;
}

export interface AgentToolResult {
  content: Array<{ type: 'text'; text: string }>;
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
  /** Optional runtime predicate (e.g., auth role or active route check) */
  isAvailable?: () => boolean;
  execute: (input: TInput, context: ToolExecutionContext) => Promise<unknown>;
}

export type HitlConfirmationHandler = (request: {
  toolName: string;
  description: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<boolean>;

export interface NativeModelContextTool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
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

declare global {
  interface Document {
    modelContext?: ModelContextAPI;
  }
  interface Navigator {
    modelContext?: ModelContextAPI;
  }
}