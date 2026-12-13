import type {
  AnyAgentToolDefinition,
  ConfirmPolicy,
  HitlConfirmationHandler,
  HitlConfirmationRequest,
} from '../types/index.js';

export interface SessionConfirmHandler extends HitlConfirmationHandler {
  /** Clears cached approval for a specific key, or all cached approvals when omitted. */
  clear(key?: string): void;
  /** Returns whether a key has already been approved in this session. */
  isApproved(key: string): boolean;
}

/**
 * Wraps a `HitlConfirmationHandler` so approved decisions are remembered for the
 * current session (declined decisions are never cached).
 */
export function createSessionConfirmHandler(
  handler: HitlConfirmationHandler,
  options: { keyFn?: (request: HitlConfirmationRequest) => string } = {}
): SessionConfirmHandler {
  const approvedKeys = new Set<string>();
  const keyFn = options.keyFn ?? ((req: HitlConfirmationRequest) => req.toolName);

  const wrapped = (async (request: HitlConfirmationRequest): Promise<boolean> => {
    const key = keyFn(request);
    if (approvedKeys.has(key)) {
      return true;
    }
    const approved = await handler(request);
    if (approved) {
      approvedKeys.add(key);
    }
    return approved;
  }) as SessionConfirmHandler;

  wrapped.clear = (key?: string) => {
    if (key === undefined) {
      approvedKeys.clear();
    } else {
      approvedKeys.delete(key);
    }
  };

  wrapped.isApproved = (key: string) => approvedKeys.has(key);

  return wrapped;
}

export function requiresConfirmation(
  policy: ConfirmPolicy,
  def: AnyAgentToolDefinition,
  input: Record<string, unknown>
): boolean {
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
