import type {
  CompiledRenderGraph,
  RenderGraphFrame,
  RenderGraphPassExecution,
  RenderGraphPassInstrumentation,
} from '@forgeax/engine-render-graph';
import {
  compiledRenderGraphGeneration,
  compiledRenderGraphPassDeclarations,
} from '@forgeax/engine-render-graph';
import {
  type RhiCanvasContext,
  RhiError,
  type Texture,
  type TextureView,
} from '@forgeax/engine-rhi';
import { getOrInit } from '../assembly/bgl-helpers';
import { forwardDirectOutputActive } from '../pipeline/standard-profile';
import type { RenderGraphExecutionPhase, RenderGraphPassProfilePhase } from '../render-contract';
import type { ViewLights } from '../world/render-lights';
import { RenderSubmission, renderSubmission } from '../world/render-world';
import { recordContext } from '../world/view-record-context';
import {
  createPassTimingInstrumentation,
  type RenderGraphPassCpuScopeFactory,
} from './gpu-pass-timing/instrumentation';
import type { GpuPassTimingCapture } from './gpu-pass-timing/session';
import {
  configurePipelineSurface,
  type PipelineState,
  type RenderSystemInternals,
} from './render-context';
import { surfaceTextureView } from './surface-views';
import { hasShadowPipelineDemand } from './view-pipeline-demand';

/** The stable Render owner dimension for a compiled graph: a view entity or the primary owner. */
export function graphExecutionProfileOwner(internals: RenderSystemInternals): string {
  const viewEntity = internals.viewEntity;
  return viewEntity === undefined ? 'primary' : `view-${viewEntity}`;
}

/** Exact CPU phase key matching one executable graph pass and its GPU timing identity. */
export function graphExecutionProfilePhase(input: {
  readonly owner: string;
  readonly pass: Pick<RenderGraphPassExecution, 'name' | 'kind' | 'profileName'>;
}): RenderGraphPassProfilePhase {
  return `record/graph-execute/pass/${input.owner}/${input.pass.kind}/${JSON.stringify(input.pass.profileName ?? input.pass.name)}`;
}

type GraphPassRoster = {
  readonly passes: readonly (Pick<RenderGraphPassExecution, 'name' | 'kind'> & {
    readonly rasterBatch?: readonly string[] | undefined;
    readonly nativeProfilePasses?:
      | readonly Pick<RenderGraphPassExecution, 'name' | 'kind' | 'profileName'>[]
      | undefined;
  })[];
};
type PassPhaseNames = Map<string, Map<string, RenderGraphPassProfilePhase>>;
const graphPassPhaseNames = new WeakMap<object, Map<string, PassPhaseNames>>();
const MAX_RENDER_PASS_CPU_IDENTITIES = 2048;

type RecordProfileContext = RenderSystemInternals & { readonly root?: RenderSystemInternals };

/** Finalize one receipt using only this collector and its same-frame GPU execution fact. */
export function finalizeRenderPassCpuIdentityCapture(input: {
  readonly identityCapture: RenderSystemInternals['renderPassCpuIdentityCapture'];
  readonly passTimingCapture?:
    | Pick<GpuPassTimingCapture, 'frameId' | 'nextExecutionIndex'>
    | undefined;
  readonly receiptFrameId: number;
}): void {
  const { identityCapture, passTimingCapture, receiptFrameId } = input;
  if (identityCapture === undefined) return;
  if (!identityCapture.instrumentationAccepted) identityCapture.complete = false;
  if (
    passTimingCapture?.frameId === receiptFrameId &&
    passTimingCapture.nextExecutionIndex !== identityCapture.entries.length
  )
    identityCapture.complete = false;
}

function recordProfileContext(internals: RenderSystemInternals) {
  const record = recordContext(internals) as RecordProfileContext;
  const root = record.root ?? internals.viewContext?.root ?? internals;
  return {
    root,
    world: record.renderWorld ?? root.renderWorld ?? internals.renderWorld,
    identityCapture:
      root.renderPassCpuIdentityCapture ??
      record.renderPassCpuIdentityCapture ??
      internals.renderPassCpuIdentityCapture,
  };
}

