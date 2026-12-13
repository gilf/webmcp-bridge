import type { ReactiveController, ReactiveControllerHost } from 'lit';
import type { AgentToolDefinition, AnyAgentToolDefinition } from '../types/index.js';
import type { WebMcpBridge } from '../core/bridge.js';

export type { AnyAgentToolDefinition };

export class WebMcpController implements ReactiveController {
  private readonly defs = new Set<AnyAgentToolDefinition>();
  private readonly cleanups = new Map<AnyAgentToolDefinition, () => void>();
  private connected = false;
  private connectionController: AbortController | null = null;

  constructor(
    host: ReactiveControllerHost,
    private readonly bridge: WebMcpBridge,
    initialTools: ReadonlyArray<AnyAgentToolDefinition> = []
  ) {
    for (const def of initialTools) {
      this.defs.add(def);
    }
    host.addController(this);
  }

  public add<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>
  ): () => void {
    this.defs.add(def);

    if (this.connected && !this.cleanups.has(def)) {
      const cleanup = this.bridge.register(def, this.connectionController?.signal);
      this.cleanups.set(def, cleanup);
    }

    return () => {
      this.defs.delete(def);
      const cleanup = this.cleanups.get(def);
      if (cleanup) {
        this.cleanups.delete(def);
        cleanup();
      }
    };
  }

  public addMany(defs: ReadonlyArray<AnyAgentToolDefinition>): () => void {
    const removers = defs.map((def) => this.add(def));
    return () => {
      for (const remove of removers) {
        remove();
      }
    };
  }

  public hostConnected(): void {
    if (this.connected) {
      return;
    }
    this.connected = true;
    this.connectionController = new AbortController();

    for (const def of this.defs) {
      if (!this.cleanups.has(def)) {
        const cleanup = this.bridge.register(def, this.connectionController.signal);
        this.cleanups.set(def, cleanup);
      }
    }
  }

  public hostDisconnected(): void {
    this.connected = false;
    this.connectionController?.abort(new DOMException('Host disconnected', 'AbortError'));
    this.connectionController = null;

    for (const cleanup of this.cleanups.values()) {
      cleanup();
    }
    this.cleanups.clear();
  }

  public clear(): void {
    for (const cleanup of this.cleanups.values()) {
      cleanup();
    }
    this.cleanups.clear();
    this.defs.clear();
  }
}
