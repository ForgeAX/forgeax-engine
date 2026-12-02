import {
  appendCompiledRenderGraphPassNames,
  type RenderGraphFrame,
  type RenderGraphPassExecution,
  type RenderGraphPassInstrumentation,
  type RenderGraphPassInstrumentationScope,
  type RenderGraphPassRunner,
} from '@forgeax/engine-render-graph';
import {
  type Buffer,
  type RhiCommandEncoder,
  RhiError,
  type Texture,
  type TextureView,
} from '@forgeax/engine-rhi';
import type { Result } from '@forgeax/engine-types';
import { sharedFeatureGraphPublication } from '../assembly/feature-frame-graph';
import type { RecordedView } from '../assembly/frame-recording';
import type { RendererFrameStageResult } from '../assembly/renderer-frame-transaction';
import { captureEditorAssistanceView } from '../features/editor-assistance/feature';
import { findRenderFeatureExecutionPass } from '../features/host';
import { EMPTY_MOTION_BLUR_EXECUTION } from '../features/motion-blur/motion-blur-execution';
import { renderFeatureViewIdentity } from '../features/view';
import { type ViewFeatureWork, viewFeaturesOf } from '../features/view-feature-work';
import { GPU_TEXTURE_USAGE_COPY_SRC } from '../gpu-texture-usage';
import { acceptGtaoHistory, beginGtaoHistory } from '../pipeline/gtao-history';
import { discardStandardOutputStates } from '../pipeline/standard-output/resources';
import type { RenderPipelineFrame } from '../render-pipeline';
import { hasPendingTemporalGpuSubmit } from '../temporal/gpu';
import { recordViewFeatureGraph } from '../world/feature-systems';
import {
  abortGraphSubmission,
  commitGraphSubmission,
  type GraphSubmission,
} from '../world/graph-submission-systems';
import { renderSubmission, renderWorldFor } from '../world/render-world';
import { recordContext } from '../world/view-record-context';
import { recordClusterWorkGraphTargetCopyForConformance } from './cluster-work-conformance';
import {
  type FrameGraphTargets,
  type GraphTargetPassReplayPrefixReceipt,
  type GraphTargetPassReplayReceipt,
  getTextureIdentity,
  type InstalledFrameGraph,
  type RenderFrameState,
  viewGraphDeviceIsCurrent,
} from './frame-snapshot';
import {
  createRenderGraphPassInstrumentation,
  renderGraphPassInstrumentationActive,
} from './frame-targets';
import type { GpuTimingCapture } from './gpu-timing';
import { flushMeshDrawUploads } from './mesh-ssbo';
import type { _InternalRenderPipelineContext, RenderSystemInternals } from './render-context';

/** Direct harness: one submission whose RenderRecord opens the encoder the compiled graph records into. */
export interface CompiledFrameHooks {
  readonly afterGraphExecute?: () => Result<void, RhiError>;
  readonly generationFence?: import('../assembly/renderer-frame-transaction').RendererGenerationFence;
  readonly gi?: import('./frame-diffuse-gi').FrameDiffuseGi;
  readonly onSubmitted?: () => void;
  readonly onSubmittedWork?: (completed: Promise<void>) => void;
}

export interface EncodedFrameGraph {
  readonly internals: RenderSystemInternals;
  readonly frameState: RenderFrameState;
  readonly submission: GraphSubmission;
  readonly work: RecordedView;
}

export type FrameGraphEncodeOutcome =
  | { readonly kind: 'encoded'; readonly value: EncodedFrameGraph }
  | { readonly kind: 'rejected'; readonly stage: 'execute' | 'finish' };

type TargetCopyGraphCaptureRequest = Exclude<
  NonNullable<RenderFrameState['graphTargetCapture']>,
  { readonly kind: 'pass-replay' }
>;
type PassReplayCapture = Extract<
  NonNullable<RenderFrameState['graphTargetCapture']>,
  { kind: 'pass-replay' }
>;

interface ReplayTarget {
  readonly name: string;
  readonly view: TextureView;
  readonly texture: Texture;
  readonly textureIdentity: number;
  readonly graphGeneration: number;
}