/** Read only the session pinned to this recording's RenderSubmission. */
function pinnedRenderProfileSession(
  world: RenderSystemInternals['renderWorld'],
): import('@forgeax/engine-profiler').RecorderSession | undefined {
  if (world === undefined || !world.hasResource(RenderSubmission)) return undefined;
  const submission = renderSubmission(world);
  return submission.profileSessionPinned ? submission.profileSession : undefined;
}

/** Avoid even constructing an instrumentation object on the ordinary graph path. */
export function renderGraphPassInstrumentationActive(internals: RenderSystemInternals): boolean {
  const { root, identityCapture } = recordProfileContext(internals);
  return (
    internals.gpuPassTimingCapture !== undefined ||
    root.gpuPassTimingCapture !== undefined ||
    identityCapture !== undefined
  );
}

/** Stable pass names are prepared from the immutable graph before timed execution starts. */
export function graphExecutionProfilePhases(
  graph: Pick<CompiledRenderGraph<RenderGraphFrame>, 'inspect'> | GraphPassRoster,
  owner: string,
): readonly RenderGraphPassProfilePhase[] {
  let compiled: Pick<CompiledRenderGraph<RenderGraphFrame>, 'inspect'> | undefined;
  let passes: GraphPassRoster['passes'];
  if ('inspect' in graph) {
    compiled = graph;
    passes = compiledRenderGraphPassDeclarations(graph);
  } else {
    compiled = undefined;
    passes = graph.passes;
  }
  const names = new Set<RenderGraphPassProfilePhase>();
  for (const pass of passes) {
    if (pass.kind === 'subgraph') {
      for (const native of pass.nativeProfilePasses ?? [])
        names.add(graphExecutionProfilePhase({ owner, pass: native }));
      continue;
    }
    const physical =
      pass.rasterBatch === undefined
        ? pass
        : { name: pass.rasterBatch.join(' + '), kind: pass.kind };
    names.add(
      compiled === undefined
        ? graphExecutionProfilePhase({ owner, pass: physical })
        : cachedGraphPassPhase(compiled, owner, physical),
    );
  }
  return Object.freeze([...names]);
}

/** Shared/composition graphs carry no view identity; a view inherits, a capture supplies its face. */
export function graphPassTimingViewId(input: {
  readonly owner?: string;
  readonly requested?: number;
  readonly inherited?: number;
}): number | undefined {
  if (input.owner === 'shared' || input.owner === 'composition') return undefined;
  if (input.owner === 'capture') return input.requested;
  return input.requested ?? input.inherited;
}

function cachedGraphPassPhase(
  graph: object,
  owner: string,
  pass: Pick<RenderGraphPassExecution, 'name' | 'kind'>,
): RenderGraphPassProfilePhase {
  let owners = graphPassPhaseNames.get(graph);
  if (owners === undefined) {
    owners = new Map();
    graphPassPhaseNames.set(graph, owners);
  }
  const byKind = getOrInit(owners, owner, () => new Map());
  const byName = getOrInit(byKind, pass.kind, () => new Map());
  return getOrInit(byName, pass.name, () => graphExecutionProfilePhase({ owner, pass }));
}

