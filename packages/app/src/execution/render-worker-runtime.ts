import { stepRetainedBytes, trimRetainedBytes } from '@forgeax/engine-assets-runtime/internal';
import { createTaskClient, type TaskClient } from '@forgeax/engine-platform';
import type {
  createProfiler as createProfilerFn,
  ProfileCapture,
  ProfileFrameToken,
  Profiler,
} from '@forgeax/engine-profiler';

type ProfilerOptions = Parameters<typeof createProfilerFn>[0];

import {
  type FeatureTextureObservation,
  type FrameDomainObservation,
  type FrameReceipt,
  type GpuPassTimingObservation,
  type PublishedRenderFrameInput,
  querySubmittedTerrainHeight,
  RENDER_PHASE_CATALOG,
  type RenderError,
  type Renderer,
  type RendererOperationError,
  type RendererOptions,
  type RenderFeature,
  type RenderFeatureCompletion,
  RenderPublicationError,
  type RenderPublicationIdentity,
  type RenderResult,
} from '@forgeax/engine-render';
import { createFullscreenRenderFeature } from '@forgeax/engine-render/authoring';
import {
  fullscreenRenderFeatureDeclaration,
  renderGraphCompileCount,
} from '@forgeax/engine-render/internal';
import type {
  BundlerOptions,
  RendererHostAssembly,
} from '@forgeax/engine-render/internal/host-contract';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import {
  type RenderPublication,
  renderPublicationBytes,
  renderPublicationTransfers,
} from '@forgeax/engine-runtime';
import {
  adoptWorkerPublicationMaterials,
  StagedMeshSourceError,
} from '@forgeax/engine-runtime/internal/publication';
import { stagePublicationShaders } from '@forgeax/engine-runtime/internal/shader-publication';
import { bindLoadProgressScope } from '@forgeax/engine-types';
import {
  applyRenderConfiguration,
  type ConfigurationApplyRequest,
  configurationApplyResponse,
  staleConfiguration,
  syncRendererStartupProfileForBackend,
} from '../configuration-apply';
import type { EngineStartupPlan } from '../configuration-core';
import { freezeConfiguration } from '../configuration-core';
import {
  createRhiCapture,
  makeRhiDebugError,
  type RhiCapture,
  type RhiRemoteCaptureCompletion,
} from '../internal/rhi-capture';
import { attachWorkerRendererRecorder } from '../internal/worker-renderer-recorder';
import { APP_PHASE_CATALOG } from '../types';
import { type PreparedExecutionBootstrap, prepareBootstrapEntry } from './bootstrap-entry';
import type {
  ClosedLevelFrameSelectionReceipt,
  ClosedLevelRowRequest,
} from './closed-level-row-protocol';
import { emitExecutionDiagnostic, executionDiagnosticSink } from './diagnostic-events';
import { installCarriedGpuStub } from './gpu-stub';
import { armLinearHdr, observeLinearHdr } from './hdr-frame-observation';
import { DEFAULT_LEVEL_WORK_SLICE_MS } from './level-work-constants';
import {
  createWorkerBundlerOptions,
  DEFAULT_RENDER_PIPELINE_CAPACITY,
  RENDER_HOST_FIELDS,
  rendererStartupFields,
  renderPipelineCapacityOf,
  type SerializedRenderError,
  withCompletedFrameEvidence,
  withFrameReceiptEvidence,
} from './protocol';
import { RenderClosedLevelRows } from './render-closed-level-rows';
import { RenderLevelDeviceWork } from './render-level-device-work';
import { RenderMeshResidency } from './render-mesh-residency';
import {
  mountRenderWorkerAssetPlugins,
  resolveWorkerRendererDecoderOptions,
} from './render-worker-asset-plugins';
import type {
  CompletedMeshConsumption,
  RenderWorkerInput,
  RenderWorkerOutput,
  SubmittedFeatureReceipt,
} from './render-worker-protocol';
import { createRenderWorkerTaskTurns, yieldRenderWorkerTaskTurn } from './render-worker-task-turn';
import type { ExecutionRenderBackendSelection, ExecutionRenderQualityLoss } from './types';
import {
  createKernelPublishedRendererAdapter,
  type PublishedLevelHost,
} from './worker-published-kernel-bridge';
import {
  type ConstructWorkerRendererHostParams,
  constructWorkerRendererHost,
  type WorkerRendererHostBundlerOptions,
} from './worker-renderer-host';

const discardSettlement = (): undefined => undefined;

/** Credit joins GPU completion and any snapshot boundary only; timing readback travels separately. */
export function joinRenderCompletion(
  completion: Promise<undefined>,
  snapshotBoundary: Promise<unknown> | undefined,
): Promise<undefined> {
  return snapshotBoundary === undefined
    ? completion
    : Promise.all([completion, snapshotBoundary]).then(discardSettlement);
}

/** Retirement drains this receipt and its predecessor's retirement and yields its settled value. */
export async function drainRenderCompletion<T>(
  completed: Promise<T>,
  previous: Promise<void>,
): Promise<T | undefined> {
  const [, own] = await Promise.allSettled([previous, completed]);
  return own.status === 'fulfilled' ? own.value : undefined;
}

export type RenderStallReason = 'render-cpu' | 'credit' | 'simulation' | 'publication' | 'queue';

export function renderStallReason(
  previousTurnMs: number,
  awaitMs: number,
  queuedMs: number,
  engineCreditWaitMs: number,
  engineUpdateMs: number,
): RenderStallReason {
  const credit = Math.min(awaitMs, Math.max(0, engineCreditWaitMs));
  const simulation = Math.min(awaitMs - credit, Math.max(0, engineUpdateMs));
  const publication = awaitMs - credit - simulation;
  const largest = Math.max(previousTurnMs, credit, simulation, publication, queuedMs);
  if (previousTurnMs === largest) return 'render-cpu';
  if (credit === largest) return 'credit';
  if (simulation === largest) return 'simulation';
  if (publication === largest) return 'publication';
  return 'queue';
}

const roundTimingMs = (value: number) => Math.round(Math.max(0, value) * 100) / 100;

export class RenderDrawTiming {
  private readonly arrivals = new WeakMap<object, number>();
  private previousStartedAt: number | undefined;
  private previousEndedAt: number | undefined;
  private startedAt = 0;
  private graphCompilesAtStart = 0;
  intervalMs: number | undefined;
  awaitMs = 0;
  queuedMs = 0;
  stallReason: RenderStallReason | undefined;
  cpuMs = 0;
  graphCompiles = 0;

  constructor(
    private readonly sources: {
      readonly now: () => number;
      readonly graphCompiles: () => number;
    },
  ) {}

  arrive(message: object): void {
    this.arrivals.set(message, this.sources.now());
  }

  begin(
    message: object & { readonly engineUpdateMs?: number; readonly engineCreditWaitMs?: number },
  ): void {
    const startedAt = this.sources.now();
    const arrivedAt = this.arrivals.get(message) ?? startedAt;
    const prevStart = this.previousStartedAt;
    const prevEnd = this.previousEndedAt ?? arrivedAt;
    this.startedAt = startedAt;
    this.previousStartedAt = startedAt;
    this.intervalMs = prevStart === undefined ? undefined : startedAt - prevStart;
    this.awaitMs = roundTimingMs(arrivedAt - prevEnd);
    this.queuedMs = roundTimingMs(startedAt - Math.max(arrivedAt, prevEnd));
    this.stallReason =
      prevStart === undefined
        ? undefined
        : renderStallReason(
            prevEnd - prevStart,
            this.awaitMs,
            this.queuedMs,
            message.engineCreditWaitMs ?? 0,
            message.engineUpdateMs ?? 0,
          );
    this.graphCompilesAtStart = this.sources.graphCompiles();
  }

  submit(): void {
    this.cpuMs = roundTimingMs(this.sources.now() - this.startedAt);
    this.graphCompiles = this.sources.graphCompiles() - this.graphCompilesAtStart;
  }

  end(): void {
    this.previousEndedAt = this.sources.now();
  }
}

type DrawMessage = Extract<RenderWorkerInput, { kind: 'draw' }>;
type LevelSelectionChange = Omit<
  ClosedLevelFrameSelectionReceipt,
  'kind' | 'frameId' | 'revision' | 'result'
>;
type LevelSelectionOutcome = ClosedLevelFrameSelectionReceipt['result'];
const rejectedSelectionFrame = { ok: false, reason: 'frame' } as const;

export class RenderLevelFrameSelection {
  private readonly undo: (() => void)[] = [];
  private readonly changes: readonly LevelSelectionChange[];
  private rejection: Extract<LevelSelectionOutcome, { ok: false }> | undefined;

  constructor(
    private readonly message: Pick<DrawMessage, 'frameId' | 'publication' | 'worldIdentity'>,
    selection: NonNullable<DrawMessage['groupSelection']>,
    private readonly work: Pick<RenderLevelDeviceWork, 'select'> | undefined,
    private readonly reply: (receipt: ClosedLevelFrameSelectionReceipt) => void,
  ) {
    this.changes = 'changes' in selection ? selection.changes : [selection];
  }

  readonly apply: NonNullable<PublishedRenderFrameInput['onPublicationAccepted']> = (accepted) => {
    for (const selection of this.changes) {
      const { id } = selection;
      if (
        this.message.worldIdentity !== id.worldIdentity ||
        accepted.source !== id.publication.source ||
        accepted.epoch !== id.publication.epoch ||
        accepted.revision !== this.message.publication.revision ||
        this.work === undefined
      ) {
        this.refuse({ ok: false, reason: 'identity' });
        return;
      }
      const selected = this.work.select(selection);
      if (!selected.ok) {
        this.refuse(selected.error);
        return;
      }
      this.undo.push(selected.value);
    }
  };

  private rollback(): void {
    const failures: unknown[] = [];
    for (const undo of this.undo.reverse()) {
      try {
        undo();
      } catch (cause) {
        failures.push(cause);
      }
    }
    this.undo.length = 0;
    if (failures.length > 0) throw new AggregateError(failures, 'Level selection rollback failed');
  }

  private refuse(rejection: Extract<LevelSelectionOutcome, { ok: false }>): void {
    this.rejection = rejection;
    try {
      this.rollback();
    } catch (cause) {
      this.rejection = { ...rejectedSelectionFrame, detail: serializableDetail(cause) };
      throw cause;
    }
  }

  finish(receipt: FrameReceipt | undefined): void {
    if (this.rejection !== undefined) {
      this.report(this.rejection);
      return;
    }
    const applied = this.undo.length > 0;
    if (applied && receipt?.presentation === 'ready') {
      this.reportOnCompletion(receipt.completed, { ok: true });
      return;
    }
    try {
      this.rollback();
    } catch (cause) {
      this.report({ ...rejectedSelectionFrame, detail: serializableDetail(cause) });
      return;
    }
    const detail = receipt?.presentationPendingReason;
    if (!applied || receipt?.preparationCompleted === undefined) {
      this.report({ ...rejectedSelectionFrame, detail });
      return;
    }
    this.reportOnCompletion(receipt.preparationCompleted, { ok: false, reason: 'pending', detail });
  }