interface ReplayState {
  readonly requestedPassNames: ReadonlySet<string>;
  readonly selectedReplayPassNames: readonly string[];
  readonly capture: PassReplayCapture | undefined;
  readonly target: ReplayTarget | undefined;
  readonly runPass: RenderGraphPassRunner | undefined;
  readonly fail: (reason: string) => void;
  readonly failed: () => boolean;
  readonly replayedPassNames: Set<string>;
  depthAnchor?: {
    readonly pass: { name: string; executionIndex: number };
    readonly view: TextureView;
  };
  prefixCallbackCount: number;
}

function createTimingInstrumentation(
  capture: GpuTimingCapture,
): RenderGraphPassInstrumentation<RenderPipelineFrame> {
  return {
    begin: (pass): RenderGraphPassInstrumentationScope | undefined => {
      if (pass.kind === 'copy' || pass.kind === 'subgraph') return undefined;
      const writes = capture.beginPass(pass.name, pass.kind, pass.executionIndex);
      if (writes === undefined) return undefined;
      const attach = <T extends { readonly timestampWrites?: unknown }>(descriptor: T) => {
        if (descriptor.timestampWrites === undefined)
          return { ...descriptor, timestampWrites: writes };
        capture.markOwnerConflict(pass.name);
        return descriptor;
      };
      return pass.kind === 'raster'
        ? { renderPassDescriptor: attach }
        : { computePassDescriptor: attach };
    },
  };
}

function combinePassInstrumentation<Frame extends RenderGraphFrame>(
  base: RenderGraphPassInstrumentation<Frame> | undefined,
  extra: RenderGraphPassInstrumentation<Frame> | undefined,
): RenderGraphPassInstrumentation<Frame> | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  return {
    begin(pass, frame) {
      const baseScope = base.begin(pass, frame);
      const extraScope = extra.begin(pass, frame);
      if (baseScope === undefined && extraScope === undefined) return undefined;
      return {
        ...baseScope,
        ...extraScope,
        endPass() {
          for (const scope of [extraScope, baseScope]) {
            try {
              scope?.endPass?.();
            } catch {
              // Diagnostics cannot replace a graph pass result.
            }
          }
        },
      };
    },
  };
}

function copyTargetToBuffer(
  encoder: RhiCommandEncoder,
  texture: Texture,
  dest: {
    readonly buffer: Buffer;
    readonly bytesPerRow: number;
    readonly width: number;
    readonly height: number;
  },
  layer?: number,
): void {
  encoder.copyTextureToBuffer(
    layer === undefined ? { texture } : { texture, origin: { x: 0, y: 0, z: layer } },
    { buffer: dest.buffer, bytesPerRow: dest.bytesPerRow, rowsPerImage: dest.height },
    { width: dest.width, height: dest.height, depthOrArrayLayers: 1 },
  );
}

function matchesCaptureExpectation(
  desc: NonNullable<ReturnType<FrameGraphTargets['getColorTargetDescriptor']>>,
  exp: TargetCopyGraphCaptureRequest['expected'],
): boolean {
  return (
    desc.format === exp.format &&
    desc.size.width === exp.width &&
    desc.size.height === exp.height &&
    (desc.usage & exp.usage) === exp.usage
  );
}

function matchesCaptureId(
  actual: TargetCopyGraphCaptureRequest['expected']['identity'],
  expected: TargetCopyGraphCaptureRequest['expected']['identity'],
): boolean {
  return (
    expected === undefined ||
    (actual !== undefined &&
      actual.graphGeneration === expected.graphGeneration &&
      actual.recordFrameNumber === expected.recordFrameNumber &&
      actual.textureIdentity === expected.textureIdentity)
  );
}