/** One graph pass boundary binds the CPU profile phase to its actual GPU timing identity. */
export function createRenderGraphPassInstrumentation<Frame extends RenderGraphFrame>(
  input: {
    readonly internals: RenderSystemInternals;
    readonly viewId?: number;
  } & (
    | { readonly graph: CompiledRenderGraph<Frame>; readonly owner?: string }
    | {
        readonly graph?: undefined;
        readonly owner: 'shared' | 'composition' | 'capture';
        readonly generation: number;
      }
  ),
): RenderGraphPassInstrumentation<Frame> | undefined {
  const { internals, graph } = input;
  const context = recordContext(internals);
  const recordProfile = recordProfileContext(internals);
  const { world, identityCapture } = recordProfile;
  const profileSession =
    identityCapture === undefined ? undefined : pinnedRenderProfileSession(world);
  const capture = internals.gpuPassTimingCapture;
  const viewId = graphPassTimingViewId({
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    ...(input.viewId === undefined ? {} : { requested: input.viewId }),
    ...(context.gpuPassTimingViewId === undefined
      ? {}
      : { inherited: context.gpuPassTimingViewId }),
  });
  let cpuScope: RenderGraphPassCpuScopeFactory | undefined;
  if (
    identityCapture !== undefined &&
    (profileSession === undefined || profileSession.detail === 'owner')
  )
    identityCapture.complete = false;
  if (
    identityCapture !== undefined &&
    profileSession !== undefined &&
    profileSession.detail !== 'owner'
  ) {
    const owner = input.owner ?? graphExecutionProfileOwner(internals);
    // Precompute from this immutable graph so the hot pass callback only performs
    // a bounded map lookup for its phase name.
    if (graph !== undefined) graphExecutionProfilePhases(graph, owner);
    const deviceGeneration = context.deviceScope?.generation ?? 0;
    // Direct physical pass owners carry their own identity into the same frame receipt.
    const graphGeneration =
      graph === undefined ? input.generation : compiledRenderGraphGeneration(graph);
    if (input.owner === 'capture' && input.viewId === undefined) identityCapture.complete = false;
    cpuScope = (pass, gpuIdentity, gpuIdentityStatus) => {
      if (pass.kind === 'subgraph') return undefined;
      let opened = false;
      try {
        const phase =
          graph === undefined
            ? graphExecutionProfilePhase({ owner, pass })
            : (graphPassPhaseNames
                .get(graph)
                ?.get(owner)
                ?.get(pass.kind)
                ?.get(pass.profileName ?? pass.name) ??
              graphExecutionProfilePhase({ owner, pass }));
        opened = profileSession.beginPhase('render', phase).ok;
        if (!opened) {
          // Receipt completeness means every identity row has a retained CPU
          // span. A pass without an opened span cannot be represented as a join.
          identityCapture.complete = false;
          return undefined;
        }
        const rowLimitReached = identityCapture.entries.length >= MAX_RENDER_PASS_CPU_IDENTITIES;
        if (rowLimitReached) identityCapture.complete = false;
        else {
          const identityViewId = gpuIdentity?.viewId ?? viewId;
          identityCapture.entries.push(
            Object.freeze({
              phase,
              owner,
              ...(identityViewId === undefined ? {} : { viewId: identityViewId }),
              deviceGeneration,
              graphGeneration,
              graphExecutionIndex: pass.executionIndex,
              passName: pass.name,
              passKind: pass.kind,
              gpuIdentityStatus:
                gpuIdentityStatus === 'not-captured'
                  ? internals.gpuPassTimingBeginReason === undefined
                    ? 'not-requested'
                    : 'unavailable'
                  : gpuIdentityStatus,
              ...(gpuIdentity === undefined
                ? {}
                : { gpuIdentity: Object.freeze({ ...gpuIdentity }) }),
            }),
          );
        }
      } catch {
        identityCapture.complete = false;
        if (opened) {
          try {
            if (!profileSession.endPhase().ok) identityCapture.complete = false;
          } catch {
            // Profiler failures cannot alter graph execution.
          }
        }
        return undefined;
      }
      if (!opened) return undefined;
      return () => {
        try {
          if (!profileSession.endPhase().ok) identityCapture.complete = false;
        } catch {
          // Profiler failures cannot alter graph execution.
          identityCapture.complete = false;
        }
      };
    };
  }
  if (capture === undefined && cpuScope === undefined) return undefined;
  if (identityCapture !== undefined && cpuScope !== undefined)
    identityCapture.instrumentationAccepted = true;
  return createPassTimingInstrumentation(capture, viewId, cpuScope);
}

