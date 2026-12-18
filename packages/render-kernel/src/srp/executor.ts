import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import type { FrameSubmitReceipt, RenderKernelExecutionTarget } from '../contract.js';
import type { KernelError, Result } from '../errors.js';
import type { KernelGraphCache } from '../graph/cache.js';
import type { CompiledKernelGraph } from '../graph/compiled.js';
import type { KernelRenderFeature, KernelRenderPipeline } from '../graph/types.js';
import { createDeferredKernelPipeline } from './deferred.js';
import { createDesktopForwardKernelPipeline } from './desktop-forward.js';
import type { SrpKernelGraphSink, SrpPipelineKind, SrpRenderFeature } from './index.js';
import { createMobile1PassForwardKernelPipeline } from './mobile-1pass-forward.js';
import type { KernelStandardPipelineRuntimeDeps } from './stages/targets.js';

/**
 * Selects the canonical SRP pipeline path (`Mobile1PassForward`, `DesktopForward`, or `Deferred`)
 * from an immutable graph topology without a monolithic renderer state machine.
 */
export function selectSrpPipelineKind(topology: KernelStandardGraphTopology): SrpPipelineKind {
  if (topology.directTargetOutput === true) return 'mobile-1pass-forward';
  if (topology.deferredPath === true) return 'deferred';
  return 'desktop-forward';
}

export function srpPipelineNameForKind(kind: SrpPipelineKind): string {
  switch (kind) {
    case 'mobile-1pass-forward':
      return 'forgeax::srp-mobile-1pass-forward';
    case 'deferred':
      return 'forgeax::srp-deferred';
    case 'desktop-forward':
      return 'forgeax::srp-desktop-forward';
  }
}

/**
 * Constructs the real GPU `KernelRenderPipeline` for the selected SRP main pipeline.
 */
export function createSrpKernelPipeline(
  topology: KernelStandardGraphTopology,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[],
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  const kind = selectSrpPipelineKind(topology);
  switch (kind) {
    case 'mobile-1pass-forward':
      return createMobile1PassForwardKernelPipeline(topology, deps, extraSrpFeatures);
    case 'deferred':
      return createDeferredKernelPipeline(topology, deps, extraSrpFeatures);
    case 'desktop-forward':
      return createDesktopForwardKernelPipeline(topology, deps, extraSrpFeatures);
  }
}

export interface ExecuteSrpKernelFrameInput {
  readonly target: RenderKernelExecutionTarget;
  readonly graphCache: KernelGraphCache<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly topologyKey: string;
  readonly features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly frame: KernelStandardPipelineFrame;
  readonly width: number;
  readonly height: number;
  readonly deps?: KernelStandardPipelineRuntimeDeps;
  readonly extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[];
}

export function compileOrReuseSrpKernelGraph(
  graphCache: KernelGraphCache<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  topologyKey: string,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  width: number,
  height: number,
  deps?: KernelStandardPipelineRuntimeDeps,
  extraSrpFeatures?: readonly SrpRenderFeature<SrpKernelGraphSink>[],
): Result<CompiledKernelGraph<KernelStandardPipelineFrame>, KernelError> {
  const kind = selectSrpPipelineKind(topology);
  return graphCache.getOrCompileLazy(
    srpPipelineNameForKind(kind),
    () => createSrpKernelPipeline(topology, deps, extraSrpFeatures),
    features,
    width,
    height,
    topologyKey,
  );
}

/**
 * Compiles (on topology/resize change) and executes one SRP frame directly onto `kernel-wgpu`
 * (`RenderKernelExecutionTarget`) with stateless microsecond bytecode recording.
 */
export function executeSrpKernelFrame(
  input: ExecuteSrpKernelFrameInput,
): Result<FrameSubmitReceipt, KernelError> {
  const graphRes = compileOrReuseSrpKernelGraph(
    input.graphCache,
    input.topology,
    input.topologyKey,
    input.features,
    input.width,
    input.height,
    input.deps,
    input.extraSrpFeatures,
  );
  if (!graphRes.ok) return graphRes;
  return graphRes.value.execute(input.target, input.frame);
}