function encodeGraphTargetCapture(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  graphAccess: FrameGraphTargets,
  encoder: RhiCommandEncoder,
  graphCapture: TargetCopyGraphCaptureRequest,
): void {
  const graphTexture = graphAccess.getColorTargetTexture(graphCapture.name);
  const descriptor = graphAccess.getColorTargetDescriptor(graphCapture.name);
  const layer = graphCapture.layer ?? 0;
  const targetLayers = descriptor?.size.depthOrArrayLayers ?? 1;
  const recordFrameNumber = frameState.frameNumber;
  const textureIdentity = graphTexture === undefined ? undefined : getTextureIdentity(graphTexture);
  const actualIdentity =
    textureIdentity === undefined
      ? undefined
      : { graphGeneration: graphAccess.graphGeneration, recordFrameNumber, textureIdentity };
  const trace = (encoded: boolean, reason?: string): void =>
    recordClusterWorkGraphTargetCopyForConformance(frameState.standardClusterWorkConformance, {
      recordFrameNumber,
      targetName: graphCapture.name,
      ...(graphCapture.expected.identity === undefined
        ? {}
        : { expectedIdentity: graphCapture.expected.identity }),
      ...(actualIdentity === undefined ? {} : { actualIdentity }),
      encoded,
      ...(reason === undefined ? {} : { reason }),
    });
  const fail = (reason: string, detail: Record<string, unknown>, includeContext = true): void => {
    trace(false, reason);
    const payload = includeContext
      ? {
          target: graphCapture.name,
          graphGeneration: graphAccess.graphGeneration,
          recordFrameNumber,
          textureIdentity,
          ...detail,
          reason,
        }
      : { target: graphCapture.name, ...detail, reason };
    internals.errorRegistry.fire(
      RhiError.runtimeFailure(
        'the requested graph target is present in the current graph with a matching copy-readable descriptor',
        'inspect the target name, graph generation/frame, texture identity, format, extent, and COPY_SRC usage',
        { error: { code: 'graph-target-capture-failed', message: JSON.stringify(payload) } },
      ),
    );
  };
  const exp = graphCapture.expected;
  const expId = exp.identity;
  if (graphTexture === undefined || descriptor === undefined) {
    fail('target-not-present-in-current-graph', {});
  } else if (!Number.isSafeInteger(layer) || layer < 0 || layer >= targetLayers) {
    fail('array-layer-out-of-range', { layer, depthOrArrayLayers: targetLayers }, false);
  } else if (
    descriptor.size.width !== graphCapture.width ||
    descriptor.size.height !== graphCapture.height
  ) {
    fail('extent-mismatch', {
      expectedFormat: exp.format,
      actualFormat: descriptor.format,
      expectedExtent: { width: graphCapture.width, height: graphCapture.height },
      actualExtent: descriptor.size,
    });
  } else if ((descriptor.usage & GPU_TEXTURE_USAGE_COPY_SRC) === 0) {
    fail('copy-src-usage-missing', {
      format: descriptor.format,
      extent: descriptor.size,
      usage: descriptor.usage,
    });
  } else if (!matchesCaptureExpectation(descriptor, exp)) {
    fail('descriptor-mismatch', {
      expected: exp,
      actual: {
        format: descriptor.format,
        width: descriptor.size.width,
        height: descriptor.size.height,
        usage: descriptor.usage,
      },
    });
  } else if (!matchesCaptureId(actualIdentity, expId)) {
    fail('identity-mismatch', { expectedIdentity: expId });
  } else {
    copyTargetToBuffer(encoder, graphTexture, graphCapture, layer);
    trace(true);
  }
}

function encodeReflectionFallbackReadback(
  frameState: RenderFrameState,
  graphAccess: FrameGraphTargets,
  encoder: RhiCommandEncoder,
): void {
  const rb = frameState.reflectionFallbackReadback;
  frameState.reflectionFallbackReadback = undefined;
  if (rb === undefined) return;
  const texture = graphAccess.getColorTargetTexture(rb.name);
  const desc = graphAccess.getColorTargetDescriptor(rb.name);
  const exp = rb.expected;
  if (
    texture === undefined ||
    desc === undefined ||
    desc.format !== exp.format ||
    desc.size.width !== exp.width ||
    desc.size.height !== exp.height ||
    desc.sample !== 1 ||
    (desc.usage & exp.usage) !== exp.usage ||
    graphAccess.graphGeneration !== exp.graphGeneration ||
    frameState.frameNumber !== exp.frameId ||
    getTextureIdentity(texture) !== exp.textureIdentity
  )
    return;
  copyTargetToBuffer(encoder, texture, rb);
  rb.encoded = true;
}

function validateReplayNames(
  selected: readonly string[],
  available: readonly string[],
  fail: (reason: string) => void,
): boolean {
  if (selected.length === 0) {
    fail('replay-pass-selection-empty');
    return false;
  }
  const counts = new Map<string, number>();
  for (const name of available) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Set<string>();
  for (const name of selected) {
    if (seen.has(name)) {
      fail(`replay-pass-selection-duplicate:${name}`);
      return false;
    }
    seen.add(name);
    const count = counts.get(name);
    if (count === undefined) {
      fail(`replay-pass-selection-unknown:${name}`);
      return false;
    }
    if (count !== 1) {
      fail(`replay-pass-selection-non-unique:${name}`);
      return false;
    }
  }
  return true;
}