  private reportOnCompletion(
    completed: FrameReceipt['completed'],
    outcome: LevelSelectionOutcome,
  ): void {
    void completed.then(
      (result) =>
        this.report(
          result.ok
            ? outcome
            : { ...rejectedSelectionFrame, detail: serializableDetail(result.error) },
        ),
      (cause: unknown) =>
        this.report({ ...rejectedSelectionFrame, detail: serializableDetail(cause) }),
    );
  }

  private report(result: LevelSelectionOutcome): void {
    for (const change of this.changes)
      this.reply({
        kind: 'closed-level-selection-result',
        ...change,
        frameId: this.message.frameId,
        revision: this.message.publication.revision,
        result,
      });
  }
}

import {
  readRendererInspection,
  rendererInspectionFailure,
  sendRendererInspection,
} from './renderer-inspection';
import { applyRendererOrderDiagnostic } from './renderer-order-diagnostic';
import type {
  ExecutionDiagnosticsOptions,
  ExecutionGeometryObservationResult,
  ExecutionHdrObservationResult,
} from './types';
import { readLocalGiDiagnostics } from './worker-configuration-bridge';
import { serializableDetail, workerError } from './worker-error';

class RenderWorkerControlBoundary {
  private admitted = 0;
  private recorded = 0;
  private readonly waiting: { through: number; start(): void }[] = [];
  get cut(): number {
    return this.admitted;
  }
  admitDraw(): void {
    this.admitted++;
  }
  recordedDraw(): void {
    this.recorded++;
    for (let index = 0; index < this.waiting.length; ) {
      const control = this.waiting[index];
      if (control === undefined) break;
      if (control.through > this.recorded) {
        index++;
        continue;
      }
      this.waiting.splice(index, 1);
      control.start();
    }
  }
  after(through: number, action: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        try {
          resolve(action());
        } catch (cause) {
          reject(cause);
        }
      };
      if (through <= this.recorded) start();
      else this.waiting.push({ through, start });
    });
  }
}

const scope = globalThis as unknown as {
  postMessage(message: RenderWorkerOutput, transfer?: Transferable[]): void;
  close(): void;
};
let renderer: Renderer | undefined;
let disposeRenderAssetPlugins: (() => Promise<void>) | undefined;
let rendererShaderRegistry:
  | Awaited<ReturnType<typeof constructWorkerRendererHost>>['assets']['shaderRegistry']
  | undefined;
let templateCompilerReady = false;
let meshResidency: RenderMeshResidency | undefined;
let closedLevelRows: RenderClosedLevelRows | undefined;
let levelDeviceWork: RenderLevelDeviceWork | undefined;
let publicationIdentity: RenderPublicationIdentity | undefined;
/** Host port for render-submitted / render-complete; Host credit bypasses the Engine tick. */
let hostPort: MessagePort | undefined;
/** Background tasks run on the Engine Worker's pool; absent, the Renderer runs them inline. */
let taskClient: TaskClient | undefined;
/** Always-on draw cadence and stall accounting (Render Worker clock). */
const drawTiming = new RenderDrawTiming({
  now: () => performance.now(),
  graphCompiles: renderGraphCompileCount,
});
let inspectionWorldIdentity: string | undefined;
let unsubscribeRenderer: (() => void) | undefined;
let readyAnnounced = false;
let canvas: OffscreenCanvas | undefined;
let geometryLane: ExecutionDiagnosticsOptions['geometryLane'];
let busy = false;
let currentConfiguration: EngineStartupPlan | undefined;
// Includes CPU preparation, queued successors, and unretired GPU receipts.
// Host, Source publisher and this receiver share the same finite capacity.
let framesInFlight = 0;
// This is phase information for those credits, not another queue.
let unretiredReceipts = 0;
let renderTaskYield: ExecutionDiagnosticsOptions['renderTaskYield'] = 'none';
let renderPipelineCapacity: 2 | 3 | 4 = DEFAULT_RENDER_PIPELINE_CAPACITY;
let initialDiagnosticsPipelineCapacity: ExecutionDiagnosticsOptions['renderPipelineCapacity'];
const featureTaskTurns = createRenderWorkerTaskTurns();
let activePreparationAbort: AbortController | undefined;
let failed = false;
let shuttingDown = false;
let initializing: Promise<void> | undefined;
let stagedShaderCatalog:
  | {
      readonly url: string | undefined;
      readonly ready: ReturnType<typeof stagePublicationShaders>['ready'];
    }
  | undefined;

export function adoptStagedRenderShaders(staged: NonNullable<typeof stagedShaderCatalog>): void {
  stagedShaderCatalog = staged;
}

let completing: Promise<void> = Promise.resolve();
// Credit order of the admitted frames. A frame is credited after its
// predecessor's credit, never after the predecessor's held retirement.
let crediting: Promise<void> = Promise.resolve();
let attachment: RecorderAttachment | undefined;
/** Set when the recorder attaches to the kernel's own WebGPU device and wraps no RHI. */
let recorderDeviceObserver: ConstructWorkerRendererHostParams['gpuDeviceObserver'];
let rendererBackendSelection: ExecutionRenderBackendSelection | undefined;
let capture: RhiCapture | undefined;
let captureBoundary: ReturnType<RecorderAttachment['frameBoundary']> | undefined;
interface CaptureDrawTransaction {
  readonly recordingGenerations: number[];
}
interface WorkerCaptureRequest {
  readonly controller: AbortController;
  readonly frame: Promise<RhiRemoteCaptureCompletion>;
  readonly resolveFrame: (frame: RhiRemoteCaptureCompletion) => void;
  captureGeneration: number | undefined;
  draw: CaptureDrawTransaction | undefined;
  boundaryCount: number;
  settled: boolean;
}
let activeCaptureDraw: CaptureDrawTransaction | undefined;
let gpuPassTimingEnabled = false;
/** Frames this session rendered without timing because every timing slot was in flight. */
let gpuPassTimingSkippedFrames = 0;
const terrainReceipts = new Map<number, FrameReceipt>();
const captureRequests = new Map<number, WorkerCaptureRequest>();
let synchronizeFeatures: (features: RenderPublication['features']) => Promise<void> =
  async () => {};
let geometryRequest:
  | (Extract<RenderWorkerInput, { kind: 'geometry-observe-next' }> & {
      cancelled: boolean;
      started: boolean;
    })
  | undefined;
let viewportHit: { id: number; controller: AbortController } | undefined;
let hdrRequest:
  | (Extract<RenderWorkerInput, { kind: 'hdr-observe-next' }> & {
      cancelled: boolean;
      started: boolean;
    })
  | undefined;

function closeVideoFrames(message: DrawMessage): void {
  for (const row of message.publication.side?.videoFrames ?? []) row.frame.close();
  for (const row of message.publication.side?.canvasFrames ?? []) row.frame?.close();
}

function unavailableCaptureFrame(
  reason: Extract<RhiRemoteCaptureCompletion, { status: 'unavailable' }>['reason'],
): RhiRemoteCaptureCompletion {
  return { status: 'unavailable', reason };
}

function settleCaptureRequest(
  request: WorkerCaptureRequest,
  frame: RhiRemoteCaptureCompletion,
): void {
  if (request.settled) return;
  request.settled = true;
  request.resolveFrame(frame);
}

function invalidateCaptureRequests(): void {
  for (const request of captureRequests.values()) {
    request.controller.abort();
    settleCaptureRequest(request, unavailableCaptureFrame('capture-invalidated'));
  }
}

function captureTimingForReceipt(
  timingResult: Awaited<ReturnType<Renderer['observe']>> | undefined,
): GpuPassTimingObservation | undefined {
  const timing = timingResult?.ok === true ? timingResult.value.timings : undefined;
  if (timing?.status !== 'failed') return timing;
  // A failed observation may carry latestKnownGood from an older receipt.
  // Preserve the failure and its reason without transporting that stale frame.
  return { status: 'failed', error: timing.error };
}

function settleCaptureDraw(
  draw: CaptureDrawTransaction | undefined,
  receipt: FrameReceipt,
  timingResult: Awaited<ReturnType<Renderer['observe']>> | undefined,
): void {
  if (draw === undefined) return;
  for (const request of captureRequests.values()) {
    if (request.settled || request.draw !== draw) continue;
    const captureGeneration = request.captureGeneration;
    if (
      request.controller.signal.aborted ||
      captureGeneration === undefined ||
      attachment?.captureGeneration !== captureGeneration
    ) {
      settleCaptureRequest(request, unavailableCaptureFrame('capture-invalidated'));
      continue;
    }
    if (request.boundaryCount !== 1) {
      settleCaptureRequest(request, unavailableCaptureFrame('multiple-submits'));
      continue;
    }
    if (
      draw.recordingGenerations.filter((generation) => generation === captureGeneration).length !==
      1
    ) {
      settleCaptureRequest(request, unavailableCaptureFrame('multiple-submits'));
      continue;
    }
    const gpuPassTiming = captureTimingForReceipt(timingResult);
    settleCaptureRequest(request, {
      status: 'remote-complete',
      receipt: {
        frameId: receipt.frameId,
        deviceGeneration: receipt.deviceGeneration,
        ...(receipt.configurationRevision === undefined
          ? {}
          : { configurationRevision: receipt.configurationRevision }),
        ...(receipt.graphGeneration === undefined
          ? {}
          : { graphGeneration: receipt.graphGeneration }),
      },
      captureGeneration,
      ...(gpuPassTiming === undefined ? {} : { gpuPassTiming }),
    });
  }
}

function failCaptureDraw(draw: CaptureDrawTransaction | undefined): void {
  if (draw === undefined) return;
  for (const request of captureRequests.values()) {
    if (request.settled || request.draw !== draw) continue;
    settleCaptureRequest(
      request,
      unavailableCaptureFrame(
        request.controller.signal.aborted ||
          request.captureGeneration === undefined ||
          attachment?.captureGeneration !== request.captureGeneration
          ? 'capture-invalidated'
          : 'submit-failed',
      ),
    );
  }
}

function trackRecordingBoundary(captureGeneration: number): void {
  const draw = activeCaptureDraw;
  draw?.recordingGenerations.push(captureGeneration);
  for (const request of captureRequests.values()) {
    if (request.settled || request.captureGeneration !== captureGeneration) continue;
    if (request.controller.signal.aborted) {
      settleCaptureRequest(request, unavailableCaptureFrame('capture-invalidated'));
      continue;
    }
    request.boundaryCount += 1;
    if (request.boundaryCount > 1) {
      settleCaptureRequest(request, unavailableCaptureFrame('multiple-submits'));
      continue;
    }
    if (draw === undefined) {
      settleCaptureRequest(request, unavailableCaptureFrame('frame-unavailable'));
      continue;
    }
    request.draw = draw;
  }
}

