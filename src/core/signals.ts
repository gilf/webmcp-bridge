export function isAbortError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return true;
  }
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

export function getErrorMessage(err: unknown, signal: AbortSignal): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string' && err.length > 0) {
    return err;
  }
  if (signal.aborted) {
    if (signal.reason instanceof Error) {
      return signal.reason.message;
    }
    if (typeof signal.reason === 'string' && signal.reason.length > 0) {
      return signal.reason;
    }
    return 'Tool execution aborted';
  }
  return 'Unknown execution error';
}

export function waitForTurn(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Tool execution aborted', 'AbortError')
    );
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Tool execution aborted', 'AbortError')
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    prev.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
    );
  });
}

export function createTimeoutSignal(
  timeoutMs: number,
  toolName: string
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(`Tool "${toolName}" timed out after ${timeoutMs}ms`, 'TimeoutError')
    );
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

export function combineSignals(signals: AbortSignal[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any(signals), cleanup: () => {} };
  }

  const combined = new AbortController();
  for (const sig of signals) {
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

  for (const sig of signals) {
    const handler = () => {
      cleanup();
      combined.abort(sig.reason);
    };
    listeners.push({ sig, handler });
    sig.addEventListener('abort', handler, { once: true });
  }

  return { signal: combined.signal, cleanup };
}
