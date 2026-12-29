// Low-frequency topology & resize cache for CompiledKernelGraph.
// Recompiles only when surface dimensions, pipeline identity, or topology/feature key changes;
// steady-state frames reuse the cached immutable graph with zero recompilation.

import type { KernelError, Result } from '../errors.js';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from './builder.js';
import type { CompiledKernelGraph } from './compiled.js';
import type { KernelRenderFeature, KernelRenderPipeline } from './types.js';

export interface KernelGraphCacheStats {
  readonly compilations: number;
  readonly cacheHits: number;
  readonly activeKey: string | undefined;
}

const MAX_CACHED_GRAPHS = 16;

export class KernelGraphCache<Frame> {
  private activePipelineName: string | undefined;
  private activeWidth = 0;
  private activeHeight = 0;
  private activeTopologyKey: string | undefined;
  private cached: CompiledKernelGraph<Frame> | undefined;
  private readonly entries = new Map<string, CompiledKernelGraph<Frame>>();
  private compilations = 0;
  private cacheHits = 0;

  getOrCompile(
    pipeline: KernelRenderPipeline<Frame>,
    features: readonly KernelRenderFeature<Frame>[],
    width: number,
    height: number,
    topologyKey: string,
  ): Result<CompiledKernelGraph<Frame>, KernelError> {
    return this.getOrCompileLazy(
      pipeline.name,
      () => pipeline,
      features,
      width,
      height,
      topologyKey,
    );
  }

  getOrCompileLazy(
    pipelineName: string,
    createPipeline: () => KernelRenderPipeline<Frame>,
    features: readonly KernelRenderFeature<Frame>[],
    width: number,
    height: number,
    topologyKey: string,
  ): Result<CompiledKernelGraph<Frame>, KernelError> {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (
      this.cached !== undefined &&
      this.activeWidth === w &&
      this.activeHeight === h &&
      this.activePipelineName === pipelineName &&
      this.activeTopologyKey === topologyKey
    ) {
      this.cacheHits += 1;
      return ok(this.cached);
    }
    const key = `${pipelineName}|${w}x${h}|${topologyKey}`;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      // Refresh LRU order.
      this.entries.delete(key);
      this.entries.set(key, existing);
      this.activePipelineName = pipelineName;
      this.activeWidth = w;
      this.activeHeight = h;
      this.activeTopologyKey = topologyKey;
      this.cached = existing;
      this.cacheHits += 1;
      return ok(existing);
    }
    const res = compileKernelRenderPipeline(createPipeline(), features, {
      surfaceSize: { width: w, height: h },
    });
    if (!res.ok) return res;
    if (this.entries.size >= MAX_CACHED_GRAPHS) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(key, res.value);
    this.activePipelineName = pipelineName;
    this.activeWidth = w;
    this.activeHeight = h;
    this.activeTopologyKey = topologyKey;
    this.cached = res.value;
    this.compilations += 1;
    return res;
  }

  get current(): CompiledKernelGraph<Frame> | undefined {
    return this.cached;
  }

  stats(): KernelGraphCacheStats {
    return {
      compilations: this.compilations,
      cacheHits: this.cacheHits,
      activeKey:
        this.activePipelineName === undefined
          ? undefined
          : `${this.activePipelineName}|${this.activeWidth}x${this.activeHeight}|${this.activeTopologyKey}`,
    };
  }

  invalidate(): void {
    this.activePipelineName = undefined;
    this.activeWidth = 0;
    this.activeHeight = 0;
    this.activeTopologyKey = undefined;
    this.cached = undefined;
    this.entries.clear();
  }
}
