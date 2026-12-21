export function abortReasonToError(signal: AbortSignal, fallback = 'Tool execution aborted'): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException(
    typeof reason === 'string' && reason.length > 0 ? reason : fallback,
    'AbortError'
  );
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw abortReasonToError(signal);
  }
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return true;
  }
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

export function getErrorMessage(err: unknown, signal?: AbortSignal): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string' && err.length > 0) {
    return err;
  }
  if (signal?.aborted) {
    return abortReasonToError(signal).message;
  }
  return 'Unknown execution error';
}

/** Settles with `promise`, or rejects as soon as `signal` aborts, whichever happens first. */
export function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReasonToError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonToError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/** Waits for `prev` to settle (either way), unless `signal` aborts first. */
export function waitForTurn(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  return raceWithSignal(
    prev.then(
      () => undefined,
      () => undefined
    ),
    signal
  );
}

export function createTimeoutSignal(
  timeoutMs: number,
  message: string
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(message, 'TimeoutError'));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

export function combineSignals(signals: ReadonlyArray<AbortSignal | undefined | null>): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const present = signals.filter((sig): sig is AbortSignal => sig !== undefined && sig !== null);
  if (present.length === 1) {
    return { signal: present[0] as AbortSignal, cleanup: () => {} };
  }
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(present), cleanup: () => {} };
  }

  const combined = new AbortController();
  for (const sig of present) {
    if (sig.aborted) {
      combined.abort(sig.reason);
      return { signal: combined.signal, cleanup: () => {} };
    }
  }

  const listeners: Array<{ sig: AbortSignal; handler: () => void }> = [];
  const cleanup = () => {
    for (const { sig, handler } of listeners) {
      sig.removeEventListener('abort', handler);
    }
    listeners.length = 0;
  };

  for (const sig of present) {
    const handler = () => {
      cleanup();
      combined.abort(sig.reason);
    };
    listeners.push({ sig, handler });
    sig.addEventListener('abort', handler, { once: true });
  }

  return { signal: combined.signal, cleanup };
}
