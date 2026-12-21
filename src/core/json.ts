const CIRCULAR = '[Circular]';

/**
 * JSON.stringify that never throws: BigInt becomes a string, true cycles become
 * "[Circular]" (shared non-cyclic references are kept), and `__proto__` keys are dropped.
 */
export function safeJsonStringify(value: unknown, space?: number): string {
  const ancestors: unknown[] = [];
  try {
    return (
      JSON.stringify(
        value,
        function (this: unknown, key: string, val: unknown) {
          if (key === '__proto__') {
            return undefined;
          }
          if (typeof val === 'bigint') {
            return val.toString();
          }
          if (typeof val !== 'object' || val === null) {
            return val;
          }
          while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
            ancestors.pop();
          }
          if (ancestors.includes(val)) {
            return CIRCULAR;
          }
          ancestors.push(val);
          return val;
        },
        space
      ) ?? ''
    );
  } catch {
    try {
      return String(value);
    } catch {
      return '';
    }
  }
}

/** Converts any value into plain JSON data (what an agent can actually receive). */
export function toJsonSafe(value: unknown): unknown {
  const text = safeJsonStringify(value);
  if (text === '') {
    return undefined;
  }
  try {
    return JSON.parse(text, (key, val: unknown) => (key === '__proto__' ? undefined : val));
  } catch {
    return text;
  }
}

/** Deterministic JSON with sorted object keys; used for equality and cache keys. */
export function stableStringify(value: unknown): string {
  return safeJsonStringify(sortKeysDeep(toJsonSafe(value)));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/** Best-effort deep copy; returns the original reference when the value is not cloneable. */
export function cloneSnapshot<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  return value;
}

export function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return value;
  }
  seen.add(value);
  const proto = Object.getPrototypeOf(value) as unknown;
  const freezable = Array.isArray(value) || proto === Object.prototype || proto === null;
  if (!freezable) {
    return value;
  }
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}
