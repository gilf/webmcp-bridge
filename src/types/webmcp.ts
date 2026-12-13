import type { JSONSchema } from './schema.js';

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
