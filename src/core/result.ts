import type { AgentToolResult, ToolAnnotations, ToolRiskLevel } from '../types/index.js';

export function deriveAnnotations(
  riskLevel: ToolRiskLevel,
  overrides?: ToolAnnotations
): ToolAnnotations {
  let defaults: ToolAnnotations;
  switch (riskLevel) {
    case 'read':
      defaults = {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      };
      break;
    case 'mutate_low':
      defaults = {
        readOnlyHint: false,
        destructiveHint: false,
      };
      break;
    case 'mutate_high':
      defaults = {
        readOnlyHint: false,
        destructiveHint: true,
        consequentialHint: true,
      };
      break;
  }

  return overrides ? { ...defaults, ...overrides } : defaults;
}

export function isAgentToolResult(value: unknown): value is AgentToolResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.content)) {
    return false;
  }

  for (const key of Object.keys(obj)) {
    if (key !== 'content' && key !== 'isError' && key !== 'structuredContent') {
      return false;
    }
  }

  if (obj.isError !== undefined && typeof obj.isError !== 'boolean') {
    return false;
  }

  if (
    obj.structuredContent !== undefined &&
    (typeof obj.structuredContent !== 'object' ||
      obj.structuredContent === null ||
      Array.isArray(obj.structuredContent))
  ) {
    return false;
  }

  return obj.content.every((block) => {
    if (typeof block !== 'object' || block === null) {
      return false;
    }
    const candidate = block as Record<string, unknown>;
    if (candidate.type === 'text') {
      return typeof candidate.text === 'string';
    }
    if (candidate.type === 'image') {
      return typeof candidate.data === 'string' && typeof candidate.mimeType === 'string';
    }
    if (candidate.type === 'resource') {
      return (
        typeof candidate.resource === 'object' &&
        candidate.resource !== null &&
        typeof (candidate.resource as Record<string, unknown>).uri === 'string'
      );
    }
    return false;
  });
}

export function safeJsonStringify(value: unknown): string {
  try {
    return (
      JSON.stringify(value, (_key, val: unknown) =>
        typeof val === 'bigint' ? val.toString() : val
      ) ?? ''
    );
  } catch {
    const seen = new WeakSet<object>();
    try {
      return (
        JSON.stringify(value, (_key, val: unknown) => {
          if (typeof val === 'bigint') {
            return val.toString();
          }
          if (typeof val === 'object' && val !== null) {
            if (seen.has(val)) {
              return '[Circular]';
            }
            seen.add(val);
          }
          return val;
        }) ?? ''
      );
    } catch {
      return String(value);
    }
  }
}

export function formatToolOutput(output: unknown): AgentToolResult {
  if (isAgentToolResult(output)) {
    return output;
  }

  const text =
    typeof output === 'string'
      ? output
      : output === undefined
        ? ''
        : safeJsonStringify(output);
  const structuredContent =
    typeof output === 'object' && output !== null && !Array.isArray(output)
      ? (output as Record<string, unknown>)
      : undefined;

  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}
