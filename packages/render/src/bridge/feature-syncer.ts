/**
 * Opt-in ECS FeatureSyncer contract & registry (Stage 4 · Zero-Polling Architecture).
 *
 * Replaces unconditional serial polling of ~10 specialized subsystems inside `EcsSceneSource.sync()`:
 * - A specialized feature (Water, Cloud, Terrain, Morph, Reflection, Decals, VFX, etc.) registers
 *   a `FeatureSyncer` with an O(1) `hasComponents(world)` gate.
 * - Worlds without those components pay ZERO registration, ZERO imports (tree-shakable),
 *   and ZERO per-frame polling overhead.
 */

export interface EcsFeatureSyncContext<TWorld = unknown> {
  readonly world: TWorld;
  readonly frameIndex: number;
  readonly elapsedSeconds: number;
  readonly deltaSeconds: number;
}

export interface EcsFeatureSyncer<TWorld = unknown> {
  readonly id: string;
  /** Deterministic execution order (lower runs first). */
  readonly order: number;
  /** Cheap O(1) archetype/component-count check; returning false skips `sync` completely. */
  readonly hasComponents?: ((world: TWorld) => boolean) | undefined;
  sync(ctx: EcsFeatureSyncContext<TWorld>): void;
  readonly dispose?: (() => void) | undefined;
}

export class EcsFeatureSyncRegistry<TWorld = unknown> {
  private readonly syncers: EcsFeatureSyncer<TWorld>[] = [];
  private sorted = true;

  register(syncer: EcsFeatureSyncer<TWorld>): this {
    const idx = this.syncers.findIndex((s) => s.id === syncer.id);
    if (idx >= 0) {
      this.syncers[idx] = syncer;
    } else {
      this.syncers.push(syncer);
    }
    this.sorted = false;
    return this;
  }

  unregister(id: string): boolean {
    const idx = this.syncers.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    const [removed] = this.syncers.splice(idx, 1);
    removed?.dispose?.();
    return true;
  }

  get size(): number {
    return this.syncers.length;
  }

  /**
   * Executes only registered syncers whose `hasComponents(world)` gate is true.
   * Returns the number of syncers actually invoked this frame.
   */
  syncFrame(ctx: EcsFeatureSyncContext<TWorld>): number {
    if (!this.sorted) {
      this.syncers.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      this.sorted = true;
    }
    let active = 0;
    for (const s of this.syncers) {
      if (s.hasComponents && !s.hasComponents(ctx.world)) continue;
      s.sync(ctx);
      active += 1;
    }
    return active;
  }

  dispose(): void {
    for (const s of this.syncers) {
      s.dispose?.();
    }
    this.syncers.length = 0;
    this.sorted = true;
  }
}

/**
 * Built-in opt-in Water FeatureSyncer factory (stays built-in inside `@forgeax/engine-render`
 * with zero per-frame polling overhead when a world has no water components).
 */
export function createBuiltinWaterFeatureSyncer<TWorld>(
  hasWaterComponents: (world: TWorld) => boolean,
  onSync: (ctx: EcsFeatureSyncContext<TWorld>) => void,
  onDispose?: () => void,
): EcsFeatureSyncer<TWorld> {
  return {
    id: 'builtin-water',
    order: 400,
    hasComponents: hasWaterComponents,
    sync: onSync,
    dispose: onDispose,
  };
}

/**
 * Built-in opt-in Cloud FeatureSyncer factory (stays built-in inside `@forgeax/engine-render`
 * with zero per-frame polling overhead when a world has no volumetric cloud components).
 */
export function createBuiltinCloudFeatureSyncer<TWorld>(
  hasCloudComponents: (world: TWorld) => boolean,
  onSync: (ctx: EcsFeatureSyncContext<TWorld>) => void,
  onDispose?: () => void,
): EcsFeatureSyncer<TWorld> {
  return {
    id: 'builtin-cloud',
    order: 450,
    hasComponents: hasCloudComponents,
    sync: onSync,
    dispose: onDispose,
  };
}
