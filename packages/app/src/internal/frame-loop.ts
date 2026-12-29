import { scheduleWorkNames, type World } from '@forgeax/engine-ecs';
import type { Platform } from '@forgeax/engine-platform';
import type { ProfileFrameToken, Profiler, RecorderSession } from '@forgeax/engine-profiler';
import type {
  FrameReceipt,
  RenderError,
  Renderer,
  RenderFrameInput,
  RenderWorldLease,
} from '@forgeax/engine-render';
import { err, ok, type Result } from '@forgeax/engine-types';
import { AppError } from '../errors';
import type { ExecutionFrameInspection } from '../execution';
import { APP_PHASE_CATALOG, type SceneAdmission } from '../types';
import type { FramePacer } from './frame-pacer';

/** Delta given to the first tick after start()/resume() when its measured interval is ~0. */
const NOMINAL_FRAME_SECONDS = 1 / 60;
/** Shorter than any real display interval: a first tick this close to its baseline did not measure a frame. */
const MIN_MEASURED_FRAME_SECONDS = 0.001;

type FrameState = 'idle' | 'running' | 'paused' | 'stopped';

export interface FrameLoopOptions {
  readonly world: World;
  readonly renderer: Renderer;
  readonly platform: Platform;
  readonly onError?: (e: AppError | RenderError) => void;
  /** Keep execution health a projection of the loop, including native scheduling failures. */
  readonly onStateChange?: (state: FrameState) => void;
  /** Optional dev-only RHI recorder hook; called once after each frame draw. */
  readonly debugRhi?: { onFrameEnd(): void };
  readonly profiler?: Profiler;
  /** Forward the exact successful renderer receipt to the App/browser bridge. */
  readonly onSubmitted?: (receipt: FrameReceipt, renderDrawCpuMs: number | undefined) => void;
  /** Forward a receipt only after its completion Result is successful. */
  readonly onCompleted?: (receipt: FrameReceipt) => void;
  /** Grant App-owned work before fixed steps, with this frame's picture intent. */
  readonly beforeUpdate?: (render: boolean) => void;
  /** Reconcile host-owned camera state after World update and before draw. */
  readonly beforeDraw?: () => void;
  /** Keep the actual source lease until App-owned Level retirement confirms release. */
  readonly retainSourceOnStop?: () => boolean;
  /** An update-only step drew nothing: frame-scoped immediate-mode data of that update is dropped. */
  readonly onFrameSkipped?: () => void;
  readonly sceneAdmission?: () => SceneAdmission;
  readonly geometryLane?: RenderFrameInput['geometryLane'];
  /** Optional frame-rate limit; a callback it rejects only reserves its successor. */
  readonly pacer?: FramePacer;
}

export interface FrameLoopHandle {
  start(): Result<void, AppError>;
  stop(): Result<void, AppError>;
  /** Wait for all already-submitted frame receipts to settle. */
  drainFrameReceipts(): Promise<void>;
  pause(): Result<void, AppError>;
  resume(): Result<void, AppError>;
  /** Suspend only host scheduling for an observational snapshot; release is idempotent. */
  suspendScheduling(): Result<() => Result<void, AppError>, AppError>;
  /**
   * Run one complete update/draw frame through this loop while paused;
   * `render: false` runs the update only (no draw, no receipt credit).
   */
  stepFrame(deltaSeconds: number, render?: boolean): Result<void, AppError | RenderError>;
  getState(): FrameState;
  /** Snapshot the host-owned receipt credit counters without mutating them. */
  inspect(): ExecutionFrameInspection;
  setStopped(): void;
  releaseSource(): void;
}

function safeProfilerOp(
  session: RecorderSession | undefined,
  op: 'endFrame' | 'endPhase' | 'finish',
): void {
  if (session === undefined) return;
  try {
    session[op]();
  } catch {}
}

function beginFrame(session: RecorderSession | undefined): ProfileFrameToken | undefined {
  if (session === undefined) return undefined;
  try {
    const started = session.beginFrame();
    return started.ok ? started.value : undefined;
  } catch {
    return undefined;
  }
}

function beginPhase(session: RecorderSession | undefined, phase: string): boolean {
  if (session === undefined) return false;
  try {
    return session.beginPhase('app', phase).ok;
  } catch {
    return false;
  }
}

