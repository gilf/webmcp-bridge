import type { AgentToolResult, ToolAnnotations, ToolRiskLevel } from '../types/index.js';
import { safeJsonStringify, toJsonSafe } from './json.js';

export { safeJsonStringify };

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

function toStructuredContent(value: unknown): Record<string, unknown> | undefined {
  const safe = toJsonSafe(value);
  return typeof safe === 'object' && safe !== null && !Array.isArray(safe)
    ? (safe as Record<string, unknown>)
    : undefined;
}

/**
 * Normalizes any `execute` return value into a JSON-serializable AgentToolResult:
 * structuredContent is always plain JSON data (no BigInt, functions, class
 * instances or live object references).
 */
export function formatToolOutput(output: unknown): AgentToolResult {
  if (isAgentToolResult(output)) {
    const result: AgentToolResult = { content: toJsonSafe(output.content) as AgentToolResult['content'] };
    if (output.isError !== undefined) {
      result.isError = output.isError;
    }
    const structuredContent =
      output.structuredContent !== undefined ? toStructuredContent(output.structuredContent) : undefined;
    if (structuredContent) {
      result.structuredContent = structuredContent;
    }
    return result;
  }

  const text =
    typeof output === 'string' ? output : output === undefined ? '' : safeJsonStringify(output);
  const structuredContent =
    typeof output === 'object' && output !== null && !Array.isArray(output)
      ? toStructuredContent(output)
      : undefined;

  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] };
}

export function errorResult(message: string): AgentToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
