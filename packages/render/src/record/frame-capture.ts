// Cube-target and reflection-probe capture views recorded beside the display
// view. Prepare each writer's recording, upload its View UBO and issue its
// physical passes on the shared frame encoder.

import { err, ok, type Result, type TextureFormat } from '@forgeax/engine-rhi';
import { getOrInit } from '../assembly/bgl-helpers';
import type { CloudShadowProjection } from '../cloud/lighting/shadow';
import { stageAtmospherePublish } from '../environment/storage';
import { RendererOperationError } from '../errors/render';
import type { ScheduledLightTextureResample } from '../prepare/extended-lighting/light-texture-resample';
import type { RenderPipelineFrame } from '../render-pipeline';
import type { DirectionalLightSnapshot } from '../render-system-extract';
import { markPipelinePreparationPending } from '../render-system-presentation';
import type { TerrainShadowReceiver } from '../terrain/shadow-family';
import type { ResolvedShadowTargets, SharedShadowSource } from '../typed-shadow-passes';
import type { ViewLights } from '../world/render-lights';
import type { CubeCaptureFrameInput } from './frame';
import { buildPerFrameBindGroups } from './frame-lighting';
import type { BindGroupCounts, RenderFrameState } from './frame-snapshot';
import {
  createRenderGraphPassInstrumentation,
  renderGraphPassInstrumentationActive,
} from './frame-targets';
import { unwrapRhi } from './helpers';
import { requestVisibleForwardPipelines } from './main-pass';
import { flushMeshDrawUploads } from './mesh-ssbo';
import {
  type CaptureRecording,
  NativeCaptureRecording,
  NativeProbeCapture,
} from './native-target-capture';
import type {
  _InternalRenderPipelineContext,
  PipelineState,
  RenderSystemInternals,
} from './render-context';
import { shadowViewPlanesByView } from './shadow-culling';
import type { CubeCaptureGraphWork } from './target-capture-graph';
import {
  finishTargetCaptureLighting,
  prepareTargetCaptureLighting,
} from './target-capture-lighting';
import { prepareTargetCaptureRecording } from './typed-frame-graph';
import { indirectSpecularMode, writeViewUbo } from './view-ubo';

interface CaptureViewRecording {
  viewport: { readonly width: number; readonly height: number };
  recording: CaptureRecording;
}

export type CubeCaptureFrame = ReturnType<
  typeof prepareTargetCaptureLighting<CubeCaptureGraphWork>
> &
  CaptureViewRecording;
export type ProbeCaptureFrame = ReturnType<typeof prepareTargetCaptureLighting> &
  CaptureViewRecording & { readonly outputFormat: TextureFormat };
/** The planar mirror records inside the display graph, on the display view's shadows. */
export type PlanarCaptureFrame = CubeCaptureFrame & { readonly shadows: SharedShadowSource };

export interface CaptureExecutionInput {
  readonly internals: RenderSystemInternals;
  readonly frameState: RenderFrameState;
  readonly passCtx: _InternalRenderPipelineContext;
  readonly light: DirectionalLightSnapshot;
  readonly projectorSpotIndex: number | undefined;
  readonly cloudShadowProjection:
    | (CloudShadowProjection & { readonly baseHeight: number; readonly thickness: number })
    | undefined;
  readonly elapsedSeconds: number | undefined;
  readonly hasValidated: boolean;
  readonly bindGroupCounts: BindGroupCounts;
  readonly lightTextureResamples: ScheduledLightTextureResample[];
}

/** The admitted faces, fits and resources of one recording. */
export interface CaptureGraphCompileInput {
  readonly internals: RenderSystemInternals;
  /** Immutable resolved camera identity for the producer that admits this pass vocabulary. */
  readonly cameraEntityKey?: number | undefined;
  readonly frameState: RenderFrameState;
  readonly pipelineState: PipelineState;
  readonly capture: CubeCaptureFrameInput | undefined;
  readonly work: readonly CubeCaptureGraphWork[];
  readonly shadowMapSize: number | undefined;
  readonly terrainReceivers: readonly TerrainShadowReceiver[];
}

/** Recordings owned by one view attempt through its submission. */
export interface CaptureGraphBatch {
  readonly cube: readonly CubeCaptureFrame[];
  readonly probes: readonly ProbeCaptureFrame[];
  readonly planar?: PlanarCaptureFrame | undefined;
}

export type CaptureGraphOutcome = Result<
  CaptureGraphBatch,
  RendererOperationError<'graph-build-failed'>
>;

export const EMPTY_CAPTURE_GRAPH_BATCH: CaptureGraphBatch = Object.freeze({
  cube: Object.freeze([]),
  probes: Object.freeze([]),
});
export const EMPTY_CAPTURE_GRAPH_OUTCOME: CaptureGraphOutcome = Object.freeze(
  ok(EMPTY_CAPTURE_GRAPH_BATCH),
);