const PREFIX_EXECUTION_PHASES: readonly (readonly [string, RenderGraphExecutionPhase])[] = [
  ['shadowCascade', 'record/graph-execute/shadow'],
  ['point-shadow', 'record/graph-execute/point-shadow'],
  ['spot-shadow', 'record/graph-execute/spot-shadow'],
  ['hzb-reduce-', 'record/graph-execute/depth-pyramid'],
  ['ssr-reflection-mip-', 'record/graph-execute/ssr-reflection-mip'],
  ['bloom-horizontal-', 'record/graph-execute/bloom-horizontal'],
  ['bloom-vertical-', 'record/graph-execute/bloom-vertical'],
];

const EXACT_EXECUTION_PHASES: Record<string, RenderGraphExecutionPhase> = {
  'hzb-seed': 'record/graph-execute/depth-pyramid',
  'ssr-trace': 'record/graph-execute/ssr-trace',
  'ssr-compose': 'record/graph-execute/ssr-compose',
  'cluster-binner-upload': 'record/graph-execute/cluster-binner-upload',
  'cluster-membership-producer': 'record/graph-execute/cluster-binner-upload',
  'g-buffer': 'record/graph-execute/g-buffer',
  'ssao-calc': 'record/graph-execute/ssao-calc',
  'ssao-blur-horizontal': 'record/graph-execute/ssao-blur',
  'ssao-blur': 'record/graph-execute/ssao-blur',
  lighting: 'record/graph-execute/lighting',
  forward: 'record/graph-execute/forward',
  'transmission-forward': 'record/graph-execute/forward',
  'output-transform': 'record/graph-execute/output-transform',
  present: 'record/graph-execute/present',
  'debug-overlay': 'record/graph-execute/debug-overlay',
  shadow: 'record/graph-execute/shadow',
  skybox: 'record/graph-execute/skybox',
  main: 'record/graph-execute/main',
  fxaa: 'record/graph-execute/fxaa',
  'bloom-horizontal': 'record/graph-execute/bloom-horizontal',
  'bloom-vertical': 'record/graph-execute/bloom-vertical',
  'bloom-composite': 'record/graph-execute/bloom-composite',
};

export function graphExecutionPhase(passName: string): RenderGraphExecutionPhase {
  const exact = EXACT_EXECUTION_PHASES[passName];
  if (exact !== undefined) return exact;
  for (const [prefix, phase] of PREFIX_EXECUTION_PHASES) {
    if (passName.startsWith(prefix)) return phase;
  }
  return 'record/graph-execute/other';
}

function failSurfaceAcquire(
  internals: RenderSystemInternals,
  error: Parameters<RenderSystemInternals['errorRegistry']['fire']>[0],
  message: string,
  recoverable: boolean,
): null {
  internals.errorRegistry.fire(error);
  internals.healthRegistry.fire({ reason: 'internal-fault', detail: { message }, recoverable });
  return null;
}

