import type {
  AnyAgentToolDefinition,
  ConfirmPolicy,
  HitlConfirmationHandler,
  HitlConfirmationRequest,
} from '../types/index.js';
import { stableStringify } from './json.js';

export interface SessionConfirmOptions {
  /**
   * What an approval covers. `'tool+input'` (default) re-prompts when arguments change;
   * `'tool'` approves every future call of the tool. Ignored when `keyFn` is set.
   */
  granularity?: 'tool+input' | 'tool';
  keyFn?: (request: HitlConfirmationRequest) => string;
  /** Approvals expire after this many milliseconds (default: never). */
  ttlMs?: number;
}

export interface SessionConfirmHandler extends HitlConfirmationHandler {
  /** Clears cached approval for a specific key, or all cached approvals when omitted. */
  clear(key?: string): void;
  /** Returns whether a key has already been approved (and not expired) in this session. */
  isApproved(key: string): boolean;
  /** Returns the cache key a request maps to. */
  keyFor(request: HitlConfirmationRequest): string;
}

/**
 * Wraps a `HitlConfirmationHandler` so approved decisions are remembered for the
 * current session. Declined decisions are never cached, and concurrent identical
 * requests share a single prompt.
 */
export function createSessionConfirmHandler(
  handler: HitlConfirmationHandler,
  options: SessionConfirmOptions = {}
): SessionConfirmHandler {
  const approvedUntil = new Map<string, number>();
  const pending = new Map<string, Promise<boolean>>();
  const granularity = options.granularity ?? 'tool+input';
  const keyFn =
    options.keyFn ??
    ((req: HitlConfirmationRequest) =>
      granularity === 'tool' ? req.toolName : `${req.toolName}\u0000${stableStringify(req.input)}`);

  const isApproved = (key: string): boolean => {
    const expiry = approvedUntil.get(key);
    if (expiry === undefined) {
      return false;
    }
    if (expiry <= Date.now()) {
      approvedUntil.delete(key);
      return false;
    }
    return true;
  };

  const wrapped = (async (request: HitlConfirmationRequest): Promise<boolean> => {
    const key = keyFn(request);
    if (isApproved(key)) {
      return true;
    }
    const inFlight = pending.get(key);
    if (inFlight) {
      return inFlight;
    }
    const prompt = (async () => {
      try {
        const approved = await handler(request);
        if (approved) {
          approvedUntil.set(key, options.ttlMs !== undefined ? Date.now() + options.ttlMs : Infinity);
        }
        return approved;
      } finally {
        pending.delete(key);
      }
    })();
    pending.set(key, prompt);
    return prompt;
  }) as SessionConfirmHandler;

  wrapped.clear = (key?: string) => {
    if (key === undefined) {
      approvedUntil.clear();
    } else {
      approvedUntil.delete(key);
    }
  };
  wrapped.isApproved = isApproved;
  wrapped.keyFor = keyFn;

  return wrapped;
}

export function requiresConfirmation(
  policy: ConfirmPolicy,
  def: AnyAgentToolDefinition,
  input: Readonly<Record<string, unknown>>
): boolean {
  const perTool = def.confirmation?.required;
  if (perTool !== undefined) {
    return typeof perTool === 'function' ? perTool(input) : perTool;
  }
  if (typeof policy === 'function') {
    return policy(def, input);
  }
  switch (policy) {
    case 'never':
      return false;
    case 'always':
      return true;
    case 'all_mutations':
      return def.riskLevel === 'mutate_low' || def.riskLevel === 'mutate_high';
    case 'mutate_high':
    default:
      return def.riskLevel === 'mutate_high';
  }
}

export function getConfirmationMessage(
  def: AnyAgentToolDefinition,
  input: Readonly<Record<string, unknown>>
): string | undefined {
  const message = def.confirmation?.message;
  return typeof message === 'function' ? message(input) : message;
}