function validateReplayPrefix(
  capture: PassReplayCapture,
  selected: readonly string[],
  available: readonly string[],
  fail: (reason: string) => void,
): boolean {
  if (capture.onPrefixEncoded === undefined) return true;
  const reason =
    capture.onPassEncoded !== undefined
      ? 'pass-replay-prefix-callback-conflict'
      : capture.depthAttachmentPassName === undefined
        ? 'pass-replay-depth-attachment-name-missing'
        : capture.observeAfterPassName === undefined
          ? 'pass-replay-observe-boundary-name-missing'
          : selected.length > available.length || selected.some((name, i) => name !== available[i])
            ? 'pass-replay-selection-not-prefix'
            : selected.at(-1) !== capture.observeAfterPassName
              ? 'pass-replay-observe-boundary-not-last'
              : selected.indexOf(capture.depthAttachmentPassName) < 0
                ? 'pass-replay-depth-attachment-not-in-prefix'
                : undefined;
  if (reason !== undefined) {
    fail(reason);
    return false;
  }
  return true;
}

function resolveReplayTarget(
  capture: PassReplayCapture | undefined,
  access: FrameGraphTargets,
  fail: (reason: string) => void,
): ReplayTarget | undefined {
  if (capture?.onPassEncoded === undefined && capture?.onPrefixEncoded === undefined)
    return undefined;
  const name = capture.targetName;
  if (name === undefined) {
    fail('pass-replay-target-name-missing');
    return undefined;
  }
  const view = access.getColorTargetView(name);
  const texture = access.getColorTargetTexture(name);
  if (view === undefined || texture === undefined) {
    fail(`pass-replay-target-missing:${name}`);
    return undefined;
  }
  const descriptor = access.getColorTargetDescriptor(name);
  if (descriptor !== undefined && descriptor.texture !== texture) {
    fail(`pass-replay-target-identity-mismatch:${name}`);
    return undefined;
  }
  return {
    name,
    view,
    texture,
    textureIdentity: getTextureIdentity(texture),
    graphGeneration: access.graphGeneration,
  };
}

function singlePassReceipt(
  target: ReplayTarget,
  pass: RenderGraphPassExecution,
  depthView: TextureView,
): GraphTargetPassReplayReceipt {
  return {
    passName: pass.name,
    executionIndex: pass.executionIndex,
    resolvedDepthStencilAttachmentView: depthView,
    graphGeneration: target.graphGeneration,
    targetName: target.name,
    targetView: target.view,
    targetTexture: target.texture,
    targetTextureIdentity: target.textureIdentity,
  };
}

function runGuardedReplayPass(
  state: ReplayState,
  pass: RenderGraphPassExecution,
  encode: () => void,
  afterEncode: () => void,
): void {
  let encoded = false;
  const wrapped = () => {
    if (encoded) {
      state.fail(`pass-replay-encode-multiple-hit:${pass.name}`);
      return;
    }
    encode();
    encoded = true;
    if (!state.failed()) afterEncode();
  };
  if (state.runPass === undefined) wrapped();
  else state.runPass(pass, wrapped);
  if (!encoded && !state.failed()) state.fail(`pass-replay-encode-not-called:${pass.name}`);
}

