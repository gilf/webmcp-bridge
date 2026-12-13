import type {
  AgentToolDefinition,
  AnyAgentToolDefinition,
  ModelContextAPI,
  RegisteredToolInfo,
  ScopedBridgeOptions,
  TargetSpec,
  ToolMiddleware,
  ToolsChangeListener,
} from '../types/index.js';
import type { WebMcpBridge } from './bridge.js';

export class ScopedWebMcpBridge {
  private readonly prefix: string;
  private readonly ownedToolNames = new Set<string>();

  constructor(
    private readonly parent: WebMcpBridge,
    subNamespace: string,
    private readonly options: ScopedBridgeOptions = {}
  ) {
    this.prefix = subNamespace ? `${subNamespace}_` : '';
  }

  public scope(subNamespace: string, options: ScopedBridgeOptions = {}): ScopedWebMcpBridge {
    const combinedSub = subNamespace ? `${this.prefix}${subNamespace}` : this.prefix.slice(0, -1);
    return new ScopedWebMcpBridge(this.parent, combinedSub, {
      concurrency: options.concurrency ?? this.options.concurrency,
      timeoutMs: options.timeoutMs ?? this.options.timeoutMs,
      rateLimit: options.rateLimit ?? this.options.rateLimit,
    });
  }

  public resolveContext(): { api: ModelContextAPI | null; spec: TargetSpec } {
    return this.parent.resolveContext();
  }

  public isSupported(): boolean {
    return this.parent.isSupported();
  }

  public use(middleware: ToolMiddleware): () => void {
    return this.parent.use(middleware);
  }

  public onToolsChange(listener: ToolsChangeListener): () => void {
    return this.parent.onToolsChange((event) => {
      if (!this.isOwnedFullName(event.toolName)) {
        return;
      }
      const scopedTools = this.listTools();
      listener({
        type: event.type,
        toolName: event.toolName,
        tools: scopedTools,
      });
    });
  }

  public register<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>,
    externalSignal?: AbortSignal
  ): () => void {
    const scopedRawName = `${this.prefix}${def.name}`;
    const fullName = this.parent.getFullToolName(scopedRawName);

    if (externalSignal?.aborted) {
      return () => {};
    }

    this.ownedToolNames.add(fullName);

    const parentCleanup = this.parent.register<TInput>(
      {
        ...def,
        name: scopedRawName,
        concurrency: def.concurrency ?? this.options.concurrency,
        timeoutMs: def.timeoutMs ?? this.options.timeoutMs,
        rateLimit: def.rateLimit ?? this.options.rateLimit,
      },
      externalSignal
    );

    return () => {
      parentCleanup();
      if (!this.parent.has(fullName)) {
        this.ownedToolNames.delete(fullName);
      }
    };
  }

  public registerMany(
    defs: ReadonlyArray<AnyAgentToolDefinition>,
    externalSignal?: AbortSignal
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }

    const cleanups = defs.map((def) => this.register(def, externalSignal));
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }

  public listTools(): RegisteredToolInfo[] {
    const results: RegisteredToolInfo[] = [];
    for (const fullName of Array.from(this.ownedToolNames)) {
      const info = this.parent.getTool(fullName);
      if (info) {
        results.push(info);
      } else {
        this.ownedToolNames.delete(fullName);
      }
    }
    return results;
  }

  public getTool(name: string): RegisteredToolInfo | undefined {
    const resolved = this.resolveOwnedFullName(name);
    if (!resolved) {
      return undefined;
    }
    const info = this.parent.getTool(resolved);
    if (!info) {
      this.ownedToolNames.delete(resolved);
    }
    return info;
  }

  public has(name: string): boolean {
    return this.getTool(name) !== undefined;
  }

  public unregister(name: string): void {
    const resolved = this.resolveOwnedFullName(name);
    if (resolved) {
      this.parent.unregister(resolved);
      this.ownedToolNames.delete(resolved);
    }
  }

  public destroy(): void {
    for (const fullName of Array.from(this.ownedToolNames)) {
      this.parent.unregister(fullName);
      this.ownedToolNames.delete(fullName);
    }
  }

  private isOwnedFullName(fullName: string): boolean {
    return this.ownedToolNames.has(fullName);
  }

  private resolveOwnedFullName(name: string): string | undefined {
    if (this.ownedToolNames.has(name)) {
      return name;
    }
    const prefixed = this.parent.getFullToolName(`${this.prefix}${name}`);
    if (this.ownedToolNames.has(prefixed)) {
      return prefixed;
    }
    const directParent = this.parent.getFullToolName(name);
    if (this.ownedToolNames.has(directParent)) {
      return directParent;
    }
    return undefined;
  }
}