function fitOf(cubeCapture: CubeCaptureFrameInput, work: object): ViewLights {
  const fit = cubeCapture.fits.get(work);
  if (fit === undefined)
    throw new Error('A capture face records only the fit render-capture-fit prepared');
  return fit;
}

function prepareCubeCaptureFrame(
  input: CaptureGraphCompileInput,
  cubeCapture: CubeCaptureFrameInput,
  work: CubeCaptureGraphWork,
  sharedShadows?: SharedShadowSource,
): CubeCaptureFrame {
  const lighting = prepareTargetCaptureLighting(
    cubeCapture.state,
    work,
    input.internals,
    input.frameState,
    input.pipelineState,
    fitOf(cubeCapture, work),
  );
  const mip = work.mipLevel ?? 0;
  const viewport = {
    width: Math.max(1, work.physical.descriptor.width >> mip),
    height: Math.max(1, work.physical.descriptor.height >> mip),
  };
  const recording = prepareTargetCaptureRecording(
    lighting.runtime,
    lighting.frameState,
    viewport,
    lighting.lights,
    input.shadowMapSize,
    { work: [work], atmosphere: lighting.capturedAtmosphere !== undefined },
    lighting.lighting,
    undefined,
    input.terrainReceivers,
    sharedShadows,
    lighting.scenePasses,
  );
  return { ...lighting, recording, viewport };
}

function prepareProbeCaptureFrame(
  input: CaptureGraphCompileInput,
  cubeCapture: CubeCaptureFrameInput,
  probe: NonNullable<CubeCaptureFrameInput['reflectionProbes']>['graph']['work'][number],
): ProbeCaptureFrame | undefined {
  if (probe.rawCaptureFace === undefined || probe.faceCamera === undefined) return undefined;
  const lighting = prepareTargetCaptureLighting(
    cubeCapture.state,
    {
      ...probe,
      target: probe.rawTexture,
      faceCamera: probe.faceCamera,
      candidateGeneration: probe.captureGeneration ?? 0,
    },
    input.internals,
    input.frameState,
    input.pipelineState,
    fitOf(cubeCapture, probe),
  );
  const viewport = { width: probe.rawSize, height: probe.rawSize };
  const recording = prepareTargetCaptureRecording(
    lighting.runtime,
    lighting.frameState,
    viewport,
    lighting.lights,
    input.shadowMapSize,
    { work: [], atmosphere: lighting.capturedAtmosphere !== undefined },
    lighting.lighting,
    { ...probe, viewBindGroupDynamicOffset: 0, step: undefined },
    input.terrainReceivers,
    undefined,
    lighting.scenePasses,
  );
  return { ...lighting, recording, viewport, outputFormat: probe.outputFormat };
}

export function captureGraphFailure(cause: unknown): RendererOperationError<'graph-build-failed'> {
  return new RendererOperationError('graph-build-failed', {
    operation: 'draw',
    cause: {
      code: 'capture-graph-unavailable',
      expected: 'render-capture-graph-compile compiles the current capture faces and fitted lights',
      hint: 'keep the capture preparation and RenderRecord systems registered and retry',
      detail: cause,
    },
  });
}

/** Release every successfully compiled graph, including a partially failed batch. */
export function retireCaptureGraphBatch(batch: CaptureGraphBatch): void {
  for (const { recording } of captureGraphFrames(batch))
    if (!(recording instanceof NativeCaptureRecording)) void recording.retire();
}

/** Every capture recording in the batch, the planar mirror last. */
export function captureGraphFrames(
  batch: CaptureGraphBatch,
): readonly (CubeCaptureFrame | ProbeCaptureFrame)[] {
  if (batch.planar !== undefined) return [...batch.cube, ...batch.probes, batch.planar];
  if (batch.cube.length === 0) return batch.probes;
  if (batch.probes.length === 0) return batch.cube;
  return [...batch.cube, ...batch.probes];
}

