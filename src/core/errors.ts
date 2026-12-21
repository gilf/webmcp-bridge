export type ToolErrorCode =
  | 'invalid_arguments'
  | 'invalid_output'
  | 'unavailable'
  | 'blocked'
  | 'declined'
  | 'rate_limited'
  | 'dropped'
  | 'timeout'
  | 'aborted'
  | 'failed'
  | (string & {});

export interface ToolErrorOptions {
  code?: ToolErrorCode;
  cause?: unknown;
}

/**
 * An error whose message is safe to show to the agent. Messages of any other
 * error thrown by `execute` are redacted unless `exposeErrorMessages` is enabled.
 */
export class ToolError extends Error {
  public readonly code: ToolErrorCode;

  constructor(message: string, options: ToolErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ToolError';
    this.code = options.code ?? 'failed';
  }
}

export function isToolError(error: unknown): error is ToolError {
  return error instanceof ToolError;
}
