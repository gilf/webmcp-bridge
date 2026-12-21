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

/** The agent-side client object the browser passes as the second `execute` argument. */
export interface ModelContextClient {
  signal?: AbortSignal;
  /** WebMCP: pauses the agent while the page interacts with the user. */
  requestUserInteraction?: <T>(callback: () => Promise<T>) => Promise<T>;
}

export interface NativeModelContextTool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  outputSchema?: JSONSchema;
  annotations?: ToolAnnotations;
  execute: (args: Record<string, unknown>, client?: ModelContextClient) => Promise<AgentToolResult>;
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