/** Compile through the same owner for a Render World view and a direct recorder. */
export function compileCaptureGraphBatch(input: CaptureGraphCompileInput): CaptureGraphOutcome {
  const batch: {
    cube: CubeCaptureFrame[];
    probes: ProbeCaptureFrame[];
    planar?: PlanarCaptureFrame;
  } = { cube: [], probes: [] };
  try {
    const cubeCapture = input.capture;
    if (cubeCapture !== undefined) {
      for (const work of input.work) {
        if (work.faceCamera.planarReflection !== undefined) {
          const shadows: SharedShadowSource = { current: undefined };
          const next = { ...prepareCubeCaptureFrame(input, cubeCapture, work, shadows), shadows };
          if (
            batch.planar !== undefined &&
            !(batch.planar.recording instanceof NativeCaptureRecording)
          )
            void batch.planar.recording.retire();
          batch.planar = next;
        } else {
          batch.cube.push(prepareCubeCaptureFrame(input, cubeCapture, work));
        }
      }
      for (const probe of cubeCapture.reflectionProbes?.graph.work ?? []) {
        const frame = prepareProbeCaptureFrame(input, cubeCapture, probe);
        if (frame !== undefined) batch.probes.push(frame);
      }
    }
    return ok(batch);
  } catch (cause) {
    retireCaptureGraphBatch(batch);
    return err(captureGraphFailure(cause));
  } finally {
    if (input.capture !== undefined) finishTargetCaptureLighting(input.capture.state);
  }
}

function stripDisplayShadowFields(ctx: {
  capsuleShadowLight?: unknown;
  planarReflectionCapture?: unknown;
  gpuDrivenShadowViews?: unknown;
  shadowDirectRequired?: unknown;
  directionalShadowCascadeMiss?: unknown;
  gpuDrivenShadowBatchProjections?: unknown;
}): void {
  delete ctx.capsuleShadowLight;
  delete ctx.planarReflectionCapture;
  delete ctx.gpuDrivenShadowViews;
  delete ctx.shadowDirectRequired;
  delete ctx.directionalShadowCascadeMiss;
  delete ctx.gpuDrivenShadowBatchProjections;
}

function captureGraphInstrumentation(capture: CubeCaptureFrame | ProbeCaptureFrame) {
  const captureInternals = capture.runtime;
  if (!renderGraphPassInstrumentationActive(captureInternals)) return undefined;
  const viewId = capture.work.faceCamera.entityKey;
  return createRenderGraphPassInstrumentation<RenderPipelineFrame>({
    internals: captureInternals,
    owner: 'capture',
    ...(viewId === undefined ? {} : { viewId }),
    ...(capture.recording instanceof NativeCaptureRecording
      ? { generation: capture.recording.generation }
      : { graph: capture.recording }),
  });
}

function encodePendingCaptureResamples(
  exec: CaptureExecutionInput,
  capture: CubeCaptureFrame | ProbeCaptureFrame,
): void {
  const pendingResamples = capture.frameState.pendingLightTextureResamples;
  if (pendingResamples === undefined) return;
  for (const pending of pendingResamples) {
    const encoded = pending.work.execute(exec.passCtx.encoder, exec.internals.framePassNames);
    if (!encoded.ok) {
      pending.work.discard((error) => capture.runtime.errorRegistry.fire(error));
      for (const remaining of pendingResamples) if (remaining !== pending) remaining.work.discard();
      delete capture.frameState.pendingLightTextureResamples;
      throw encoded.error;
    }
  }
  exec.lightTextureResamples.push(...pendingResamples);
  delete capture.frameState.pendingLightTextureResamples;
}

function finishCaptureTargetWrite(
  internals: RenderSystemInternals,
  capture: CubeCaptureFrame | ProbeCaptureFrame,
  passSequenceCompleted: boolean,
): void {
  if (!passSequenceCompleted || !('physical' in capture.work) || !('layer' in capture.work)) return;
  const root = internals.viewContext?.root ?? internals;
  if (
    'candidateGeneration' in capture.work &&
    typeof capture.work.candidateGeneration === 'number'
  ) {
    root.rendererCaptureOwner?.recordEncoded(capture.work.target, capture.work.candidateGeneration);
  }
  root.stageRenderTargetWrite?.(capture.work);
}

