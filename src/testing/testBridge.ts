import { WebMcpBridge, type BridgeOptions } from '../core/bridge.js';
import type {
  AgentToolResult,
  AuditLogEntry,
  HitlConfirmationHandler,
  HitlConfirmationRequest,
  ModelContextClient,
} from '../types/index.js';
import { createMockModelContext, type MockModelContext } from './mockModelContext.js';

export interface TestBridgeOptions extends Omit<BridgeOptions, 'modelContext'> {
  /**
   * When set (and `onConfirmRequired` is omitted), automatically approves (`true`)
   * or declines (`false`) HITL confirmation requests while recording them.
   */
  autoConfirm?: boolean;
}

export interface TestBridgeHarness {
  bridge: WebMcpBridge;
  mockContext: MockModelContext;
  auditLogs: AuditLogEntry[];
  confirmations: HitlConfirmationRequest[];
  invoke(
    name: string,
    args?: unknown,
    client?: ModelContextClient
  ): Promise<AgentToolResult>;
  reset(): void;
  cleanup(): void;
}

export function createTestBridge(options: TestBridgeOptions = {}): TestBridgeHarness {
  const { autoConfirm, onAuditLog, onConfirmRequired, ...rest } = options;
  const mockContext = createMockModelContext();
  const auditLogs: AuditLogEntry[] = [];
  const confirmations: HitlConfirmationRequest[] = [];
  const prefix = rest.namespace ? `${rest.namespace}_` : '';

  const wrappedConfirm: HitlConfirmationHandler | undefined = onConfirmRequired
    ? async (req) => {
        confirmations.push(req);
        return onConfirmRequired(req);
      }
    : autoConfirm !== undefined
      ? async (req) => {
          confirmations.push(req);
          return autoConfirm;
        }
      : undefined;

  const bridge = new WebMcpBridge({
    ...rest,
    modelContext: mockContext,
    onConfirmRequired: wrappedConfirm,
    onAuditLog: (entry) => {
      auditLogs.push(entry);
      onAuditLog?.(entry);
    },
  });

  return {
    bridge,
    mockContext,
    auditLogs,
    confirmations,
    invoke(name, args, client) {
      const resolvedName =
        mockContext.hasTool(name) || !prefix ? name : `${prefix}${name}`;
      return mockContext.invoke(resolvedName, args, client);
    },
    reset() {
      auditLogs.length = 0;
      confirmations.length = 0;
    },
    cleanup() {
      bridge.destroy();
      mockContext.clear();
    },
  };
}
