import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import type { FrameSubmitReceipt, RenderKernelExecutionTarget } from '../contract.js';
import type { KernelError, Result } from '../errors.js';
import type { KernelGraphCache } from '../graph/cache.js';
import type { CompiledKernelGraph } from '../graph/compiled.js';
import type { KernelRenderFeature, KernelRenderPipeline } from '../graph/types.js';
import { createDeferredKernelPipeline } from './deferred.js';
import { createDesktopForwardKernelPipeline } from './desktop-forward.js';
import type { RenderPathFeature, RenderPathKernelGraphSink, RenderPathKind } from './index.js';
import { createMobile1PassForwardKernelPipeline } from './mobile-1pass-forward.js';
import type { KernelStandardPipelineRuntimeDeps } from './stages/targets.js';

/**
 * Selects the canonical RenderPath pipeline path (`Mobile1PassForward`, `DesktopForward`, or `Deferred`)
 * from an immutable graph topology without a monolithic renderer state machine.
 */
export function selectRenderPathKind(topology: KernelStandardGraphTopology): RenderPathKind {
  if (topology.directTargetOutput === true) return 'mobile-1pass-forward';
  if (topology.deferredPath === true) return 'deferred';
  return 'desktop-forward';
}

export function renderPathNameForKind(kind: RenderPathKind): string {
  switch (kind) {
    case 'mobile-1pass-forward':
      return 'forgeax::render-path-mobile-1pass-forward';
    case 'deferred':
      return 'forgeax::render-path-deferred';
    case 'desktop-forward':
      return 'forgeax::render-path-desktop-forward';
  }
}

/**
 * Constructs the real GPU `KernelRenderPipeline` for the selected RenderPath main pipeline.
 */
export function createRenderPathPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraRenderPathFeatures?: readonly RenderPathFeature<RenderPathKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const kind = selectRenderPathKind(topology);
  switch (kind) {
    case 'mobile-1pass-forward':
      return createMobile1PassForwardKernelPipeline(topology, deps, extraRenderPathFeatures);
    case 'deferred':
      return createDeferredKernelPipeline(topology, deps, extraRenderPathFeatures);
    case 'desktop-forward':
      return createDesktopForwardKernelPipeline(topology, deps, extraRenderPathFeatures);
  }
}

export interface ExecuteRenderPathFrameInput {
  readonly target: RenderKernelExecutionTarget;
  readonly graphCache: KernelGraphCache<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly topologyKey: string;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly frame: KernelStandardPipelineFrame;
  readonly width: number;
  readonly height: number;
  readonly deps?: KernelStandardPipelineRuntimeDeps;
  readonly extraRenderPathFeatures?: readonly RenderPathFeature<RenderPathKernelGraphSink>[];
}

export function compileOrReuseRenderPathGraph(
  graphCache: KernelGraphCache<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  topologyKey: string,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  width: number,
  height: number,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraRenderPathFeatures?: readonly RenderPathFeature<RenderPathKernelGraphSink>[],
): Result<CompiledKernelGraph<KernelStandardPipelineFrame>, KernelError> {
  const kind = selectRenderPathKind(topology);
  return graphCache.getOrCompileLazy(
    renderPathNameForKind(kind),
    () => createRenderPathPipeline(topology, deps, extraRenderPathFeatures),
    features,
    width,
    height,
    topologyKey,
  );
}

/**
 * Compiles (on topology/resize change) and executes one RenderPath frame directly onto `kernel-wgpu`
 * (`RenderKernelExecutionTarget`) with stateless microsecond bytecode recording.
 */
export function executeRenderPathFrame(
  input: ExecuteRenderPathFrameInput,
): Result<FrameSubmitReceipt, KernelError> {
  const graphRes = compileOrReuseRenderPathGraph(
    input.graphCache,
    input.topology,
    input.topologyKey,
    input.features,
    input.width,
    input.height,
    input.deps,
    input.extraRenderPathFeatures,
  );
  if (!graphRes.ok) return graphRes;
  return graphRes.value.execute(input.target, input.frame);
}
