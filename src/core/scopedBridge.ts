import type {
  AgentToolDefinition,
  AnyAgentToolDefinition,
  ModelContextAPI,
  RegisteredToolInfo,
  ScopedBridgeOptions,
  TargetSpec,
  ToolGuard,
  ToolMiddleware,
  ToolsChangeListener,
} from '../types/index.js';
import type { WebMcpBridge } from './bridge.js';

export class ScopedWebMcpBridge {
  public readonly path: readonly string[];
  private readonly ownedToolNames = new Set<string>();
  private readonly disposers = new Set<() => void>();

  constructor(
    private readonly parent: WebMcpBridge,
    subNamespace: string | readonly string[],
    private readonly options: ScopedBridgeOptions = {}
  ) {
    const parts = typeof subNamespace === 'string' ? [subNamespace] : [...subNamespace];
    this.path = parts.filter((part) => part !== '');
  }

  public scope(subNamespace: string, options: ScopedBridgeOptions = {}): ScopedWebMcpBridge {
    return new ScopedWebMcpBridge(this.parent, [...this.path, subNamespace], {
      concurrency: options.concurrency ?? this.options.concurrency,
      timeoutMs: options.timeoutMs ?? this.options.timeoutMs,
      rateLimit: options.rateLimit ?? this.options.rateLimit,
      maxQueueSize: options.maxQueueSize ?? this.options.maxQueueSize,
    });
  }

  public resolveContext(): { api: ModelContextAPI | null; spec: TargetSpec } {
    return this.parent.resolveContext();
  }

  public isSupported(): boolean {
    return this.parent.isSupported();
  }

  /** Middleware that only runs for tools registered in this scope (or its child scopes). */
  public use(middleware: ToolMiddleware): () => void {
    return this.track(
      this.parent.use((ctx, next) =>
        this.containsScopePath(ctx.scopePath) ? middleware(ctx, next) : next()
      )
    );
  }

  /** Guard that only runs for tools registered in this scope (or its child scopes). */
  public guard(guard: ToolGuard): () => void {
    return this.track(
      this.parent.guard((ctx) => (this.containsScopePath(ctx.scopePath) ? guard(ctx) : undefined))
    );
  }

  public onToolsChange(listener: ToolsChangeListener): () => void {
    return this.track(
      this.parent.onToolsChange((event) => {
        if (!this.ownedToolNames.has(event.toolName)) {
          return;
        }
        listener({
          type: event.type,
          toolName: event.toolName,
          tools: this.listTools(),
        });
      })
    );
  }

  public register<TInput extends Record<string, unknown>>(
    def: AgentToolDefinition<TInput>,
    externalSignal?: AbortSignal
  ): () => void {
    if (externalSignal?.aborted) {
      return () => {};
    }
    const fullName = this.parent.getFullToolName([...this.path, def.name].join('_'));
    const scopedDef: AgentToolDefinition<TInput> = {
      ...def,
      concurrency: def.concurrency ?? this.options.concurrency,
      timeoutMs: def.timeoutMs ?? this.options.timeoutMs,
      rateLimit: def.rateLimit ?? this.options.rateLimit,
      maxQueueSize: def.maxQueueSize ?? this.options.maxQueueSize,
    };

    this.ownedToolNames.add(fullName);
    let parentCleanup: () => void;
    try {
      parentCleanup = this.parent.registerWithOrigin(scopedDef, externalSignal, {
        scopePath: this.path,
        owner: this,
      });
    } catch (err) {
      if (!this.parent.isOwnedBy(fullName, this)) {
        this.ownedToolNames.delete(fullName);
      }
      throw err;
    }

    return () => {
      parentCleanup();
      if (!this.parent.isOwnedBy(fullName, this)) {
        this.ownedToolNames.delete(fullName);
      }
    };
  }

  public registerMany(
    defs: ReadonlyArray<AnyAgentToolDefinition>,
    externalSignal?: AbortSignal
  ): () => void {
    return this.parent.registerAll(defs, (def) => this.register(def, externalSignal), externalSignal);
  }

  public listTools(): RegisteredToolInfo[] {
    const results: RegisteredToolInfo[] = [];
    for (const fullName of Array.from(this.ownedToolNames)) {
      const info = this.parent.isOwnedBy(fullName, this) ? this.parent.getTool(fullName) : undefined;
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
    return resolved ? this.parent.getTool(resolved) : undefined;
  }

  public has(name: string): boolean {
    return this.getTool(name) !== undefined;
  }

  public unregister(name: string): void {
    const resolved = this.resolveOwnedFullName(name);
    if (resolved) {
      this.parent.unregisterOwned(resolved, this);
      this.ownedToolNames.delete(resolved);
    }
  }

  /** Unregisters this scope's tools and removes its middleware, guards and listeners. */
  public destroy(): void {
    for (const fullName of Array.from(this.ownedToolNames)) {
      this.parent.unregisterOwned(fullName, this);
      this.ownedToolNames.delete(fullName);
    }
    for (const dispose of Array.from(this.disposers)) {
      dispose();
    }
    this.disposers.clear();
  }

  private track(dispose: () => void): () => void {
    const tracked = () => {
      this.disposers.delete(tracked);
      dispose();
    };
    this.disposers.add(tracked);
    return tracked;
  }

  private containsScopePath(scopePath: readonly string[]): boolean {
    return (
      scopePath.length >= this.path.length && this.path.every((part, idx) => scopePath[idx] === part)
    );
  }

  private resolveOwnedFullName(name: string): string | undefined {
    const candidates = [
      name,
      this.parent.getFullToolName([...this.path, name].join('_')),
      this.parent.getFullToolName(name),
    ];
    return candidates.find(
      (candidate) => this.ownedToolNames.has(candidate) && this.parent.isOwnedBy(candidate, this)
    );
  }
}
