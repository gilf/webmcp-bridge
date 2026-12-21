import { ToolError } from '../core/errors.js';
import type { AnyAgentToolDefinition, StandardSchemaV1 } from '../types/index.js';

/**
 * Serializes the fields that require a native re-registration when they change.
 * Functions (execute, isAvailable, confirmation callbacks, validate) are excluded:
 * live definitions always call the latest version of those instead.
 */
export function toToolMetadataKey(def: AnyAgentToolDefinition): string {
  const confirmation = def.confirmation;
  return JSON.stringify([
    def.name,
    def.description,
    def.riskLevel,
    def.inputSchema ?? null,
    def.outputSchema ?? null,
    def.annotations ?? null,
    def.concurrency ?? null,
    def.timeoutMs ?? null,
    def.rateLimit ?? null,
    def.maxQueueSize ?? null,
    def.validator ? def.validator['~standard'].vendor : null,
    confirmation
      ? [
          typeof confirmation.required === 'function' ? 'fn' : (confirmation.required ?? null),
          typeof confirmation.message === 'function' ? 'fn' : (confirmation.message ?? null),
        ]
      : null,
  ]);
}

/**
 * Wraps a definition snapshot so execution-time behaviour always comes from
 * `getLatest()`, letting adapters skip re-registration when only callbacks change.
 */
export function createLiveToolDefinition(
  snapshot: AnyAgentToolDefinition,
  getLatest: () => AnyAgentToolDefinition | undefined
): AnyAgentToolDefinition {
  const requireLatest = (): AnyAgentToolDefinition => {
    const latest = getLatest();
    if (!latest) {
      throw new ToolError(`Tool "${snapshot.name}" is no longer registered.`, { code: 'unavailable' });
    }
    return latest;
  };

  const confirmation = snapshot.confirmation;
  const live: AnyAgentToolDefinition = {
    ...snapshot,
    isAvailable: () => {
      const latest = getLatest();
      return latest ? (latest.isAvailable ? latest.isAvailable() : true) : false;
    },
    execute: (input, context) => requireLatest().execute(input, context),
  };

  if (snapshot.validator) {
    const snapshotValidator = snapshot.validator;
    const liveValidator: StandardSchemaV1<unknown, Record<string, unknown>> = {
      '~standard': {
        ...snapshotValidator['~standard'],
        validate: (value) =>
          (getLatest()?.validator ?? snapshotValidator)['~standard'].validate(value) as ReturnType<
            StandardSchemaV1<unknown, Record<string, unknown>>['~standard']['validate']
          >,
      },
    };
    live.validator = liveValidator;
  }

  if (confirmation) {
    live.confirmation = {
      required:
        typeof confirmation.required === 'function'
          ? (input) => {
              const required = requireLatest().confirmation?.required;
              return typeof required === 'function' ? required(input) : Boolean(required);
            }
          : confirmation.required,
      message:
        typeof confirmation.message === 'function'
          ? (input) => {
              const message = requireLatest().confirmation?.message;
              return typeof message === 'function' ? message(input) : (message ?? '');
            }
          : confirmation.message,
    };
  }

  return live;
}

/**
 * Framework cleanups run before the next registration. Deferring the unregister
 * lets a same-tick re-registration replace the tool without aborting running calls,
 * while a real unmount still unregisters (and aborts) one microtask later.
 */
export function deferUnregister(unregister: () => void): () => void {
  return () => queueMicrotask(unregister);
}