function executeCaptureFrame(
  exec: CaptureExecutionInput,
  capture: CubeCaptureFrame | ProbeCaptureFrame,
): void {
  const {
    internals,
    frameState,
    passCtx,
    light,
    projectorSpotIndex,
    cloudShadowProjection,
    elapsedSeconds,
    hasValidated,
    bindGroupCounts,
  } = exec;
  writeViewUbo(
    internals.device.queue,
    capture.pipeline.viewUniformBuffer,
    capture.work.faceCamera,
    capture.lights.directional ?? light,
    capture.lights,
    frameState.spotShadowSnapshots,
    0,
    projectorSpotIndex,
    cloudShadowProjection,
    capture.frameState.environmentFrame?.fog,
    capture.capturedAtmosphere?.environment.source.kind === 'atmosphere'
      ? capture.capturedAtmosphere.environment.source.atmosphere
      : undefined,
    capture.work.sceneInput !== true,
    elapsedSeconds,
    capture.viewport,
    undefined,
    0,
    undefined,
    indirectSpecularMode(frameState.cameraStandardProfile ?? internals.standardProfile, false),
  );
  const groups = buildPerFrameBindGroups(
    capture.runtime,
    capture.frameState,
    capture.pipeline,
    hasValidated || capture.recording instanceof NativeProbeCapture,
    bindGroupCounts,
    capture.recording instanceof NativeCaptureRecording
      ? capture.recording.shadowTargets(capture.frameState)
      : undefined,
    true,
    capture.lighting,
  );
  const context = {
    ...passCtx,
    nativePassNames: internals.framePassNames,
    ...groups,
    runtime: capture.runtime,
    capturedAtmosphere: capture.capturedAtmosphere,
    pipelineState: capture.pipeline,
    camera: capture.work.faceCamera,
    featureExecutions: (capture.work as CubeCaptureGraphWork).feature?.executions ?? [],
    shadowViewPlanesByView: shadowViewPlanesByView(capture.lights.shadowViews),
    frameState: capture.frameState,
    bakedField: undefined,
    standardLighting: capture.lighting,
    capsuleShadowDirectional: false,
  };
  stripDisplayShadowFields(context);
  encodePendingCaptureResamples(exec, capture);
  const instrumentation = captureGraphInstrumentation(capture);
  const execute = () => {
    if (capture.recording instanceof NativeCaptureRecording)
      capture.recording.encode(context, instrumentation);
    else unwrapRhi(capture.recording.execute(context, undefined, instrumentation));
  };
  let encoded = true;
  const pending = () => {
    encoded = false;
    markPipelinePreparationPending(frameState, { code: 'scene-pipeline-preparation' });
  };
  const names = context.nativePassNames;
  const namesStart = names?.length ?? 0;
  let passSequenceCompleted = false;
  try {
    if (capture.runtime.withPipelinePreparationErrors === undefined) execute();
    else capture.runtime.withPipelinePreparationErrors(execute, pending);
    passSequenceCompleted = encoded && !capture.frameState.pipelinePreparationPending;
  } finally {
    if (!passSequenceCompleted && names !== undefined) names.length = namesStart;
  }
  if (capture.frameState.pipelinePreparationPending)
    markPipelinePreparationPending(
      frameState,
      capture.frameState.pipelinePreparationPendingReason ?? { code: 'scene-pipeline-preparation' },
    );
  finishCaptureTargetWrite(internals, capture, passSequenceCompleted);
  flushMeshDrawUploads(internals.device.queue, capture.pipeline.meshStorageBuffer);
  const publishCapture = capture.frameState.pendingAtmospherePublish;
  if (publishCapture !== undefined) stageAtmospherePublish(frameState, publishCapture);
}

/** Start probe-capture material PSO requests while earlier shadow preparation is pending. */
export function requestProbeCapturePipelines(
  passCtx: _InternalRenderPipelineContext,
  captures: readonly ProbeCaptureFrame[],
): void {
  const seen = new Map<object, Set<string>>();
  for (const capture of captures) {
    const colorFormat = capture.outputFormat as GPUTextureFormat;
    const formats = getOrInit(seen, capture.frameState, () => new Set());
    if (formats.has(colorFormat)) continue;
    formats.add(colorFormat);
    const probeCtx = {
      ...passCtx,
      runtime: capture.runtime,
      capturedAtmosphere: capture.capturedAtmosphere,
      pipelineState: capture.pipeline,
      camera: capture.work.faceCamera,
      frameState: capture.frameState,
      bakedField: undefined,
      standardLighting: capture.lighting,
      capsuleShadowDirectional: false,
      foldDispatchPlan: null,
      viewBindGroupDynamicOffset: 0,
      transparentColorFormat: colorFormat,
      msaaActive: false,
      splitLdrSprite: false,
    };
    delete probeCtx.reflectionProbes;
    delete probeCtx.gpuDrivenSelection;
    delete probeCtx.gpuDrivenStandardPbrFrameResources;
    stripDisplayShadowFields(probeCtx);
    requestVisibleForwardPipelines(probeCtx, undefined, { formats: [colorFormat], sampleCount: 1 });
  }
}

/** Capture views share the display pass context minus its GPU-owned shadow state. */
export function executeCaptureFrames(
  exec: CaptureExecutionInput,
  captures: readonly (CubeCaptureFrame | ProbeCaptureFrame)[],
): void {
  for (const capture of captures) executeCaptureFrame(exec, capture);
}

/**
 * Record the planar mirror from inside the display graph, once the display
 * view's shadows are written.
 */
export function planarCaptureRecorder(
  exec: CaptureExecutionInput,
  planar: PlanarCaptureFrame,
): (shadows: ResolvedShadowTargets) => void {
  return (shadows) => {
    planar.shadows.current = shadows;
    try {
      executeCaptureFrame(exec, planar);
    } finally {
      planar.shadows.current = undefined;
    }
  };
}