export function acquireSwapChainTarget(
  internals: RenderSystemInternals,
  pipelineState: PipelineState,
): { texture: Texture; view: TextureView; targetW: number; targetH: number } | null {
  const ctx = recordContext(internals);
  const output = ctx.viewOutput?.texture ?? internals.presentationOutput;
  if (output !== undefined) {
    const view = internals.device.createTextureView(output, {
      format: pipelineState.colorAttachmentFormat,
    });
    if (!view.ok) {
      internals.errorRegistry.fire(view.error);
      return null;
    }
    return {
      texture: output,
      view: view.value,
      targetW: ctx.viewOutput?.width ?? ctx.canvas.width,
      targetH: ctx.viewOutput?.height ?? ctx.canvas.height,
    };
  }
  const canvasContext: RhiCanvasContext | null = internals.context;
  if (canvasContext === null) return null;

  let currentTextureResult = canvasContext.getCurrentTexture();
  if (!currentTextureResult.ok) {
    const configuredDevice = internals.resolveSurfaceDevice?.(internals.device);
    if (configuredDevice !== undefined && !configuredDevice.ok) {
      return failSurfaceAcquire(
        internals,
        configuredDevice.error,
        'surface device resolution failed; current frame skipped',
        true,
      );
    }
    const configured = configurePipelineSurface(
      canvasContext,
      configuredDevice?.value ?? internals.device,
      pipelineState,
      ctx.outputColorSpace,
      forwardDirectOutputActive(internals.standardProfile),
    );
    if (!configured.ok) {
      return failSurfaceAcquire(
        internals,
        configured.error,
        'surface configure candidate failed; current frame skipped',
        true,
      );
    }
    const retry = canvasContext.getCurrentTexture();
    if (!retry.ok) {
      return failSurfaceAcquire(
        internals,
        retry.error,
        'surface-configure-failed after retry: getCurrentTexture failed twice consecutively',
        false,
      );
    }
    currentTextureResult = retry;
  }
  const format =
    pipelineState.colorAttachmentFormat === pipelineState.format
      ? undefined
      : (pipelineState.colorAttachmentFormat as GPUTextureFormat);
  const view = surfaceTextureView(internals, currentTextureResult.value, format);
  if (!view.ok) {
    internals.errorRegistry.fire(view.error);
    return null;
  }
  return {
    texture: currentTextureResult.value,
    view: view.value,
    targetW: ctx.canvas.width | 0,
    targetH: ctx.canvas.height | 0,
  };
}

/** Preparation reads dimensions without acquiring the canvas's next texture. */
export function frameTargetExtent(
  internals: RenderSystemInternals,
  captureOnly: boolean,
  captureTarget?: { readonly width: number; readonly height: number },
): { targetW: number; targetH: number } {
  const capture = captureOnly ? captureTarget : undefined;
  const ctx = recordContext(internals);
  return {
    targetW: (capture?.width ?? ctx.viewOutput?.width ?? ctx.canvas.width) | 0,
    targetH: (capture?.height ?? ctx.viewOutput?.height ?? ctx.canvas.height) | 0,
  };
}

export function requireFrameTarget(target: ReturnType<typeof acquireSwapChainTarget> | undefined) {
  if (target == null)
    throw RhiError.runtimeFailure(
      'the presentation target is acquired after pipeline preparation',
      'resolve surface resources only while executing ready frame passes',
    );
  return target;
}

/** The exact light projections consumed by GPU and raster shadow views. */
export function hasShadowViewDemand(lights: ViewLights): boolean {
  return hasShadowPipelineDemand(lights, lights.cascades?.lightViewProj?.length ?? 0);
}

function clampShadowMapSize(
  internals: RenderSystemInternals,
  requested: number | undefined,
  halfWebgl2: boolean,
): number | undefined {
  if (!(requested !== undefined && requested > 0)) return requested;
  const maxDimension = internals.device.limits.maxTextureDimension2D;
  if (!(maxDimension > 0)) return Math.floor(requested);
  const limit =
    halfWebgl2 && internals.device.caps?.backendKind === 'wgpu-webgl2'
      ? Math.max(1, Math.floor(maxDimension / 2))
      : Math.floor(maxDimension);
  return Math.max(1, Math.min(Math.floor(requested), limit));
}

export function resolveShadowMapSize(
  internals: RenderSystemInternals,
  lights: ViewLights,
): number | undefined {
  if (lights.cascades?.cascadeCount === undefined) return undefined;
  return clampShadowMapSize(internals, lights.cascades.shadowMapSize, true);
}

/**
 * Resolve the per-layer size for the graph-owned spot shadow array independently
 * of directional maps. Both graph allocation and the raster viewport consume
 * this value, including frames with differently sized directional shadows.
 */
export function resolveSpotShadowMapSize(
  internals: RenderSystemInternals,
  lights: ViewLights,
): number | undefined {
  const requested = lights.spot.find(
    (spot) => spot.shadowAtlasTile >= 0 && spot.lightViewProj !== undefined,
  )?.mapSize;
  return clampShadowMapSize(internals, requested, false);
}