function makeWorldUpdateError(cause: unknown): AppError {
  return new AppError({
    code: 'app-system-update-failed',
    expected: 'world.update(deltaSeconds) completes successfully',
    hint: 'check detail.cause for the original structured ECS error',
    detail: { cause },
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const isNonNegInt = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;

function isFrameReceipt(value: unknown): value is FrameReceipt {
  if (value === null || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    isNonNegInt(c.frameId) &&
    isNonNegInt(c.deviceGeneration) &&
    (c.backendId === undefined || typeof c.backendId === 'string') &&
    (c.graphGeneration === undefined || isNonNegInt(c.graphGeneration)) &&
    isThenable(c.completed)
  );
}

export function createFrameLoop(opts: FrameLoopOptions): FrameLoopHandle {
  const { world, renderer } = opts;
  const scheduleCatalog = opts.profiler?.schedulePhaseCatalog;
  const phaseCatalogRegistration = opts.profiler?.registerPhaseCatalog(
    'app',
    APP_PHASE_CATALOG,
    scheduleCatalog === undefined
      ? undefined
      : () => scheduleCatalog(scheduleWorkNames(world), world.scheduleData()),
  );
  let releasePhaseCatalog =
    phaseCatalogRegistration?.ok === true ? phaseCatalogRegistration.value : undefined;
  const now = () => opts.platform.now().unwrap();
  function drawClock(): number | undefined {
    try {
      const sample = opts.platform.now();
      return sample.ok ? sample.value : undefined;
    } catch {
      // Timing is observational; a clock failure must not affect a draw or its receipt.
      return undefined;
    }
  }

  let state: FrameState = 'idle';
  let waitingForCredit = false;
  let schedulingSuspension: object | undefined;
  function setState(next: FrameState): void {
    if (state === next) return;
    if (next !== 'running') {
      waitingForCredit = false;
      schedulingSuspension = undefined;
    }
    state = next;
    opts.onStateChange?.(next);
  }
  let lastTimestamp = 0;
  // The renderer needs the host sample time, not the ECS-clamped simulation
  // elapsed value. Keep it independently so a 200 ms host gap remains a
  // temporal discontinuity even when World.update accepts only 100 ms.
  let lastSampleTimeSeconds = 0;
  // Exclude recorder snapshot waits from the existing raw host-time projection.
  let snapshotTimeSeconds = 0;
  // Pause/resume is an explicit temporal lifecycle boundary. Keep it pending
  // until a renderer receipt proves that the fresh baseline was submitted.
  let temporalResetPending = false;
  // start()/resume() take the baseline timestamp just before the first tick,
  // and a rAF timestamp may even precede it, so the first measured interval is
  // ~0 or negative. That frame advances the World by one nominal frame instead
  // of handing systems a zero delta.
  let firstFramePending = false;
  let cancelPendingFrame: (() => void) | undefined;

  function cancelFrame(): Result<void, AppError> {
    const cancel = cancelPendingFrame;
    cancelPendingFrame = undefined;
    try {
      cancel?.();
      return ok(undefined);
    } catch (cause) {
      return err(makeWorldUpdateError(cause));
    }
  }

  function scheduleFrame(): Result<void, AppError> {
    if (schedulingSuspension !== undefined) return ok(undefined);
    try {
      const requested = opts.platform.requestFrame(tick);
      if (!requested.ok) return err(makeWorldUpdateError(requested.error));
      cancelPendingFrame = requested.value;
      return ok(undefined);
    } catch (cause) {
      return err(makeWorldUpdateError(cause));
    }
  }
  let sourceLease: RenderWorldLease | undefined;
  const maxFramesInFlight = 2;
  let submittedFrames = 0;
  let completedFrames = 0;
  let highWaterFrames = 0;
  let throttledTicks = 0;
  let pendingReceipts = 0;
  const receiptDrainWaiters = new Set<() => void>();

  function inspect(): ExecutionFrameInspection {
    return {
      submitted: submittedFrames,
      completed: completedFrames,
      inFlight: pendingReceipts,
      highWater: highWaterFrames,
      throttledTicks,
    };
  }

  function reportReceiptError(
    fireError: (e: AppError | RenderError) => void,
    error: AppError | RenderError,
  ): void {
    // Completion callbacks run in a Promise job, after runFrame has returned.
    // A user listener is allowed to throw, but must not turn a handled receipt
    // rejection into an unhandled Promise rejection.
    try {
      fireError(error);
    } catch {
      // Error fan-out is observational at this boundary.
    }
  }

  function notifyReceiptDrainWaiters(): void {
    if (pendingReceipts !== 0 || receiptDrainWaiters.size === 0) return;
    const waiters = [...receiptDrainWaiters];
    receiptDrainWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  function drainFrameReceipts(): Promise<void> {
    if (pendingReceipts === 0) return Promise.resolve();
    return new Promise((resolve) => {
      receiptDrainWaiters.add(resolve);
      notifyReceiptDrainWaiters();
    });
  }

  function notifyCompleted(receipt: FrameReceipt): boolean {
    // A completion that settles after the App has stopped, been disposed,
    // or moved to a different renderer generation is not an active startup
    // witness. Concrete Renderers already fence this in FrameReceipt, while
    // this host-side check keeps alternate execution adapters fail-closed.
    if (state === 'stopped') return false;
    if (typeof renderer.state === 'function' && renderer.state() !== 'alive') {
      waitingForCredit = false;
      return false;
    }
    try {
      // currentDeviceGeneration avoids materializing a per-entity
      // diagnostic snapshot on every completed frame.
      const generation =
        renderer.currentDeviceGeneration?.() ?? renderer.inspect?.()?.frame?.deviceGeneration;
      if (Number.isSafeInteger(generation) && generation !== receipt.deviceGeneration) return false;
    } catch {
      // Inspection is diagnostic only. The receipt Result remains the
      // authoritative completion proof when an adapter has no inspection.
    }
    try {
      const profiler = opts.profiler;
      if (profiler === undefined || !profiler.hasCompletionCpuObservers()) {
        opts.onCompleted?.(receipt);
      } else {
        let identity:
          | {
              readonly profileFrame: NonNullable<FrameReceipt['profileFrame']>;
              readonly frameId: number;
              readonly deviceGeneration: number;
            }
          | undefined;
        try {
          const profileFrame = receipt.profileFrame;
          if (profileFrame !== undefined)
            identity = {
              profileFrame,
              frameId: receipt.frameId,
              deviceGeneration: receipt.deviceGeneration,
            };
        } catch {
          // A diagnostic identity read must not prevent the existing notification.
        }
        if (identity === undefined) opts.onCompleted?.(receipt);
        else profiler.observeReceiptCompletion(identity, () => opts.onCompleted?.(receipt));
      }
    } catch {
      // Browser completion projection is observational and cannot change
      // frame ownership or turn a successful receipt into a failure.
    }
    return true;
  }

  function trackReceipt(
    receipt: FrameReceipt,
    fireError: (e: AppError | RenderError) => void,
    renderDrawCpuMs: number | undefined,
  ): void {
    submittedFrames += 1;
    pendingReceipts += 1;
    highWaterFrames = Math.max(highWaterFrames, pendingReceipts);

    try {
      opts.onSubmitted?.(receipt, renderDrawCpuMs);
    } catch {
      // Browser projection is observational and cannot change frame state.
    }

    const completion = receipt.completed;
    if (!isThenable(completion)) {
      reportReceiptError(
        fireError,
        makeWorldUpdateError(new Error('renderer returned an invalid completion Promise')),
      );
      pendingReceipts -= 1;
      completedFrames += 1;
      notifyReceiptDrainWaiters();
      return;
    }
    let settled = false;
    try {
      completion.then(
        (result: unknown) => {
          let completed = false;
          const r =
            result !== null && typeof result === 'object'
              ? (result as Record<string, unknown>)
              : undefined;
          if (r?.ok === false && 'error' in r) {
            reportReceiptError(fireError, r.error as RenderError);
          } else if (r?.ok === true) {
            completed = notifyCompleted(receipt);
          } else {
            reportReceiptError(
              fireError,
              makeWorldUpdateError(new Error('renderer returned an invalid completion Result')),
            );
          }
          if (!settled) {
            settled = true;
            pendingReceipts -= 1;
            completedFrames += 1;
            notifyReceiptDrainWaiters();
          }
          // Resume only a Host frame already blocked by credit. Keep its sole
          // reserved successor; ordinary completions never manufacture frames.
          if (
            completed &&
            waitingForCredit &&
            state === 'running' &&
            schedulingSuspension === undefined
          ) {
            try {
              runFrame();
            } catch (cause) {
              reportReceiptError(fireError, makeWorldUpdateError(cause));
            }
          }
        },
        (cause: unknown) => {
          reportReceiptError(fireError, makeWorldUpdateError(cause));
          if (!settled) {
            settled = true;
            pendingReceipts -= 1;
            completedFrames += 1;
            notifyReceiptDrainWaiters();
          }
        },
      );
    } catch (cause: unknown) {
      reportReceiptError(fireError, makeWorldUpdateError(cause));
      if (!settled) {
        settled = true;
        pendingReceipts -= 1;
        completedFrames += 1;
        notifyReceiptDrainWaiters();
      }
    }
  }

  function attachPrimary(fireError: (e: AppError | RenderError) => void): void {
    if (sourceLease !== undefined) return;
    try {
      const result = renderer.attach(world);
      if (result.ok) sourceLease = result.value;
      else fireError(result.error);
    } catch (cause: unknown) {
      fireError(makeWorldUpdateError(cause));
    }
  }

  function releaseAttachments(): void {
    sourceLease?.dispose();
    sourceLease = undefined;
  }

  function runPrimaryUpdate(
    session: RecorderSession | undefined,
    profileFrame: ProfileFrameToken | undefined,
    deltaSeconds: number,
    render: boolean,
    reportError: (error: AppError | RenderError) => void,
  ): boolean {
    let primaryUpdated = false;
    const updateOpened = beginPhase(session, 'world-update-primary');
    try {
      const releaseObserver =
        profileFrame === undefined ||
        session?.detail !== 'nested' ||
        opts.profiler?.createScheduleRunObserver === undefined
          ? undefined
          : world.observeScheduleRuns(opts.profiler.createScheduleRunObserver('app', session));
      try {
        opts.beforeUpdate?.(render);
        const updated = world.update(deltaSeconds);
        if (updated.ok) primaryUpdated = true;
        else reportError(makeWorldUpdateError(updated.error));
      } catch (cause: unknown) {
        reportError(makeWorldUpdateError(cause));
      } finally {
        releaseObserver?.();
      }
    } finally {
      if (updateOpened) safeProfilerOp(session, 'endPhase');
    }
    return primaryUpdated;
  }

  function admitScene(
    session: RecorderSession | undefined,
    reportError: (error: AppError | RenderError) => void,
  ): SceneAdmission | undefined {
    const admissionOpened = beginPhase(session, 'scene-admission');
    try {
      const next = opts.sceneAdmission?.() ?? 'scene';
      if (next !== 'scene' && next !== 'ui-only')
        throw new TypeError('sceneAdmission must return scene or ui-only');
      return next;
    } catch (cause: unknown) {
      reportError(makeWorldUpdateError(cause));
      return undefined;
    } finally {
      if (admissionOpened) safeProfilerOp(session, 'endPhase');
    }
  }

  function buildFrameDrawInput(
    admission: SceneAdmission,
    primaryUpdated: boolean,
    sampleTimeSeconds: number,
    profileFrame: ProfileFrameToken | undefined,
  ): RenderFrameInput | undefined {
    if (admission === 'ui-only') {
      temporalResetPending = true;
      const uiInput: {
        source: null;
        sampleTimeSeconds: number;
        profileFrame?: NonNullable<RenderFrameInput['profileFrame']>;
        geometryLane?: NonNullable<RenderFrameInput['geometryLane']>;
      } = { source: null, sampleTimeSeconds };
      if (profileFrame !== undefined) uiInput.profileFrame = profileFrame;
      if (opts.geometryLane !== undefined) uiInput.geometryLane = opts.geometryLane;
      return uiInput;
    }
    const primaryLease = sourceLease;
    if (!primaryUpdated || primaryLease === undefined) return undefined;
    const sceneInput: {
      source: typeof primaryLease;
      sampleTimeSeconds: number;
      temporalReset?: boolean;
      profileFrame?: NonNullable<RenderFrameInput['profileFrame']>;
      geometryLane?: NonNullable<RenderFrameInput['geometryLane']>;
    } = { source: primaryLease, sampleTimeSeconds };
    if (temporalResetPending) sceneInput.temporalReset = true;
    if (profileFrame !== undefined) sceneInput.profileFrame = profileFrame;
    if (opts.geometryLane !== undefined) sceneInput.geometryLane = opts.geometryLane;
    return sceneInput;
  }

  function drawFrame(
    session: RecorderSession | undefined,
    admission: SceneAdmission,
    primaryUpdated: boolean,
    sampleTimeSeconds: number,
    profileFrame: ProfileFrameToken | undefined,
    reportError: (error: AppError | RenderError) => void,
  ): void {
    const drawOpened = beginPhase(session, 'renderer-draw');
    try {
      opts.beforeDraw?.();
      const drawInput = buildFrameDrawInput(
        admission,
        primaryUpdated,
        sampleTimeSeconds,
        profileFrame,
      );
      if (drawInput === undefined) return;
      const started = opts.onSubmitted === undefined ? undefined : drawClock();
      const drawResult = renderer.draw(drawInput);
      if (!drawResult.ok) {
        reportError(drawResult.error);
        return;
      }
      if (drawResult.value === undefined) return;
      if (!isFrameReceipt(drawResult.value)) {
        reportError(makeWorldUpdateError(new Error('renderer returned an invalid FrameReceipt')));
        return;
      }
      const renderDrawCpuMs = acceptedDrawDuration(started);
      trackReceipt(drawResult.value, reportError, renderDrawCpuMs);
      // The raw host sample becomes the next temporal baseline only after
      // Renderer.draw accepted the queue submission. A failed submit must not
      // advance the fallback clock used by a later manual step or frame request.
      lastSampleTimeSeconds = sampleTimeSeconds;
      if (admission === 'scene') temporalResetPending = false;
    } catch (cause: unknown) {
      reportError(makeWorldUpdateError(cause));
    } finally {
      if (drawOpened) safeProfilerOp(session, 'endPhase');
    }
  }

  function runFrame(deltaSeconds?: number, render = true): Result<void, AppError | RenderError> {
    waitingForCredit = false;
    const manualStep = deltaSeconds !== undefined;
    let timestamp: number;
    try {
      timestamp = manualStep ? lastTimestamp : now();
    } catch (cause) {
      const error = makeWorldUpdateError(cause);
      // Cancel before reporting: onError may synchronously resume the App.
      const cancelled = cancelFrame();
      setState('paused');
      temporalResetPending = true;
      opts.onError?.(error);
      if (!cancelled.ok) opts.onError?.(cancelled.error);
      return err(error);
    }
    // The public Renderer always exposes state(); keep the host loop tolerant
    // of legacy renderer-shaped adapters that predate that lifecycle method.
    // Real Renderer instances still take the state guard on every frame.
    const rendererState =
      typeof renderer.state === 'function' ? renderer.state() : ('alive' as const);
    if (rendererState !== 'alive') {
      // Recovery freezes simulation instead of accumulating device downtime.
      lastTimestamp = timestamp;
      return ok(undefined);
    }
    if (render && pendingReceipts >= maxFramesInFlight) {
      throttledTicks += 1;
      waitingForCredit = !manualStep && state === 'running';
      return ok(undefined);
    }
    // Only admitted frames consume elapsed time. Manual steps supply their
    // delta; ordinary ticks retain skipped GPU-credit intervals for the World.
    if (deltaSeconds === undefined) {
      const measured = (timestamp - lastTimestamp) / 1000;
      deltaSeconds =
        firstFramePending && !(measured >= MIN_MEASURED_FRAME_SECONDS)
          ? NOMINAL_FRAME_SECONDS
          : measured;
    }
    firstFramePending = false;
    lastTimestamp = timestamp;
    const sampleTimeSeconds = manualStep
      ? lastSampleTimeSeconds + deltaSeconds
      : timestamp / 1000 - snapshotTimeSeconds;
    const session = opts.profiler?.activeSession();
    const profileFrame = beginFrame(session);
    let frameError: AppError | RenderError | undefined;
    const reportError = (error: AppError | RenderError): void => {
      frameError ??= error;
      opts.onError?.(error);
    };
    const frameTotalOpened = beginPhase(session, 'frame-total');
    try {
      attachPrimary(reportError);
      const primaryUpdated = runPrimaryUpdate(
        session,
        profileFrame,
        deltaSeconds,
        render,
        reportError,
      );
      const admission = admitScene(session, reportError);
      if (admission !== undefined) {
        if (!render) {
          skipDraw(sampleTimeSeconds, reportError);
        } else {
          drawFrame(
            session,
            admission,
            primaryUpdated,
            sampleTimeSeconds,
            profileFrame,
            reportError,
          );
        }
      }
    } finally {
      if (frameTotalOpened) safeProfilerOp(session, 'endPhase');
    }
    safeProfilerOp(session, 'endFrame');
    try {
      if (render) opts.debugRhi?.onFrameEnd();
    } catch {
      // Debug capture is an observational bridge. A recorder failure must not
      // change the App frame result or make the host loop stop.
    }
    return frameError === undefined ? ok(undefined) : err(frameError);
  }

  function acceptedDrawDuration(started: number | undefined): number | undefined {
    const ended = started === undefined ? undefined : drawClock();
    const duration = started !== undefined && ended !== undefined ? ended - started : undefined;
    return duration !== undefined && Number.isFinite(duration) && duration >= 0
      ? duration
      : undefined;
  }

  /**
   * An update-only step submits nothing: it still reconciles the host camera,
   * advances the manual sample clock by its delta and makes the next drawn
   * frame a temporal reset, since that picture follows a skipped interval.
   */
  function skipDraw(
    sampleTimeSeconds: number,
    reportError: (error: AppError | RenderError) => void,
  ): void {
    try {
      opts.beforeDraw?.();
    } catch (cause: unknown) {
      reportError(makeWorldUpdateError(cause));
    }
    try {
      opts.onFrameSkipped?.();
    } catch (cause: unknown) {
      reportError(makeWorldUpdateError(cause));
    }
    lastSampleTimeSeconds = sampleTimeSeconds;
    temporalResetPending = true;
  }

  function tick(): void {
    if (state !== 'running' || schedulingSuspension !== undefined) return;
    cancelPendingFrame = undefined;

    // Reserve the sole successor before synchronous World/render work. Some
    // native Hosts measure their frame delay from this request; requesting at
    // the end would add the entire current frame's CPU cost to that delay.
    // pause/stop cancel this reservation; a reentrant resume owns its replacement.
    const scheduled = scheduleFrame();
    if (!scheduled.ok) {
      setState('paused');
      opts.onError?.(scheduled.error);
      return;
    }
    // A limited loop keeps the reserved successor and skips this callback
    // until the limit interval has elapsed; an unlimited loop never samples here.
    const pacer = opts.pacer;
    if (pacer !== undefined && pacer.limit() !== null) {
      let sampled: number;
      try {
        sampled = now();
      } catch (cause) {
        setState('paused');
        cancelFrame();
        opts.onError?.(makeWorldUpdateError(cause));
        return;
      }
      if (!pacer.due(sampled)) return;
      pacer.admitted(sampled);
    }

    // Device loss is a renderer-owned degraded interval, not an application
    // stop. Keep the rAF heartbeat alive while the host performs the explicit
    // Renderer.recover() rebuild, but freeze simulation so recovery does not
    // advance the World against frames that cannot be submitted. The next
    // tick observes `alive` and resumes the normal update/draw sequence.
    runFrame();
  }

  const stateErr = (
    code: 'app-not-started' | 'app-already-running',
    expected: string,
    hint: string,
  ): Result<never, AppError> => err(new AppError({ code, expected, hint, detail: {} }));

  function stopLoop(): Result<void, AppError> {
    setState('stopped');
    const cancelled = cancelFrame();
    if (opts.retainSourceOnStop?.() !== true) releaseAttachments();
    safeProfilerOp(opts.profiler?.activeSession(), 'finish');
    releasePhaseCatalog?.();
    releasePhaseCatalog = undefined;
    return cancelled;
  }

  return {
    drainFrameReceipts,
    suspendScheduling(): Result<() => Result<void, AppError>, AppError> {
      if (state !== 'running' || schedulingSuspension !== undefined)
        return stateErr(
          'app-not-started',
          'the running frame loop has no active scheduling suspension',
          'capture only an active App and finish its current snapshot first',
        );
      let suspendedAt: number;
      try {
        suspendedAt = now();
      } catch (cause) {
        return err(makeWorldUpdateError(cause));
      }
      const lease = {};
      schedulingSuspension = lease;
      waitingForCredit = false;
      const cancelled = cancelFrame();
      if (!cancelled.ok) {
        setState('paused');
        return cancelled;
      }
      return ok(() => {
        if (schedulingSuspension !== lease) return ok(undefined);
        let snapshotMilliseconds: number;
        try {
          snapshotMilliseconds = now() - suspendedAt;
        } catch (cause) {
          setState('paused');
          return err(makeWorldUpdateError(cause));
        }
        if (schedulingSuspension !== lease) return ok(undefined);
        schedulingSuspension = undefined;
        lastTimestamp += snapshotMilliseconds;
        snapshotTimeSeconds += snapshotMilliseconds / 1000;
        const scheduled = scheduleFrame();
        if (!scheduled.ok) setState('paused');
        return scheduled;
      });
    },
    releaseSource: releaseAttachments,
    stepFrame(deltaSeconds, render = true): Result<void, AppError | RenderError> {
      const reason =
        state !== 'paused'
          ? 'state'
          : !Number.isFinite(deltaSeconds) || deltaSeconds < 0
            ? 'delta'
            : render && pendingReceipts >= maxFramesInFlight
              ? 'credit'
              : undefined;
      if (reason !== undefined)
        return err(
          new AppError({
            code: 'app-frame-step-invalid',
            expected:
              'state is "paused", deltaSeconds is finite and non-negative, and a frame receipt credit is available',
            hint: 'pause the App, pass a finite non-negative delta, and retry after an in-flight receipt settles',
            detail: { state, deltaSeconds, reason },
          }),
        );
      return runFrame(deltaSeconds, render);
    },
    start(): Result<void, AppError> {
      if (state === 'running')
        return stateErr(
          'app-already-running',
          'state must be "idle" or "paused" to start',
          'audit start() call sites; the App is already running',
        );
      if (state === 'stopped')
        return stateErr(
          'app-not-started',
          'frame-loop is in terminal "stopped" state',
          'create a new App via createApp({...}); the existing handle is dead',
        );
      const wasPaused = state === 'paused';
      try {
        lastTimestamp = now();
      } catch (cause) {
        return err(makeWorldUpdateError(cause));
      }
      lastSampleTimeSeconds = lastTimestamp / 1000;
      snapshotTimeSeconds = 0;
      temporalResetPending = wasPaused;
      firstFramePending = true;
      setState('running');
      const scheduled = scheduleFrame();
      if (!scheduled.ok) setState(wasPaused ? 'paused' : 'idle');
      return scheduled;
    },

    stop(): Result<void, AppError> {
      if (state === 'idle')
        return stateErr(
          'app-not-started',
          'state must be "running" to stop',
          'call start() before stop(); idle handles cannot stop',
        );
      if (state === 'stopped')
        return stateErr(
          'app-not-started',
          'frame-loop is in terminal "stopped" state',
          'discard this handle and create a new App',
        );
      return stopLoop();
    },

    pause(): Result<void, AppError> {
      if (state === 'paused') return ok(undefined);
      if (state !== 'running')
        return stateErr(
          'app-not-started',
          'state must be "running" or "paused" to pause',
          'call start() first; idle handles cannot pause',
        );
      setState('paused');
      return cancelFrame();
    },

    resume(): Result<void, AppError> {
      if (state === 'idle' || state === 'stopped')
        return stateErr(
          'app-not-started',
          'state must be "paused" to resume',
          'call start() first to leave idle; resume() expects an active handle',
        );
      if (state === 'running') return ok(undefined);
      try {
        lastTimestamp = now();
      } catch (cause) {
        return err(makeWorldUpdateError(cause));
      }
      temporalResetPending = true;
      firstFramePending = true;
      snapshotTimeSeconds = 0;
      setState('running');
      const scheduled = scheduleFrame();
      if (!scheduled.ok) setState('paused');
      return scheduled;
    },

    getState: () => state,
    inspect,
    setStopped(): void {
      const cancelled = stopLoop();
      if (!cancelled.ok) opts.onError?.(cancelled.error);
    },
  };
}