function buildExecutionRenderBackendSelection(
  selection:
    | Awaited<ReturnType<typeof constructWorkerRendererHost>>['backendSelection']
    | undefined,
  capabilities: import('@forgeax/engine-types/internal/rhi').RhiCaps,
): ExecutionRenderBackendSelection | undefined {
  if (selection === undefined) return undefined;
  const selected =
    selection.selected === 'native-kernel' ? capabilities.backendKind : selection.selected;
  const qualityLoss: ExecutionRenderQualityLoss[] = [];
  if (!capabilities.compute) qualityLoss.push('compute');
  if (!capabilities.storageBuffer) qualityLoss.push('storage-buffer');
  if (capabilities.rgba16floatRenderable !== true) qualityLoss.push('rgba16float-renderable');
  return {
    requested: selection.requested,
    attempted: [...selection.attempted],
    selected,
    reason: selection.reason,
    ...(selection.fallbackReason === undefined ? {} : { fallbackReason: selection.fallbackReason }),
    ...(qualityLoss.length === 0 ? {} : { qualityLoss }),
  };
}

function inspectRendererDiagnostics():
  | Extract<RenderWorkerOutput, { kind: 'failed' }>['renderer']
  | undefined {
  if (renderer === undefined) return undefined;
  try {
    const inspection = renderer.inspect({ fields: ['state', 'frame', 'capabilities', 'limits'] });
    return {
      state: inspection.state,
      frameId: inspection.frame.frameId,
      capabilities: {
        backendKind: inspection.capabilities.backendKind,
        compute:
          inspection.capabilities.compute ?? inspection.capabilities.backendKind === 'webgpu',
        storageBuffer: inspection.capabilities.storageBuffer,
      },
      ...(inspection.limits === undefined ? {} : { limits: inspection.limits }),
      ...(rendererBackendSelection === undefined ? {} : { backend: rendererBackendSelection }),
    };
  } catch (cause) {
    return {
      inspectionError: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

type FailureMessage = RenderWorkerInput | InitFailureContext;

function fail(message: FailureMessage, cause: unknown): void {
  if (failed) return;
  failed = true;
  viewportHit?.controller.abort();
  activePreparationAbort?.abort();
  invalidateCaptureRequests();
  terrainReceipts.clear();
  const rendererFacts = inspectRendererDiagnostics();
  const operationError = cause as
    | RendererOperationError<'device-operation-failed'>
    | RendererOperationError<'frame-submit-rejected'>
    | undefined;
  scope.postMessage({
    kind: 'failed',
    error: workerError(cause),
    ...(rendererFacts === undefined ? {} : { renderer: rendererFacts }),
    stage: message.kind,
    ...(message.kind === 'draw'
      ? {
          publication: {
            source: message.publication.source,
            epoch: message.publication.epoch,
            revision: message.publication.revision,
            frameId: message.frameId,
          },
        }
      : {}),
    // Native destroy can fence a receipt before renderer health changes.
    recoverable:
      (operationError?.code === 'frame-submit-rejected' &&
        operationError.detail?.accepted === false) ||
      renderer?.state() === 'device-lost' ||
      (operationError?.code === 'device-operation-failed' &&
        operationError.detail?.operation === 'complete-frame' &&
        ['device-lost', 'disposed', 'stale-generation'].some(
          (code) => code === operationError.detail.cause?.code,
        )),
  });
}

function traceCompletion(
  event: 'render-own-composite-continuation' | 'render-previous-prefix-passed',
  message: DrawMessage,
  receipt: FrameReceipt,
): void {
  const sink = executionDiagnosticSink();
  if (sink === undefined) return;
  emitExecutionDiagnostic(sink, {
    event,
    worldIdentity: message.worldIdentity,
    frameId: message.frameId,
    deviceGeneration: receipt.deviceGeneration,
    source: message.publication.source,
    epoch: message.publication.epoch,
    revision: message.publication.revision,
  });
}

const discardTimingFailure = (): undefined => undefined;

function timingSlotsExhausted(observation: GpuPassTimingObservation | undefined): boolean {
  return (
    observation?.status === 'failed' && observation.error.code === 'timing-in-flight-exhausted'
  );
}

/**
 * Timestamp readback resolves after GPU completion and never holds frame
 * credit. Its result follows the frame's completion as an independent message;
 * a frame whose capture found every timing slot in flight is counted as skipped.
 */
async function deliverGpuPassTiming(
  message: DrawMessage,
  receipt: FrameReceipt,
  observedTiming: ReturnType<Renderer['observe']>,
): Promise<void> {
  let timingResult: Awaited<ReturnType<Renderer['observe']>>;
  try {
    timingResult = await observedTiming;
  } catch (cause) {
    if (!shuttingDown) fail(message, cause);
    return;
  }
  // Disposal retires the session; a readback that resolves later has no reader.
  if (failed || shuttingDown || !timingResult.ok) return;
  const gpuPassTiming = timingResult.value.timings;
  if (gpuPassTiming === undefined) return;
  if (timingSlotsExhausted(gpuPassTiming)) gpuPassTimingSkippedFrames++;
  scope.postMessage({
    kind: 'gpu-pass-timing',
    frameId: message.frameId,
    deviceGeneration: receipt.deviceGeneration,
    gpuPassTiming,
    skippedFrames: gpuPassTimingSkippedFrames,
  } satisfies RenderWorkerOutput);
}

async function completeFrame(
  message: DrawMessage,
  frameRenderer: Renderer,
  receipt: FrameReceipt,
  previous: Promise<void>,
  previousCredit: Promise<void>,
  credited: () => void,
  snapshotBoundary?: Promise<unknown>,
  meshConsumption?: CompletedMeshConsumption,
  captureDraw?: CaptureDrawTransaction,
  featureSourceCompletion?: {
    readonly completion: RenderFeatureCompletion;
    readonly observations: Promise<RenderResult<readonly FrameDomainObservation[], RenderError>>;
    readonly settleReadbackFlight: () => void;
  },
): Promise<void> {
  const submittedAt = performance.now();
  let creditReturned = false;
  try {
    // Observe this receipt immediately, before the next draw changes frame state.
    const observedTiming = gpuPassTimingEnabled
      ? frameRenderer.observe(receipt, { include: ['timings'] })
      : undefined;
    // Timing readback is delivered after credit; a failed frame never reads it.
    observedTiming?.catch(discardTimingFailure);
    // Credit feedback follows GPU completion even while a cooperative draw
    // holds completion-driven releases; teardown below still awaits completed.
    const completion = (receipt.creditCompleted ?? receipt.completed).then((result) => {
      if (!result.ok) {
        // Preserve the target receipt failure before worker teardown invalidates
        // any other capture requests.
        failCaptureDraw(captureDraw);
        throw result.error;
      }
      return undefined;
    });
    await joinRenderCompletion(completion, snapshotBoundary);
    // A capture reports its receipt timing; it never holds this frame's credit.
    if (observedTiming === undefined) settleCaptureDraw(captureDraw, receipt, undefined);
    else if (captureDraw !== undefined)
      void observedTiming.then(
        (timingResult) => settleCaptureDraw(captureDraw, receipt, timingResult),
        () => failCaptureDraw(captureDraw),
      );
    traceCompletion('render-own-composite-continuation', message, receipt);
    // Composite receipts/readbacks can finish out of order. The publisher and
    // Host advance only the contiguous completed prefix, never a newer frame.
    // The prefix is the predecessor's credit: its retirement still waits for
    // completion-driven releases a cooperative draw holds until it ends.
    await previousCredit;
    traceCompletion('render-previous-prefix-passed', message, receipt);
    if (failed) return;
    const buffers = renderPublicationTransfers(message.publication);
    let featureTextureReadbacks: readonly FeatureTextureObservation[] | undefined;
    let featureTextureReadbackError: SerializedRenderError | undefined;
    if (featureSourceCompletion !== undefined) {
      const identity = featureSourceCompletion.completion;
      if (
        identity.frameId !== receipt.frameId ||
        identity.deviceGeneration !== receipt.deviceGeneration ||
        identity.graphGeneration !== receipt.graphGeneration
      )
        throw new RenderPublicationError({
          reason: 'identity',
          subject: 'feature texture observations differ from the returned draw receipt',
        });
      try {
        const observed = await featureSourceCompletion.observations;
        if (!observed.ok)
          featureTextureReadbackError = {
            code: observed.error.code,
            expected: observed.error.expected,
            hint: observed.error.hint,
            detail:
              'detail' in observed.error ? serializableDetail(observed.error.detail) : undefined,
          };
        else {
          const rows = observed.value.filter(
            (row): row is FeatureTextureObservation => row.domain === 'feature-texture',
          );
          if (rows.length > 0)
            featureTextureReadbacks = rows.map((row) => ({
              ...row,
              bytes: transferable(row.bytes),
            }));
        }
      } catch (cause) {
        featureTextureReadbackError = {
          code: 'observation-unavailable',
          expected: 'the requested feature texture readback completes for its submitted frame',
          hint: 'inspect the original cause and retry the feature texture readback',
          detail: serializableDetail(cause),
        };
      }
    }
    const frame = withCompletedFrameEvidence(
      {
        kind: 'frame-complete',
        worldIdentity: message.worldIdentity,
        frameId: message.frameId,
        deviceGeneration: receipt.deviceGeneration,
        presentation: receipt.presentation,
        engineUpdateMs: 0,
        kernelWaitMs: 0,
        renderSubmitToCompleteMs: performance.now() - submittedAt,
      } as const,
      receipt,
    );
    const publishCompletion = () => {
      let transfers = buffers;
      if (featureTextureReadbacks !== undefined || meshConsumption !== undefined) {
        const owned = new Set(buffers);
        for (const row of featureTextureReadbacks ?? []) {
          if (row.bytes.buffer instanceof ArrayBuffer) owned.add(row.bytes.buffer);
        }
        if (meshConsumption?.bindings.buffer instanceof ArrayBuffer)
          owned.add(meshConsumption.bindings.buffer);
        transfers = Array.from(owned);
      }
      const completedGi = readLocalGiDiagnostics(renderer);
      scope.postMessage(
        {
          kind: 'completed',
          identity: { source: message.publication.source, epoch: message.publication.epoch },
          completion: {
            frameId: receipt.frameId,
            deviceGeneration: receipt.deviceGeneration,
            ...(receipt.configurationRevision === undefined
              ? {}
              : { configurationRevision: receipt.configurationRevision }),
            ...(receipt.graphGeneration === undefined
              ? {}
              : { graphGeneration: receipt.graphGeneration }),
          },
          revision: message.publication.revision,
          buffers,
          ...(featureTextureReadbacks === undefined ? {} : { featureTextureReadbacks }),
          ...(featureTextureReadbackError === undefined ? {} : { featureTextureReadbackError }),
          ...(meshConsumption === undefined ? {} : { meshConsumption }),
          ...(completedGi === undefined ? {} : { gi: completedGi }),
          frame,
        },
        transfers,
      );
      hostPort?.postMessage({
        kind: 'render-complete',
        epoch: message.publication.epoch,
        frame,
        ...(completedGi === undefined ? {} : { gi: completedGi }),
      });
    };
    publishCompletion();
    // The Host may admit the next frame now; its draw can arrive during a
    // checkpoint of the current draw, before this receipt is fully retired.
    creditReturned = true;
    framesInFlight--;
    credited();
    scheduleClosedLevelRows();
    if (observedTiming !== undefined) void deliverGpuPassTiming(message, receipt, observedTiming);
  } catch (cause) {
    // A failed successor must stop admission even while an older receipt waits.
    fail(message, cause);
  } finally {
    // A frame that returns no credit still passes the prefix to its successor.
    credited();
    try {
      featureSourceCompletion?.settleReadbackFlight();
    } catch (cause) {
      fail(message, cause);
    }
    // Observation failure cannot let disposal outrun this frame or its predecessor.
    const retirement = await drainRenderCompletion(receipt.completed, previous);
    // Credit follows the GPU work alone, so a retirement-only failure reports here.
    if (creditReturned && retirement?.ok === false) fail(message, retirement.error);
    closeVideoFrames(message);
    unretiredReceipts--;
    if (!creditReturned) framesInFlight--;
  }
}

type InitMessage = Extract<RenderWorkerInput, { kind: 'init' }>;
interface InitFailureContext {
  readonly kind: 'init';
  readonly identity: InitMessage['identity'];
}
type InspectMessage = Extract<RenderWorkerInput, { kind: 'inspect' }>;
type CaptureMessage = Extract<RenderWorkerInput, { kind: 'capture' }>;
type GeometryRequest = NonNullable<typeof geometryRequest>;
type HdrRequest = NonNullable<typeof hdrRequest>;

function createInitFailureContext(message: InitMessage): InitFailureContext {
  return { kind: 'init', identity: { ...message.identity } };
}

type ObserveKind = 'geometry' | 'hdr';
type ObserveRequest<K extends ObserveKind> = Extract<
  RenderWorkerInput,
  { kind: K extends 'geometry' ? 'geometry-observe-next' : 'hdr-observe-next' }
> & { cancelled: boolean; started: boolean };

function receiveObserveCancel(kind: ObserveKind, requestId: number): void {
  const current = kind === 'geometry' ? geometryRequest : hdrRequest;
  if (current?.requestId !== requestId) return;
  current.cancelled = true;
  if (!current.started) {
    if (kind === 'geometry') geometryRequest = undefined;
    else hdrRequest = undefined;
  }
}

function receiveObserveNext(
  kind: ObserveKind,
  message: Extract<RenderWorkerInput, { kind: 'geometry-observe-next' | 'hdr-observe-next' }>,
): void {
  const current = kind === 'geometry' ? geometryRequest : hdrRequest;
  if (
    current !== undefined ||
    renderer === undefined ||
    publicationIdentity === undefined ||
    publicationIdentity.source !== message.identity.source ||
    publicationIdentity.epoch !== message.identity.epoch ||
    inspectionWorldIdentity !== message.worldIdentity
  ) {
    scope.postMessage({
      kind: kind === 'geometry' ? 'geometry-observation-result' : 'hdr-observation-result',
      requestId: message.requestId,
      identity: message.identity,
      worldIdentity: message.worldIdentity,
      result: rendererInspectionFailure(current === undefined ? 'not-ready' : 'request-limit'),
    } as RenderWorkerOutput);
    return;
  }
  const entry = { ...message, cancelled: false, started: false };
  if (kind === 'geometry') geometryRequest = entry as ObserveRequest<'geometry'>;
  else hdrRequest = entry as ObserveRequest<'hdr'>;
}

/** Teardown milestones from the actual cleanup awaits, with no acceptance projection. */
function traceDisposal(
  stage:
    | 'initialization'
    | 'draw'
    | 'retirement'
    | 'mesh-release'
    | 'renderer-destroy'
    | 'recorder-destroy'
    | 'ack',
): void {
  // Bounded teardown evidence survives a forced Worker termination. It does
  // not publish a receipt or change the cleanup owner, order or deadline.
  console.warn(
    JSON.stringify({
      kind: 'render-worker-disposal',
      owner: 'render',
      stage,
      identity: publicationIdentity,
      worldIdentity: inspectionWorldIdentity,
      preparing: activePreparationAbort !== undefined,
      drawing: drawing !== undefined,
      queued: queued.length,
      framesInFlight,
      unretiredReceipts,
    }),
  );
}

/** Disposes mesh residency, Renderer and recorder in order; returns the first cleanup failure. */
async function disposeRenderResources(): Promise<unknown> {
  let cleanupFailure: unknown;
  try {
    await levelDeviceWork?.dispose();
    closedLevelRows?.dispose();
  } catch (cause) {
    cleanupFailure = cause;
  }
  try {
    traceDisposal('mesh-release');
    await meshResidency?.dispose();
  } catch (cause) {
    cleanupFailure ??= cause;
  }
  try {
    await disposeRenderAssetPlugins?.();
    disposeRenderAssetPlugins = undefined;
  } catch (cause) {
    cleanupFailure ??= cause;
  }
  try {
    traceDisposal('renderer-destroy');
    const disposed = await renderer?.dispose();
    if (disposed?.ok === false) throw disposed.error;
  } catch (cause) {
    cleanupFailure ??= cause;
  }
  try {
    traceDisposal('recorder-destroy');
    await attachment?.dispose();
  } catch (cause) {
    cleanupFailure ??= cause;
  }
  taskClient?.dispose();
  taskClient = undefined;
  try {
    renderProfiler?.activeSession()?.finish();
  } catch {}
  renderProfilerCatalog?.();
  renderProfilerCatalog = undefined;
  renderProfilerRenderCatalog?.();
  renderProfilerRenderCatalog = undefined;
  renderProfiler = undefined;
  renderProfileCaptureId = undefined;
  renderProfileFrameIds = [];
  return cleanupFailure;
}

async function receiveDispose(): Promise<void> {
  terrainReceipts.clear();
  shuttingDown = true;
  viewportHit?.controller.abort();
  pendingClosedLevelRows.length = 0;
  closedLevelTurns.dispose();
  activePreparationAbort?.abort();
  invalidateCaptureRequests();
  try {
    traceDisposal('initialization');
    await initializing;
    traceDisposal('draw');
    await drawing;
    traceDisposal('retirement');
    await completing;
    const cleanupFailure = await disposeRenderResources();
    if (cleanupFailure !== undefined) throw cleanupFailure;
    traceDisposal('ack');
    scope.postMessage({ kind: 'disposed' });
  } catch (cause) {
    console.error('[render-worker-disposal-failed]', serializableDetail(cause));
    scope.postMessage({ kind: 'disposed', error: serializableDetail(cause) });
  } finally {
    unsubscribeRenderer?.();
    unsubscribeRenderer = undefined;
    featureTaskTurns.dispose();
    scope.close();
  }
}

async function receiveMeshControl(
  message: Extract<RenderWorkerInput, { kind: 'mesh-reserve' | 'mesh-prepare' | 'mesh-release' }>,
): Promise<void> {
  // Capture at receipt, before initialization or any later draw can advance the cut.
  const through = drawControls.cut;
  try {
    await initializing;
    const start = async () => {
      if (failed || shuttingDown) return;
      if (meshResidency === undefined) throw new Error('Render mesh receiver is not ready');
      await meshResidency.receive(message);
    };
    if (renderTaskYield === 'features') await drawControls.after(through, start);
    else await start();
  } catch (cause) {
    fail(message, cause);
  }
}

function inspectionResult(message: InspectMessage): ReturnType<typeof readRendererInspection> {
  const current = publicationIdentity;
  const matched =
    current !== undefined &&
    current.source === message.identity.source &&
    current.epoch === message.identity.epoch &&
    inspectionWorldIdentity === message.worldIdentity;
  if (!matched) return rendererInspectionFailure('stale-session');
  return failed || shuttingDown || !readyAnnounced
    ? rendererInspectionFailure('not-ready')
    : readRendererInspection(renderer, undefined, message);
}

function receiveViewportHit(message: Extract<RenderWorkerInput, { kind: 'viewport-hit' }>): void {
  const current = publicationIdentity;
  const send = (result: import('@forgeax/engine-render').ViewportHitResult) =>
    scope.postMessage({
      kind: 'viewport-hit-result',
      requestId: message.requestId,
      identity: message.identity,
      result,
    } satisfies RenderWorkerOutput);
  if (
    current?.source !== message.identity.source ||
    current.epoch !== message.identity.epoch ||
    inspectionWorldIdentity !== message.request.worldIdentity ||
    failed ||
    shuttingDown
  ) {
    send({ kind: 'stale', reason: 'render-session' });
    return;
  }
  const pick = renderer?.requestViewportHit;
  if (!pick) {
    send({ kind: 'unavailable', reason: 'backend' });
    return;
  }
  viewportHit?.controller.abort();
  const work = { id: message.requestId, controller: new AbortController() };
  viewportHit = work;
  void pick(message.request, work.controller.signal)
    .then(send, () => send({ kind: 'unavailable', reason: 'hit-pass' }))
    .finally(() => {
      if (viewportHit === work) viewportHit = undefined;
    });
}

async function receive(message: RenderWorkerInput): Promise<void> {
  if (message.kind === 'viewport-hit-cancel') {
    if (viewportHit?.id === message.requestId) viewportHit.controller.abort();
    return;
  }
  if (message.kind === 'viewport-hit') return receiveViewportHit(message);
  if (message.kind === 'geometry-observe-cancel')
    return receiveObserveCancel('geometry', message.requestId);
  if (message.kind === 'geometry-observe-next') return receiveObserveNext('geometry', message);
  if (message.kind === 'hdr-observe-cancel') return receiveObserveCancel('hdr', message.requestId);
  if (message.kind === 'hdr-observe-next') return receiveObserveNext('hdr', message);
  if (message.kind === 'dispose') return receiveDispose();
  if (
    message.kind === 'mesh-reserve' ||
    message.kind === 'mesh-prepare' ||
    message.kind === 'mesh-release'
  )
    return receiveMeshControl(message);
  if (message.kind === 'inspect') {
    sendRendererInspection(scope, message, inspectionResult(message));
    return;
  }
  if (failed || shuttingDown) {
    if (message.kind === 'draw') {
      closeVideoFrames(message);
      framesInFlight--;
    }
    return;
  }
  if (message.kind === 'draw') return receiveDraw(message);
  return receiveActiveOperation(message);
}

async function receiveActiveOperation(message: RenderWorkerInput): Promise<void> {
  try {
    switch (message.kind) {
      case 'terrain-height':
        return await receiveTerrainHeight(message);
      case 'bounds':
        receiveBounds(message);
        return;
      case 'capture-cancel':
        receiveCaptureCancel(message.requestId);
        return;
      case 'memory-pressure':
        trimRetainedBytes();
        return;
      case 'capture':
        return await receiveCapture(message);
      case 'profile-start':
        receiveProfileStart(message);
        return;
      case 'profile-finish':
        return await receiveProfileFinish(message);
      case 'init':
        return await receiveInit(message);
    }
  } catch (cause) {
    fail(message, cause);
  }
}

function receiveConfiguration(message: ConfigurationApplyRequest): void {
  freezeConfiguration(message.plan);
  const result =
    renderer === undefined ||
    failed ||
    shuttingDown ||
    currentConfiguration?.revision !== message.previousRevision ||
    message.plan.revision <= message.previousRevision ||
    inspectionWorldIdentity !== message.worldIdentity
      ? {
          ok: false as const,
          error: staleConfiguration('the Render realm or configuration revision changed'),
        }
      : applyRenderConfiguration(renderer, message.plan);
  if (result.ok) {
    currentConfiguration = message.plan;
    renderPipelineCapacity = renderPipelineCapacityOf(
      initialDiagnosticsPipelineCapacity,
      message.plan,
      'apply',
    );
  }
  const gi = result.ok ? readLocalGiDiagnostics(renderer) : undefined;
  scope.postMessage(configurationApplyResponse(message, result, gi));
}

function receiveBounds(message: Extract<RenderWorkerInput, { kind: 'bounds' }>): void {
  scope.postMessage({
    kind: 'bounds-result',
    requestId: message.requestId,
    bounds:
      publicationIdentity === undefined
        ? undefined
        : renderer?.bounds(publicationIdentity, message.entity),
  });
}

async function receiveTerrainHeight(
  message: Extract<RenderWorkerInput, { kind: 'terrain-height' }>,
): Promise<void> {
  const receipt = terrainReceipts.get(message.frameId);
  const result =
    receipt === undefined
      ? {
          ok: false as const,
          error: {
            code: 'terrain-query-unavailable' as const,
            expected: 'a retained exact submitted frame from this Worker generation',
            hint: 'query a recent frame in the current Render Worker session',
            detail: { field: 'frameId', actual: message.frameId },
          },
        }
      : await querySubmittedTerrainHeight(receipt, message.request);
  scope.postMessage({ kind: 'terrain-height-result', requestId: message.requestId, result });
}

function receiveCaptureCancel(requestId: number): void {
  const request = captureRequests.get(requestId);
  if (request !== undefined) {
    request.controller.abort();
    settleCaptureRequest(request, unavailableCaptureFrame('capture-invalidated'));
  }
}

function createCaptureRequest(): WorkerCaptureRequest {
  let resolveFrame!: (frame: RhiRemoteCaptureCompletion) => void;
  return {
    controller: new AbortController(),
    frame: new Promise((resolve) => {
      resolveFrame = resolve;
    }),
    resolveFrame: (frame) => resolveFrame(frame),
    captureGeneration: undefined,
    draw: undefined,
    boundaryCount: 0,
    settled: false,
  };
}

async function receiveCapture(message: CaptureMessage): Promise<void> {
  if (capture === undefined) {
    scope.postMessage({
      kind: 'capture-result',
      requestId: message.requestId,
      result: {
        ok: false,
        error: makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: 'Render Worker recorder is disabled',
        }),
      },
    });
    return;
  }
  const request = createCaptureRequest();
  captureRequests.set(message.requestId, request);
  const previousGeneration = attachment?.captureGeneration;
  const captureResult = capture.captureFrame({
    ...message.options,
    signal: request.controller.signal,
  });
  const currentGeneration = attachment?.captureGeneration;
  request.captureGeneration =
    currentGeneration !== undefined && currentGeneration !== previousGeneration
      ? currentGeneration
      : undefined;
  const result = await captureResult;
  if (!result.ok) {
    captureRequests.delete(message.requestId);
    scope.postMessage({
      kind: 'capture-result',
      requestId: message.requestId,
      result: { ok: false, error: result.error },
    });
    return;
  }
  if (request.boundaryCount === 0)
    settleCaptureRequest(request, unavailableCaptureFrame('frame-unavailable'));
  const submittedFrame = await request.frame;
  captureRequests.delete(message.requestId);
  const bytes = transferable(result.value.bytes);
  scope.postMessage(
    {
      kind: 'capture-result',
      requestId: message.requestId,
      result: { ok: true, value: { kind: 'rhi-tape', bytes, submittedFrame } },
    },
    [bytes.buffer],
  );
}

function adoptInitPolicies(message: InitMessage): void {
  canvas = message.canvas;
  hostPort = message.hostPort;
  taskClient?.dispose();
  taskClient = message.taskPort === undefined ? undefined : createTaskClient(message.taskPort);
  geometryLane = message.geometryLane;
  renderTaskYield = message.renderTaskYield ?? 'none';
  initialDiagnosticsPipelineCapacity = message.renderPipelineCapacity;
  renderPipelineCapacity = renderPipelineCapacityOf(
    message.renderPipelineCapacity,
    message.startup,
  );
  gpuPassTimingEnabled = message.gpuPassTiming !== undefined;
  gpuPassTimingSkippedFrames = 0;
}

/** A frame's commands were submitted: count it for an open capture and close the tape. */
function recorderFrameBoundary(): void {
  const current = attachment;
  if (current === undefined) return;
  const captureGeneration = current.captureGeneration;
  if (current.isRecordingCapture(captureGeneration)) trackRecordingBoundary(captureGeneration);
  captureBoundary = current.frameBoundary();
}

let renderProfiler: Profiler | undefined;
let renderProfilerCatalog: (() => void) | undefined;
let renderProfilerRenderCatalog: (() => void) | undefined;
let renderProfileOriginEpochMs = 0;
let renderProfileLastMicros = 0;
let renderProfileCaptureId: string | undefined;
let renderProfileFrameIds: number[] = [];

function receiveProfileStart(message: Extract<RenderWorkerInput, { kind: 'profile-start' }>): void {
  if (renderProfiler === undefined) return;
  try {
    renderProfiler.activeSession()?.finish();
  } catch {}
  renderProfileOriginEpochMs = message.originEpochMs;
  renderProfileLastMicros = 0;
  renderProfileCaptureId = message.captureId;
  renderProfileFrameIds = [];
  renderProfiler.startCapture({
    frameLimit: message.limits.frameLimit,
    eventLimit: Math.max(message.limits.eventLimit, message.limits.frameLimit * 64, 16_384),
    detail: message.limits.detail ?? 'nested',
  });
}

async function receiveProfileFinish(
  message: Extract<RenderWorkerInput, { kind: 'profile-finish' }>,
): Promise<void> {
  // Drain any in-flight or queued draws so all frames issued before finish are captured.
  try {
    await drawing;
  } catch {}
  let capture: ProfileCapture | undefined;
  if (renderProfiler !== undefined) {
    const active = renderProfiler.activeSession();
    const finished = active?.finish();
    const raw = finished?.ok ? finished.value : renderProfiler.latestCapture();
    if (raw !== undefined) {
      const frameMap = renderProfileFrameIds;
      const records = raw.records.map((record) => ({
        ...record,
        frameId: frameMap[record.frameId - 1] ?? record.frameId,
      }));
      capture = {
        ...raw,
        records,
      };
    }
  }
  renderProfileCaptureId = undefined;
  renderProfileFrameIds = [];
  scope.postMessage({
    kind: 'profile-result',
    requestId: message.requestId,
    capture,
  } satisfies RenderWorkerOutput);
}

function initRendererOptions(
  message: InitMessage,
  prepared: PreparedExecutionBootstrap,
): RendererOptions {
  return {
    publicationSource: message.identity,
    ...(taskClient === undefined ? {} : { tasks: taskClient }),
    ...(renderProfiler === undefined ? {} : { profiler: renderProfiler }),
    maxRenderShortSide: message.startup?.settings.rendering?.view?.maxRenderShortSide ?? 0,
    ...rendererStartupFields(message, RENDER_HOST_FIELDS),
    ...rendererStartupFields(message, [
      'shadowWorkload',
      'gpuPassTiming',
      'featureTextureReadbackBudgetBytes',
    ]),
    ...(message.startup === undefined
      ? {}
      : {
          standardProfile: message.startup.rendering.profile,
        }),
    ...(prepared.features === undefined ? {} : { features: prepared.features }),
    ...(prepared.ssrIdentity === undefined ? {} : { ssrIdentity: prepared.ssrIdentity }),
  };
}

function initBundlerOptions(message: InitMessage): BundlerOptions {
  return createWorkerBundlerOptions(message) ?? {};
}

function isDeviceLostLifecycle(error: SerializedRenderError): boolean {
  if (!readyAnnounced || renderer?.state() !== 'device-lost') return false;
  if ((error.code as string) === 'device-lost') return true;
  const detail = error.detail;
  return (
    error.code === 'device-operation-failed' &&
    typeof detail === 'object' &&
    detail !== null &&
    'operation' in detail &&
    detail.operation === 'renderer-event' &&
    'cause' in detail &&
    typeof detail.cause === 'object' &&
    detail.cause !== null &&
    'code' in detail.cause &&
    detail.cause.code === 'device-lost'
  );
}

function forwardRendererError(
  message: InitFailureContext,
  rendererError: Extract<
    Parameters<Parameters<Renderer['subscribe']>[0]>[0],
    { kind: 'error' }
  >['error'],
): void {
  let error: SerializedRenderError | undefined;
  let detailSerialized = false;
  try {
    error = {
      code: rendererError.code,
      expected: rendererError.expected,
      hint: rendererError.hint,
      detail: undefined,
    };
    error = {
      ...error,
      detail: 'detail' in rendererError ? serializableDetail(rendererError.detail) : undefined,
    };
    detailSerialized = true;
    if (!readyAnnounced || isDeviceLostLifecycle(error)) {
      fail(message, error);
      return;
    }
    const rendererFacts = inspectRendererDiagnostics();
    scope.postMessage({
      kind: 'renderer-error',
      identity: message.identity,
      error,
      ...(rendererFacts === undefined ? {} : { renderer: rendererFacts }),
    });
  } catch (cause) {
    const bridgeError = {
      code: 'render-error-forwarding-failed',
      expected: 'Render Worker delivers the public Renderer error',
      hint: 'inspect the error transport cause',
      detail: { rendererError: error, detailSerialized, cause: workerError(cause) },
    };
    if (!failed) {
      fail(message, bridgeError);
      return;
    }
    // Initialization fail() latched before its first post threw.
    // Attempt the terminal bridge message once, without resetting admission.
    scope.postMessage({
      kind: 'failed',
      error: bridgeError,
      stage: message.kind,
      recoverable: false,
    });
  }
}

function createRendererErrorListener(
  failureContext: InitFailureContext,
): Parameters<Renderer['subscribe']>[0] {
  const listener: Parameters<Renderer['subscribe']>[0] = (event) => {
    if (event.kind !== 'error' || shuttingDown || failed) return;
    forwardRendererError(failureContext, event.error);
  };
  return listener;
}

type RenderFeatureHost = RendererHostAssembly['featureHost'];
type PublishedFeatureRow = RenderPublication['features'][number];

/**
 * Adopts one published fullscreen declaration; an installed feature whose
 * declaration changed is uninstalled so the reconciliation pass reinstalls it.
 */
async function adoptFullscreenDeclaration(
  featureHost: RenderFeatureHost,
  declared: Map<string, RenderFeature<unknown>>,
  active: Set<string>,
  fullscreen: NonNullable<PublishedFeatureRow['fullscreen']>,
): Promise<void> {
  const previous = declared.get(fullscreen.identity);
  if (previous !== undefined) {
    const declaration = fullscreenRenderFeatureDeclaration(previous);
    if (declaration === undefined)
      throw new Error('Conflicting published fullscreen RenderFeature declaration');
    if (JSON.stringify(declaration) === JSON.stringify(fullscreen)) return;
    if (active.has(fullscreen.identity)) {
      const removed = await featureHost.uninstallRenderFeature(previous);
      if (!removed.ok) throw removed.error;
      active.delete(fullscreen.identity);
    }
  }
  declared.set(fullscreen.identity, createFullscreenRenderFeature(fullscreen));
}

function createFeatureSynchronizer(
  featureHost: RenderFeatureHost,
  features: readonly RenderFeature<unknown>[] | undefined,
): (rows: RenderPublication['features']) => Promise<void> {
  const declared = new Map<string, RenderFeature<unknown>>(
    (features ?? []).map((feature) => [feature.identity, feature]),
  );
  const active = new Set(declared.keys());
  return async (rows) => {
    const identities = new Set(rows.map((row) => row.identity));
    for (const row of rows) {
      if (row.fullscreen === undefined) continue;
      if (row.fullscreen.identity !== row.identity)
        throw new Error('Conflicting published fullscreen RenderFeature identity');
      await adoptFullscreenDeclaration(featureHost, declared, active, row.fullscreen);
    }
    for (const feature of declared.values()) {
      if (identities.has(feature.identity) === active.has(feature.identity)) continue;
      const result = identities.has(feature.identity)
        ? await featureHost.installRenderFeature(feature)
        : await featureHost.uninstallRenderFeature(feature);
      if (!result.ok) throw result.error;
      if (identities.has(feature.identity)) active.add(feature.identity);
      else active.delete(feature.identity);
    }
  };
}

function notifyKernelDeviceAdmitted(message: InitMessage, activeRenderer: Renderer): void {
  if (message.startup?.rendering.profile.renderPath !== 'forward' || failed || shuttingDown) {
    return;
  }
  const inspection = activeRenderer.inspect();
  if (inspection.capabilities.backendKind !== 'webgpu') return;
  const maxSampledTexturesPerShaderStage = inspection.limits?.maxSampledTexturesPerShaderStage;
  scope.postMessage({
    kind: 'device-admitted',
    identity: message.identity,
    capabilities: inspection.capabilities,
    ...(maxSampledTexturesPerShaderStage === undefined ? {} : { maxSampledTexturesPerShaderStage }),
  });
}

function extractPreparedRenderPluginOptions(prepared: PreparedExecutionBootstrap): {
  readonly renderPlugins?: PreparedExecutionBootstrap['renderPlugins'];
  readonly targetCapabilities?: PreparedExecutionBootstrap['targetCapabilities'];
} {
  return {
    ...(prepared.renderPlugins === undefined ? {} : { renderPlugins: prepared.renderPlugins }),
    ...(prepared.targetCapabilities === undefined
      ? {}
      : { targetCapabilities: prepared.targetCapabilities }),
  };
}

function initWorkerRenderProfiler(profilerFactory?: (options?: ProfilerOptions) => Profiler): void {
  if (profilerFactory === undefined) {
    renderProfiler = undefined;
    renderProfilerCatalog = undefined;
    renderProfilerRenderCatalog = undefined;
    return;
  }
  renderProfiler = profilerFactory({
    clock: {
      nowMicros() {
        const current = Math.max(
          0,
          Math.floor(
            (performance.timeOrigin + performance.now() - renderProfileOriginEpochMs) * 1000,
          ),
        );
        renderProfileLastMicros = Math.max(renderProfileLastMicros, current);
        return renderProfileLastMicros;
      },
    },
  });
  const registered = renderProfiler.registerPhaseCatalog('app', APP_PHASE_CATALOG);
  renderProfilerCatalog = registered.ok ? registered.value : undefined;
  const registeredRender = renderProfiler.registerPhaseCatalog('render', RENDER_PHASE_CATALOG);
  renderProfilerRenderCatalog = registeredRender.ok ? registeredRender.value : undefined;
}

function makeWorkerDeviceAdmittedHandler(
  identity: InitMessage['identity'],
): NonNullable<WorkerRendererHostBundlerOptions>['onDeviceAdmitted'] {
  return ({ caps, limits }) => {
    if (caps.backendKind !== 'webgpu' || failed || shuttingDown) return;
    const maxSampledTexturesPerShaderStage = limits.maxSampledTexturesPerShaderStage;
    scope.postMessage({
      kind: 'device-admitted',
      identity,
      capabilities: caps,
      ...(maxSampledTexturesPerShaderStage === undefined
        ? {}
        : { maxSampledTexturesPerShaderStage }),
    });
  };
}

async function resolveWorkerBundlerOptions(
  message: InitMessage,
): Promise<WorkerRendererHostBundlerOptions> {
  const staged = stagedShaderCatalog;
  stagedShaderCatalog = undefined;
  const admittedShaderCatalog =
    staged !== undefined && staged.url === message.shaderManifestUrl
      ? await staged.ready
      : undefined;
  const onDeviceAdmitted =
    message.startup?.rendering.profile.renderPath === 'forward'
      ? makeWorkerDeviceAdmittedHandler(message.identity)
      : undefined;
  return {
    ...initBundlerOptions(message),
    ...(admittedShaderCatalog === undefined ? {} : { admittedShaderCatalog }),
    ...(onDeviceAdmitted === undefined ? {} : { onDeviceAdmitted }),
  };
}

function adaptConstructedWorkerRenderer(
  message: InitMessage,
  preparedValue: { readonly features?: unknown; readonly water?: unknown },
  constructed: Awaited<ReturnType<typeof constructWorkerRendererHost>>,
): { readonly activeRenderer: Renderer; readonly levelHost: PublishedLevelHost | undefined } {
  syncRendererStartupProfileForBackend(constructed.renderer, message.startup);
  let activeRenderer = constructed.renderer;
  let levelHost: PublishedLevelHost | undefined;
  if (constructed.architecture === 'kernel' && constructed.kernelHost !== undefined) {
    const adapted = createKernelPublishedRendererAdapter({
      baseRenderer: constructed.renderer,
      assets: constructed.assets,
      identity: message.identity,
      dynamicGeometryMeshBudgetBytes: message.dynamicGeometryMeshBudgetBytes,
      gpuDevice: constructed.gpuDevice,
      features: preparedValue.features as never,
      water: preparedValue.water as never,
      ...(renderProfiler === undefined ? {} : { profiler: renderProfiler }),
    });
    activeRenderer = adapted.renderer;
    levelHost = adapted.levelHost;
  }
  if (constructed.architecture === 'kernel') {
    notifyKernelDeviceAdmitted(message, activeRenderer);
  }
  return { activeRenderer, levelHost };
}

async function receiveInit(message: InitMessage): Promise<void> {
  if (renderer !== undefined || busy) throw new Error('Duplicate Render Worker initialization');
  busy = true;
  if (message.loadProgressScope !== undefined) bindLoadProgressScope(message.loadProgressScope);
  installCarriedGpuStub(message);
  adoptInitPolicies(message);
  currentConfiguration = message.startup;
  const prepared = await prepareBootstrapEntry(
    message.bootstrapUrl,
    message.bootstrapData,
    undefined,
    message.startup,
  );
  if (!prepared.ok) throw prepared.error;
  prepared.value.installRhiDebug?.();
  prepared.value.installTerrainRender?.();
  recorderDeviceObserver = undefined;
  rendererBackendSelection = undefined;
  if (message.rhiCapture === true) {
    const recorder = attachWorkerRendererRecorder(message.canvas, recorderFrameBoundary);
    attachment = recorder.attachment;
    recorderDeviceObserver = recorder.observer;
    capture = createRhiCapture(attachment);
  }
  if (message.profiler === true) initWorkerRenderProfiler(prepared.value.createProfiler);
  const rendererOptions = initRendererOptions(message, prepared.value);
  const bundler = await resolveWorkerBundlerOptions(message);
  const decoderOptions = resolveWorkerRendererDecoderOptions(prepared.value);
  const constructed = await constructWorkerRendererHost({
    canvas: message.canvas,
    rendererOptions,
    gpuStub: message.gpuStub,
    rhiCapture: message.rhiCapture,
    bundler,
    ...(recorderDeviceObserver === undefined ? {} : { gpuDeviceObserver: recorderDeviceObserver }),
    ...decoderOptions,
    ...extractPreparedRenderPluginOptions(prepared.value),
    water: prepared.value.water,
  });
  try {
    disposeRenderAssetPlugins = await mountRenderWorkerAssetPlugins(
      constructed.assets,
      prepared.value.plugins,
    );
  } catch (cause) {
    await constructed.renderer.dispose();
    throw cause;
  }
  const { activeRenderer, levelHost } = adaptConstructedWorkerRenderer(
    message,
    prepared.value,
    constructed,
  );
  renderer = activeRenderer;
  rendererShaderRegistry = constructed.assets.shaderRegistry;
  templateCompilerReady = false;
  publicationIdentity = message.identity;
  meshResidency = new RenderMeshResidency(activeRenderer, message.identity, (message) =>
    scope.postMessage(message),
  );
  inspectionWorldIdentity = message.worldIdentity;
  closedLevelRows = new RenderClosedLevelRows(
    message.identity,
    message.worldIdentity,
    (asset) => {
      const retained = levelHost?.retainAsset(message.identity, asset);
      return retained?.ok ? retained.value : undefined;
    },
    (programs) => {
      if (levelHost !== undefined) levelHost.installPrograms(programs);
      else throw new StagedMeshSourceError({ reason: 'native-bridge-unavailable' });
    },
  );
  levelDeviceWork = new RenderLevelDeviceWork(
    closedLevelRows,
    (receipt) => scope.postMessage(receipt),
    scheduleClosedLevelRows,
    levelHost?.prepareLevel,
  );
  unsubscribeRenderer = activeRenderer.subscribe(
    createRendererErrorListener(createInitFailureContext(message)),
  );
  if (message.startup === undefined) await prepared.value.configureRenderer?.(activeRenderer);
  applyRendererOrderDiagnostic(
    activeRenderer,
    message.gbufferBatchOrderDiagnostic,
    message.featureReadOnlyDepthBatchDiagnostic,
  );
  if (failed || shuttingDown) return;
  synchronizeFeatures = createFeatureSynchronizer(constructed.featureHost, prepared.value.features);
  busy = false;
  const inspection = activeRenderer.inspect();
  if (failed || shuttingDown) return;
  rendererBackendSelection = buildExecutionRenderBackendSelection(
    constructed.backendSelection,
    inspection.capabilities,
  );
  scope.postMessage({
    kind: 'ready',
    deviceGeneration: inspection.frame.deviceGeneration,
    capabilities: inspection.capabilities,
    ...(inspection.limits === undefined ? {} : { limits: inspection.limits }),
    ...(rendererBackendSelection === undefined ? {} : { backend: rendererBackendSelection }),
    gi: inspection.gi,
  });
  readyAnnounced = true;
}

// Matches IDENTITY in packages/vfx/src/render/feature/gpu-particle-publication.ts
// without adding a runtime dependency from app execution to the VFX package.
const VFX_GPU_PARTICLES_FEATURE_IDENTITY = 'forgeax.vfx-render.gpu-particles';

function publicationNeedsTemplateCompiler(publication: DrawMessage['publication']): boolean {
  return (
    publication.side?.assets?.some(
      (row) => row.materialProjection?.sourceTemplate !== undefined,
    ) === true ||
    publication.side?.features?.some(
      (feature) => feature.identity === VFX_GPU_PARTICLES_FEATURE_IDENTITY,
    ) === true
  );
}

/** Resizes the canvas, synchronizes published features and yields; false when the turn lost admission. */
async function prepareDrawTurn(message: DrawMessage, target: OffscreenCanvas): Promise<boolean> {
  if (message.width > 0 && message.height > 0) {
    if (target.width !== message.width) target.width = message.width;
    if (target.height !== message.height) target.height = message.height;
  }
  await synchronizeFeatures(message.publication.side?.features ?? []);
  if (failed || shuttingDown) return false;
  if (
    !templateCompilerReady &&
    rendererShaderRegistry !== undefined &&
    publicationNeedsTemplateCompiler(message.publication)
  ) {
    const initialized = await rendererShaderRegistry.initializeMaterialTemplateCompiler();
    if (!initialized.ok) throw initialized.error;
    templateCompilerReady = true;
    if (failed || shuttingDown) return false;
  }
  // Keep this draw in the same serial drain and retain its publication
  // credit. A real older receipt may complete during this single task turn,
  // letting its existing completion/ACK wake the Engine Worker before the
  // next synchronous Renderer.draw task occupies this Worker. Never wait for
  // that receipt: an unfinished GPU must not serialize CPU preparation.
  const yieldForCompletion =
    renderTaskYield === 'completion' ||
    (renderTaskYield === 'none' && message.groupSelection !== undefined);
  if (yieldForCompletion && unretiredReceipts > 0) {
    await yieldRenderWorkerTaskTurn();
    if (failed || shuttingDown) return false;
  }
  return true;
}

function claimGeometryRequest(): GeometryRequest | undefined {
  const geometry = geometryRequest;
  if (geometry?.cancelled) geometryRequest = undefined;
  else if (geometry !== undefined) geometry.started = true;
  return geometry;
}

function claimHdrRequest(): HdrRequest | undefined {
  const hdr = hdrRequest;
  if (hdr?.cancelled) hdrRequest = undefined;
  else if (hdr !== undefined) hdr.started = true;
  return hdr?.cancelled ? undefined : hdr;
}

/** Arm the claimed linear-HDR copy before draw; a returned failure is delivered after submit. */
function armHdrObservation(
  frameRenderer: Renderer,
  message: DrawMessage,
  hdr: HdrRequest | undefined,
): ExecutionHdrObservationResult | undefined {
  if (hdr === undefined) return undefined;
  if (!matchesGeometrySource(message, hdr)) return rendererInspectionFailure('stale-session');
  return armLinearHdr(frameRenderer);
}

/** Like geometry observation, this one-shot read holds only its own diagnostic draw turn. */
async function deliverHdrObservation(
  frameRenderer: Renderer,
  hdr: HdrRequest | undefined,
  armFailure: ExecutionHdrObservationResult | undefined,
  receipt: FrameReceipt,
): Promise<void> {
  if (hdr === undefined || hdr.cancelled) return;
  let result: ExecutionHdrObservationResult;
  try {
    result = armFailure ?? (await observeLinearHdr(frameRenderer, receipt));
    if (result.ok)
      result = { ok: true, value: { ...result.value, bytes: transferable(result.value.bytes) } };
  } catch (error) {
    result = rendererInspectionFailure('inspection', error);
  }
  if (!hdr.cancelled)
    scope.postMessage(
      {
        kind: 'hdr-observation-result',
        requestId: hdr.requestId,
        identity: hdr.identity,
        worldIdentity: hdr.worldIdentity,
        result,
      },
      result.ok ? [result.value.bytes.buffer as ArrayBuffer] : [],
    );
  if (hdrRequest === hdr) hdrRequest = undefined;
}

function publishedFrameInput(
  message: DrawMessage,
  features: SubmittedFeatureReceipt[],
  observeGeometry: boolean,
  onFeatureSourceCompleted: NonNullable<PublishedRenderFrameInput['onFeatureSourceCompleted']>,
  onPublicationAccepted: PublishedRenderFrameInput['onPublicationAccepted'],
  profileFrame: ProfileFrameToken | undefined,
): PublishedRenderFrameInput {
  let sceneIndexDemandSent = false;
  return {
    publication: adoptWorkerPublicationMaterials(message.publication),
    displayFrameId: message.frameId,
    ...(profileFrame === undefined ? {} : { profileFrame }),
    ...(observeGeometry
      ? {
          geometryObservation: true as const,
          geometryObservationSourceWorldIdentity: message.worldIdentity,
        }
      : {}),
    ...(geometryLane === undefined ? {} : { geometryLane }),
    ...(message.sourceSceneIndexDeferred !== true
      ? {}
      : {
          onSourceSceneIndexDemand: () => {
            if (sceneIndexDemandSent) return;
            sceneIndexDemandSent = true;
            scope.postMessage({
              kind: 'scene-index-demand',
              identity: { source: message.publication.source, epoch: message.publication.epoch },
              worldIdentity: message.worldIdentity,
            } satisfies RenderWorkerOutput);
          },
        }),
    onFeatureSourceSubmitted: (identity, feedback, submission) =>
      features.push({ identity, feedback, ...(submission === undefined ? {} : { submission }) }),
    onFeatureSourceCompleted,
    ...(onPublicationAccepted === undefined ? {} : { onPublicationAccepted }),
  };
}

async function drawScheduledPublication(
  frameRenderer: Renderer,
  input: PublishedRenderFrameInput,
): Promise<ReturnType<Renderer['draw']>> {
  if (frameRenderer.drawScheduled === undefined)
    throw new Error('Renderer has no cooperative preparation entry');
  const abort = new AbortController();
  activePreparationAbort = abort;
  try {
    return await frameRenderer.drawScheduled(input, {
      signal: abort.signal,
      isCurrent: () => !failed && !shuttingDown,
      checkpoint: () => (unretiredReceipts > 0 ? featureTaskTurns.yield() : Promise.resolve()),
    });
  } finally {
    if (activePreparationAbort === abort) activePreparationAbort = undefined;
  }
}

function matchesGeometrySource(
  message: DrawMessage,
  geometry: Pick<GeometryRequest, 'worldIdentity'> | undefined,
): boolean {
  return (
    geometry !== undefined &&
    message.worldIdentity === geometry.worldIdentity &&
    message.worldIdentity === inspectionWorldIdentity
  );
}

function consumedMeshes(
  message: DrawMessage,
  receipt: FrameReceipt,
): CompletedMeshConsumption | undefined {
  return Number.isSafeInteger(message.sourceFixedStep) && message.sourceFixedStep >= 0
    ? meshResidency?.consumed(receipt, message.sourceFixedStep)
    : undefined;
}

function retainTerrainReceipt(frameId: number, receipt: FrameReceipt): void {
  terrainReceipts.set(frameId, receipt);
  while (terrainReceipts.size > 8) {
    const oldest = terrainReceipts.keys().next().value;
    if (oldest === undefined) break;
    terrainReceipts.delete(oldest);
  }
}

function postSubmitted(
  message: DrawMessage,
  receipt: FrameReceipt,
  features: SubmittedFeatureReceipt[],
): void {
  drawTiming.submit();
  const drawIntervalMs = drawTiming.intervalMs;
  const submittedFrame = withFrameReceiptEvidence(
    {
      kind: 'frame-submitted',
      worldIdentity: message.worldIdentity,
      frameId: message.frameId,
      deviceGeneration: receipt.deviceGeneration,
      presentation: receipt.presentation,
      ...(drawIntervalMs === undefined ? {} : { renderDrawIntervalMs: drawIntervalMs }),
      renderDrawCpuMs: drawTiming.cpuMs,
      renderAwaitMs: drawTiming.awaitMs,
      renderQueuedMs: drawTiming.queuedMs,
      renderGraphCompiles: drawTiming.graphCompiles,
      ...(message.engineUpdateMs === undefined ? {} : { engineUpdateMs: message.engineUpdateMs }),
      ...(message.engineCreditWaitMs === undefined
        ? {}
        : { engineCreditWaitMs: message.engineCreditWaitMs }),
      ...(drawTiming.stallReason === undefined
        ? {}
        : { renderStallReason: drawTiming.stallReason }),
      publicationBytes: renderPublicationBytes(message.publication),
      ...(receipt.editorAssistance === undefined
        ? {}
        : { editorAssistance: { ...receipt.editorAssistance, frameId: message.frameId } }),
    } as const,
    receipt,
  );
  scope.postMessage({
    kind: 'submitted',
    identity: {
      source: message.publication.source,
      epoch: message.publication.epoch,
    },
    revision: message.publication.revision,
    features,
    frame: submittedFrame,
  });
  hostPort?.postMessage({
    kind: 'render-submitted',
    epoch: message.publication.epoch,
    frame: submittedFrame,
  });
}

/** Intrusive one-shot observation holds only this diagnostic draw turn. Normal frames never wait. */
async function deliverGeometryObservation(
  frameRenderer: Renderer,
  geometry: GeometryRequest,
  geometrySourceMatches: boolean,
  receipt: FrameReceipt,
): Promise<void> {
  let result: ExecutionGeometryObservationResult;
  try {
    const observed = geometrySourceMatches
      ? await frameRenderer.observeGeometry?.(receipt)
      : undefined;
    result = !geometrySourceMatches
      ? rendererInspectionFailure('stale-session')
      : observed === undefined
        ? rendererInspectionFailure('inspection', 'geometry observation unsupported')
        : { ok: true, value: observed };
  } catch (error) {
    result = rendererInspectionFailure('inspection', error);
  }
  if (!geometry.cancelled)
    scope.postMessage({
      kind: 'geometry-observation-result',
      requestId: geometry.requestId,
      identity: geometry.identity,
      worldIdentity: geometry.worldIdentity,
      result,
    });
  if (geometryRequest === geometry) geometryRequest = undefined;
}

interface DrawProfileTurn {
  readonly frame: ProfileFrameToken | undefined;
  end(): void;
}

function beginDrawProfileTurn(message: DrawMessage): DrawProfileTurn {
  const activeRenderProfile =
    renderProfiler !== undefined &&
    message.profileFrameId !== undefined &&
    message.profileCaptureId === renderProfileCaptureId
      ? renderProfiler.activeSession()
      : undefined;
  let frame: ProfileFrameToken | undefined;
  let drawPhaseOpen = false;
  if (activeRenderProfile !== undefined && message.profileFrameId !== undefined) {
    const begun = activeRenderProfile.beginFrame();
    if (begun.ok) {
      frame = begun.value;
      renderProfileFrameIds.push(message.profileFrameId);
      drawPhaseOpen = activeRenderProfile.beginPhase('app', 'renderer-draw').ok;
    }
  }
  return {
    frame,
    end() {
      if (drawPhaseOpen) {
        try {
          activeRenderProfile?.endPhase();
        } catch {}
      }
      if (frame !== undefined) {
        try {
          activeRenderProfile?.endFrame();
        } catch {}
      }
    },
  };
}

function failDrawRecording(captureDraw: CaptureDrawTransaction | undefined, cause: unknown): void {
  if (failed || shuttingDown) return;
  failCaptureDraw(captureDraw);
  throw cause;
}

async function receiveDraw(message: DrawMessage): Promise<void> {
  let completionOwnsFrame = false;
  let selectionReceipt: FrameReceipt | undefined;
  const levelSelection =
    message.groupSelection === undefined
      ? undefined
      : new RenderLevelFrameSelection(message, message.groupSelection, levelDeviceWork, (receipt) =>
          scope.postMessage(receipt),
        );
  drawTiming.begin(message);
  stepRetainedBytes();
  try {
    if (renderer === undefined || canvas === undefined || busy)
      throw new Error('Render Worker has no publication credit');
    const frameRenderer = renderer;
    busy = true;
    if (!(await prepareDrawTurn(message, canvas))) return;
    const features: SubmittedFeatureReceipt[] = [];
    let featureSourceCompletion:
      | {
          readonly completion: RenderFeatureCompletion;
          readonly observations: Promise<
            RenderResult<readonly FrameDomainObservation[], RenderError>
          >;
          readonly settleReadbackFlight: () => void;
        }
      | undefined;
    const geometry = claimGeometryRequest();
    const geometrySourceMatches = matchesGeometrySource(message, geometry);
    const hdr = claimHdrRequest();
    const hdrArmFailure = armHdrObservation(frameRenderer, message, hdr);
    const profileTurn = beginDrawProfileTurn(message);
    const input = publishedFrameInput(
      message,
      features,
      geometry !== undefined && !geometry.cancelled && geometrySourceMatches,
      (completion, observations, settleReadbackFlight) => {
        featureSourceCompletion = { completion, observations, settleReadbackFlight };
      },
      levelSelection?.apply,
      profileTurn.frame,
    );
    const captureDraw = attachment === undefined ? undefined : { recordingGenerations: [] };
    let draw: ReturnType<Renderer['draw']> | undefined;
    const previousCaptureDraw = activeCaptureDraw;
    activeCaptureDraw = captureDraw;
    try {
      draw =
        renderTaskYield === 'features'
          ? await drawScheduledPublication(frameRenderer, input)
          : frameRenderer.draw(input);
    } finally {
      if (activeCaptureDraw === captureDraw) activeCaptureDraw = previousCaptureDraw;
      profileTurn.end();
    }
    if (draw === undefined) return;
    if (!draw.ok) {
      failDrawRecording(captureDraw, draw.error);
      return;
    }
    const receipt = draw.value;
    selectionReceipt = receipt;
    const meshConsumption = consumedMeshes(message, receipt);
    retainTerrainReceipt(message.frameId, receipt);
    const snapshotBoundary = captureBoundary;
    captureBoundary = undefined;
    completionOwnsFrame = true;
    unretiredReceipts++;
    const previousCredit = crediting;
    let credited!: () => void;
    crediting = new Promise((resolve) => {
      credited = resolve;
    });
    completing = completeFrame(
      message,
      frameRenderer,
      receipt,
      completing,
      previousCredit,
      credited,
      snapshotBoundary,
      meshConsumption,
      captureDraw,
      featureSourceCompletion,
    );
    if (failed) return;
    postSubmitted(message, receipt, features);
    // Keep the source's submitted-before-completed order and existing credits,
    // while freezing GPU resources until the frame-header snapshot is complete.
    if (snapshotBoundary !== undefined) await snapshotBoundary;
    if (geometry !== undefined && !geometry.cancelled)
      await deliverGeometryObservation(frameRenderer, geometry, geometrySourceMatches, receipt);
    await deliverHdrObservation(frameRenderer, hdr, hdrArmFailure, receipt);
  } catch (cause) {
    fail(message, cause);
  } finally {
    levelSelection?.finish(selectionReceipt);
    drawTiming.end();
    busy = false;
    if (!completionOwnsFrame) {
      closeVideoFrames(message);
      framesInFlight--;
    }
  }
}
const drawControls = new RenderWorkerControlBoundary();
let drawing: Promise<void> | undefined;
const queued: DrawMessage[] = [];
const pendingClosedLevelRows: ClosedLevelRowRequest[] = [];
const closedLevelTurns = createRenderWorkerTaskTurns();
let closedLevelScheduled = false;

function closedLevelTurnAvailable(): boolean {
  if (shuttingDown || failed) return false;
  return drawing === undefined && framesInFlight < renderPipelineCapacity;
}

function scheduleClosedLevelRows(): void {
  if (
    closedLevelScheduled ||
    !closedLevelTurnAvailable() ||
    (pendingClosedLevelRows.length === 0 && levelDeviceWork?.hasWork() !== true)
  )
    return;
  closedLevelScheduled = true;
  void closedLevelTurns.yield().then(() => {
    try {
      // New draws and in-flight ordinary receipts take priority over cold work.
      if (!closedLevelTurnAvailable()) return;
      const deadline = performance.now() + DEFAULT_LEVEL_WORK_SLICE_MS;
      do {
        const message = pendingClosedLevelRows.shift();
        if (message !== undefined) receiveClosedLevelRows(message);
        else if (levelDeviceWork?.hasWork()) levelDeviceWork.step();
        else return;
      } while (performance.now() < deadline);
    } finally {
      closedLevelScheduled = false;
      scheduleClosedLevelRows();
    }
  });
}

function receiveClosedLevelRows(message: ClosedLevelRowRequest): void {
  try {
    if (closedLevelRows !== undefined && readyAnnounced) {
      if (levelDeviceWork?.receive(message) === true) {
        scheduleClosedLevelRows();
        return;
      }
      scope.postMessage(closedLevelRows.receive(message));
      return;
    }
  } catch {
    // A malformed isolated row payload cannot fault the ordinary frame lane.
  }
  scope.postMessage({
    kind: 'closed-level-rows-result',
    id: message.id,
    serial: message.serial,
    result: { ok: false, reason: readyAnnounced ? 'rows' : 'closed' },
  });
}

export function receiveRenderWorkerInput(event: MessageEvent<RenderWorkerInput>): void {
  const message = event.data;
  if (message.kind === 'configuration-apply') {
    void drawControls.after(drawControls.cut, async () => receiveConfiguration(message));
    return;
  }
  if (message.kind === 'inspect') {
    void receive(message);
    return;
  }
  if (shuttingDown || failed) {
    if (message.kind === 'draw') closeVideoFrames(message);
    // Disposal still drains the failed worker's submitted GPU work.
    if (message.kind === 'dispose' && !shuttingDown) void receive(message);
    return;
  }
  if (message.kind === 'stage-shader-manifest') {
    if (!busy && renderer === undefined && stagedShaderCatalog === undefined) {
      const { url } = message;
      stagedShaderCatalog = {
        url,
        ready: stagePublicationShaders(url === undefined ? undefined : { shaderManifestUrl: url })
          .ready,
      };
    }
    return;
  }
  if (message.kind === 'init') {
    initializing = receive(message);
    return;
  }
  if (message.kind === 'closed-level-rows') {
    // Cancelling CPU custody does not edit Renderer state. A delayed chunk for
    // the retired stream will be rejected when ordinary draws release a turn.
    if (message.operation.kind === 'retire') receiveClosedLevelRows(message);
    else {
      pendingClosedLevelRows.push(message);
      scheduleClosedLevelRows();
    }
    return;
  }
  if (message.kind !== 'draw') {
    void receive(message);
    return;
  }
  if (framesInFlight >= renderPipelineCapacity) {
    fail(message, new Error('Render Worker has no publication credit'));
    closeVideoFrames(message);
    return;
  }
  framesInFlight++;
  drawControls.admitDraw();
  drawTiming.arrive(message);
  if (drawing !== undefined) {
    queued.push(message);
    return;
  }
  const drain = async (first: DrawMessage): Promise<void> => {
    await receive(first);
    drawControls.recordedDraw();
    while (queued.length > 0) {
      const next = queued.shift();
      if (next !== undefined) {
        // Back-to-back draws share no task boundary. One turn here lets a
        // submitted frame's GPU completion return its credit before the next
        // synchronous preparation occupies this Worker.
        if (renderTaskYield === 'features' && unretiredReceipts > 0 && !failed && !shuttingDown)
          await featureTaskTurns.yield();
        await receive(next);
        drawControls.recordedDraw();
      }
    }
    drawing = undefined;
    scheduleClosedLevelRows();
  };
  drawing = drain(message);
}

function transferable(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? (bytes as Uint8Array<ArrayBuffer>)
    : bytes.slice();
}