function recordReplayPass(
  state: ReplayState,
  pass: RenderGraphPassExecution,
  encode: () => void,
): void {
  if (!state.requestedPassNames.has(pass.name)) return;
  if (state.replayedPassNames.has(pass.name)) {
    state.fail(`replay-pass-selection-multiple-hit:${pass.name}`);
    return;
  }
  state.replayedPassNames.add(pass.name);
  const { capture, target } = state;
  const depthView = (pass as { resolvedDepthStencilAttachmentView?: TextureView })
    .resolvedDepthStencilAttachmentView;
  if (capture?.onPrefixEncoded !== undefined) {
    if (pass.name === capture.depthAttachmentPassName) {
      if (depthView === undefined) {
        state.fail(`pass-replay-depth-attachment-missing:${pass.name}`);
        return;
      }
      if (target === undefined || depthView !== target.view) {
        state.fail(`pass-replay-attachment-target-mismatch:${pass.name}`);
        return;
      }
      if (state.depthAnchor !== undefined) {
        state.fail(`pass-replay-depth-attachment-multiple-hit:${pass.name}`);
        return;
      }
      state.depthAnchor = {
        pass: { name: pass.name, executionIndex: pass.executionIndex },
        view: depthView,
      };
    }
    runGuardedReplayPass(state, pass, encode, () => {
      if (pass.name !== capture.observeAfterPassName) return;
      if (target === undefined || state.depthAnchor === undefined) {
        state.fail('pass-replay-depth-attachment-anchor-missing-at-boundary');
        return;
      }
      const receipt: GraphTargetPassReplayPrefixReceipt = {
        ...singlePassReceipt(target, pass, state.depthAnchor.view),
        replayPassNames: [...state.selectedReplayPassNames],
        depthAttachmentPassName: state.depthAnchor.pass.name,
        observeAfterPassName: pass.name,
        depthAttachmentExecutionIndex: state.depthAnchor.pass.executionIndex,
      };
      try {
        capture.onPrefixEncoded?.(receipt);
        state.prefixCallbackCount += 1;
      } catch (cause) {
        state.fail(
          `pass-replay-prefix-callback-threw:${pass.name}:${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    });
    return;
  }
  if (capture?.onPassEncoded === undefined) {
    if (state.runPass === undefined) encode();
    else state.runPass(pass, encode);
    return;
  }
  if (target === undefined || depthView === undefined) {
    state.fail(`pass-replay-depth-attachment-missing:${pass.name}`);
    return;
  }
  if (depthView !== target.view) {
    state.fail(`pass-replay-attachment-target-mismatch:${pass.name}`);
    return;
  }
  runGuardedReplayPass(state, pass, encode, () => {
    try {
      capture.onPassEncoded?.(singlePassReceipt(target, pass, depthView));
    } catch (cause) {
      state.fail(
        `pass-replay-callback-threw:${pass.name}:${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  });
}

function executeGraphTargetReplay<E>(
  capture: NonNullable<RenderFrameState['graphTargetCapture']>,
  replayPassNames: readonly string[] | undefined,
  unsupportedCaptureKind: boolean,
  availablePassNames: readonly string[],
  graphTargetAccess: FrameGraphTargets,
  runPass: RenderGraphPassRunner | undefined,
  executeInitial: () => { readonly ok: true } | { readonly ok: false; readonly error: E },
  executeReplay: (
    runner: RenderGraphPassRunner,
  ) => { readonly ok: true } | { readonly ok: false; readonly error: E },
  reportFailure: (reason: string, availablePassNames: readonly string[]) => void,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly stage: 'validation' }
  | { readonly ok: false; readonly stage: 'initial' | 'replay'; readonly error: E } {
  let validationFailed = false;
  const fail = (reason: string): void => {
    validationFailed = true;
    reportFailure(reason, availablePassNames);
  };
  if (unsupportedCaptureKind) {
    fail('capture-kind-unknown');
    return { ok: false, stage: 'validation' };
  }
  if (replayPassNames === undefined) {
    fail('replay-pass-selection-missing');
    return { ok: false, stage: 'validation' };
  }
  if (!validateReplayNames(replayPassNames, availablePassNames, fail))
    return { ok: false, stage: 'validation' };
  const passReplayCapture = capture.kind === 'pass-replay' ? capture : undefined;
  if (
    passReplayCapture !== undefined &&
    !validateReplayPrefix(passReplayCapture, replayPassNames, availablePassNames, fail)
  )
    return { ok: false, stage: 'validation' };
  const target = resolveReplayTarget(passReplayCapture, graphTargetAccess, fail);
  if (validationFailed) return { ok: false, stage: 'validation' };
  const initial = executeInitial();
  if (!initial.ok) return { ok: false, stage: 'initial', error: initial.error };
  const state: ReplayState = {
    requestedPassNames: new Set(replayPassNames),
    selectedReplayPassNames: replayPassNames,
    capture: passReplayCapture,
    target,
    runPass,
    fail,
    failed: () => validationFailed,
    replayedPassNames: new Set(),
    prefixCallbackCount: 0,
  };
  const runner: RenderGraphPassRunner = Object.assign(
    (pass: RenderGraphPassExecution, encode: () => void) => recordReplayPass(state, pass, encode),
    {
      requiresPassBoundary: (name: string) =>
        runPass?.requiresPassBoundary?.(name) === true ||
        (passReplayCapture?.onPassEncoded !== undefined && state.requestedPassNames.has(name)) ||
        name === passReplayCapture?.observeAfterPassName,
    },
  );
  const replayed = executeReplay(runner);
  if (!replayed.ok) return { ok: false, stage: 'replay', error: replayed.error };
  if (validationFailed) return { ok: false, stage: 'validation' };
  if (state.replayedPassNames.size !== state.requestedPassNames.size) {
    fail('replay-pass-selection-zero-hit');
    return { ok: false, stage: 'validation' };
  }
  if (passReplayCapture?.onPrefixEncoded !== undefined && state.prefixCallbackCount !== 1) {
    fail('pass-replay-prefix-callback-count-invalid');
    return { ok: false, stage: 'validation' };
  }
  return { ok: true };
}

function pendingAtomicWork(work: ViewFeatureWork): Set<string> | undefined {
  if (work.atomic === undefined) return undefined;
  const pending = new Set<string>();
  for (const index of work.atomic) {
    const planned = work.plans[index];
    if (planned !== undefined) for (const pass of planned.plan.passes) pending.add(pass.name);
  }
  return pending;
}

function incompleteAtomicWork(
  work: ViewFeatureWork,
  pending: ReadonlySet<string>,
): RhiError | undefined {
  if (work.atomic === undefined) return undefined;
  for (const index of work.atomic) {
    const planned = work.plans[index];
    const execution = work.executions[index];
    if (planned === undefined || execution === undefined) continue;
    let missing: string[] | undefined;
    for (const [passIndex, pass] of planned.plan.passes.entries()) {
      const indexed = execution.passes[passIndex];
      const actual =
        indexed?.name === pass.name
          ? indexed
          : findRenderFeatureExecutionPass(execution, pass.name);
      if (
        pending.has(pass.name) ||
        actual?.enabled === false ||
        ((pass.kind === 'raster' || pass.kind === 'shadow-caster') &&
          pass.draws.length > 0 &&
          (actual?.graphics?.draws.every((draw) => draw.enabled === false) ?? true))
      ) {
        missing ??= [];
        missing.push(pass.name);
      }
    }
    if (missing !== undefined)
      return RhiError.runtimeFailure(
        'all passes of an atomic Feature work encode before submission',
        'restore the omitted producer work and retry the entire frame',
        {
          error: {
            code: 'atomic-feature-work-incomplete',
            message: JSON.stringify({
              featureIdentity: planned.featureIdentity,
              scope: planned.scope,
              missing,
            }),
          },
        },
      );
  }
  return undefined;
}

/** Encode and resolve readbacks into the open frame encoder; never submits or suspends. */
export function recordCompiledFrameGraph(
  internals: RenderSystemInternals,
  frameState: RenderFrameState,
  display: InstalledFrameGraph | null,
  frame: RenderPipelineFrame,
  encoder: RhiCommandEncoder,
  runPass?: RenderGraphPassRunner,
  frameHooks?: CompiledFrameHooks,
  onSubmitted?: (completed: Promise<unknown>) => void,
  timingCapture?: GpuTimingCapture,
): FrameGraphEncodeOutcome {
  beginGtaoHistory(frameState);
  const rejectBeforeExecute = (error?: RhiError): FrameGraphEncodeOutcome => {
    timingCapture?.discard();
    discardStandardOutputStates(frameState);
    if (error !== undefined) internals.errorRegistry.fire(error);
    return { kind: 'rejected', stage: 'execute' };
  };
  if (display === null || frameState.compiledFrameGraph !== display) return rejectBeforeExecute();
  const deviceScope = recordContext(internals).deviceScope;
  if (!viewGraphDeviceIsCurrent(display, deviceScope)) {
    return rejectBeforeExecute(
      RhiError.runtimeFailure(
        'the view binding belongs to the active device scope',
        'rebuild the view binding on its current device',
        {
          error: {
            code: 'stale-frame-graph-generation',
            message: `binding=${display.deviceScope?.generation}; current=${deviceScope?.generation}`,
          },
        },
      ),
    );
  }
  const { graph, targets } = display;
  const featureWork = viewFeaturesOf(frameState).work;
  const editor = captureEditorAssistanceView(
    recordContext(internals).featureHost,
    internals.rendererFrameNumber ?? frameState.frameNumber,
    renderFeatureViewIdentity(frame.camera),
    frame.camera?.outline,
  );
  const pendingAtomicPasses = pendingAtomicWork(featureWork);
  const executionFrame = {
    ...frame,
    nativePassNames: internals.framePassNames,
    ...(editor === undefined ? {} : { editorAssistance: editor }),
    sharedFeatureGraph: sharedFeatureGraphPublication(internals.featureHost),
    featureExecutions: featureWork.executions,
    motionBlurEvidence: frameState,
    motionBlurDeviceGeneration: deviceScope?.generation,
  };
  frameState.stagedMotionBlurExecution = EMPTY_MOTION_BLUR_EXECUTION;
  const graphGeneration = targets.graphGeneration;
  internals.observationGraphGeneration = graphGeneration;
  const passTimingCapture = internals.gpuPassTimingCapture;
  const profileInstrumentation = renderGraphPassInstrumentationActive(internals)
    ? createRenderGraphPassInstrumentation({ internals, graph })
    : undefined;
  const graphInstrumentation =
    passTimingCapture === undefined && timingCapture !== undefined
      ? combinePassInstrumentation(
          createTimingInstrumentation(timingCapture),
          profileInstrumentation,
        )
      : profileInstrumentation;
  const submission: GraphSubmission = {
    frame: renderSubmission(renderWorldFor(internals)).frame,
    graph,
    timing: timingCapture,
    passTiming: passTimingCapture,
    gi: frameHooks !== undefined && 'gi' in frameHooks ? frameHooks.gi : undefined,
    onAccepted: () => {
      acceptGtaoHistory(frameState);
      frameHooks?.onSubmitted?.();
    },
    submitted: false,
    rejectedStage: undefined,
    settled: false,
  };
  frameState.graphSubmission = submission;

  const execute = (): boolean => {
    const graphCapture = frameState.graphTargetCapture;
    const replayPassNames = graphCapture?.replayPassNames;
    const unsupportedCaptureKind =
      graphCapture !== undefined &&
      graphCapture.kind !== undefined &&
      graphCapture.kind !== 'target-copy' &&
      graphCapture.kind !== 'pass-replay';
    if (unsupportedCaptureKind || replayPassNames !== undefined) {
      if (graphCapture === undefined) return false;
      const availablePassNames: string[] = [];
      appendCompiledRenderGraphPassNames(graph, availablePassNames);
      const replay = executeGraphTargetReplay(
        graphCapture,
        replayPassNames,
        unsupportedCaptureKind,
        availablePassNames,
        targets,
        runPass,
        () => graph.execute(executionFrame, runPass, graphInstrumentation, pendingAtomicPasses),
        (replayRunner) => {
          const replayFrame = {
            ...executionFrame,
            nativePassNames: undefined,
            motionBlurEvidence: undefined,
          };
          return graph.execute(replayFrame, replayRunner, undefined, pendingAtomicPasses);
        },
        (reason, passNames) =>
          internals.errorRegistry.fire(
            RhiError.runtimeFailure(
              'the requested graph target replay pass selection is valid and executes once',
              'inspect replayPassNames against the compiled graph pass roster',
              {
                error: {
                  code: 'graph-target-capture-failed',
                  message: JSON.stringify({
                    target: graphCapture.kind === 'pass-replay' ? undefined : graphCapture.name,
                    replayPassNames,
                    availablePassNames: passNames,
                    reason,
                  }),
                },
              },
            ),
          ),
      );
      if (!replay.ok) {
        if (replay.stage === 'initial') passTimingCapture?.abort({ code: replay.error.code });
        if (replay.stage !== 'validation') internals.errorRegistry.fire(replay.error);
        return false;
      }
    } else {
      const executed = graph.execute(
        executionFrame,
        runPass,
        graphInstrumentation,
        pendingAtomicPasses,
      );
      if (!executed.ok) {
        passTimingCapture?.abort({ code: executed.error.code });
        internals.errorRegistry.fire(executed.error);
        return false;
      }
    }
    const incomplete =
      pendingAtomicPasses === undefined
        ? undefined
        : incompleteAtomicWork(featureWork, pendingAtomicPasses);
    if (incomplete !== undefined) {
      internals.errorRegistry.fire(incomplete);
      return false;
    }
    if (internals.observationFrameId !== undefined)
      internals.observationCaptureOwner?.recordGraph(internals.observationFrameId, graphGeneration);
    const recorded = frameHooks?.afterGraphExecute?.();
    if (recorded !== undefined && !recorded.ok) {
      internals.errorRegistry.fire(recorded.error);
      return false;
    }
    return true;
  };
  const finish = (): boolean => {
    const drawStorage = (frame as _InternalRenderPipelineContext).pipelineState.meshStorageBuffer;
    if (drawStorage !== undefined) flushMeshDrawUploads(internals.device.queue, drawStorage);
    const graphCapture = frameState.graphTargetCapture;
    frameState.graphTargetCapture = undefined;
    if (graphCapture !== undefined && graphCapture.kind !== 'pass-replay')
      encodeGraphTargetCapture(internals, frameState, targets, encoder, graphCapture);
    encodeReflectionFallbackReadback(frameState, targets, encoder);
    recordContext(internals).encodeRenderTargetReadbacks?.(encoder);
    const stagedGpuState = frameState.temporalGpuState;
    if (stagedGpuState !== undefined && !hasPendingTemporalGpuSubmit(stagedGpuState)) {
      internals.errorRegistry.fire(
        RhiError.runtimeFailure(
          'an admitted temporal producer stages a history write before submit',
          'retry the frame after the TAA or CloudLayer history pass has encoded successfully',
        ),
      );
      return false;
    }
    const resolved = timingCapture?.resolve(encoder);
    if (resolved !== undefined && !resolved.ok) {
      timingCapture?.discard();
      return false;
    }
    recordViewFeatureGraph(renderWorldFor(internals), frameState.featureGraphReceipt, graph);
    return true;
  };
  const names = executionFrame.nativePassNames;
  const namesStart = names?.length ?? 0;
  frameState.currentOcclusionDepth?.begin();
  frameState.currentTransmissionTargets?.begin();
  frameState.weightedTransparencyTargets?.begin();
  frameState.ordinaryMaterialDepth?.begin();
  let executedOk: boolean;
  try {
    executedOk = execute();
  } finally {
    frameState.shadowRasterRows?.finishFrame();
    frameState.currentOcclusionDepth?.finish();
    frameState.currentTransmissionTargets?.finish();
    frameState.weightedTransparencyTargets?.finish();
    frameState.ordinaryMaterialDepth?.finish();
  }
  if (!executedOk) {
    if (names !== undefined) names.length = namesStart;
    submission.rejectedStage = 'execute';
    return { kind: 'rejected', stage: 'execute' };
  }
  if (!finish()) {
    submission.rejectedStage = 'finish';
    return { kind: 'rejected', stage: 'finish' };
  }
  const contentFence = frameHooks?.generationFence;
  const work: RecordedView = {
    beforeSubmit: internals.beforeSubmit,
    ...(contentFence?.rejectionCause === undefined
      ? {}
      : { rejectionCause: () => contentFence.rejectionCause?.() }),
    // Recheck the selected binding and the live device after beforeSubmit callbacks.
    isCurrent: () =>
      frameState.compiledFrameGraph === display &&
      viewGraphDeviceIsCurrent(display, recordContext(internals).deviceScope) &&
      (contentFence === undefined ||
        contentFence.currentGeneration() === contentFence.capturedGeneration),
    ...(onSubmitted === undefined && frameHooks?.onSubmittedWork === undefined
      ? {}
      : {
          onSubmittedWork: (done: Promise<void>) => {
            const failures: unknown[] = [];
            for (const cb of [onSubmitted, frameHooks?.onSubmittedWork]) {
              try {
                cb?.(done);
              } catch (cause) {
                failures.push(cause);
              }
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1)
              throw new AggregateError(failures, 'Graph submitted-work observers failed');
          },
        }),
    reportError: (error) => internals.errorRegistry.fire(error),
  };
  return { kind: 'encoded', value: { internals, frameState, submission, work } };
}

/** Settle the encoded graph from the one physical submission outcome. */
export function settleEncodedFrameGraph(
  encoded: EncodedFrameGraph,
  result: RendererFrameStageResult<void>,
): boolean {
  const accepted = result.ok && encoded.work.isCurrent?.() !== false;
  if (accepted) encoded.submission.submitted = true;
  else encoded.submission.rejectedStage = result.ok ? 'submit' : result.stage;
  if (encoded.internals.viewEntity === undefined) {
    if (accepted) commitGraphSubmission(encoded.internals, encoded.submission);
    else abortGraphSubmission(encoded.frameState, encoded.submission);
    encoded.frameState.graphSubmission = undefined;
  }
  return accepted;
}
