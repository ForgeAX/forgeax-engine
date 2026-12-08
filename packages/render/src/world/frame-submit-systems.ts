import { defineResource, type EntityHandle, type World } from '@forgeax/engine-ecs';
import type { RecorderSession } from '@forgeax/engine-profiler';
import type { CommandBuffer, RhiCommandEncoder } from '@forgeax/engine-rhi';
import type { RecordedView } from '../assembly/frame-recording';
import type { RendererFrameStageResult } from '../assembly/renderer-frame-transaction';
import type { RendererOperationCause } from '../errors/render';
import { activeRenderProfileSession } from '../record/profile-session';
import type { RenderSystemInternals } from '../record/render-context';
import type { RenderPhase } from '../render-contract';
import {
  RenderFrameSubmitOrder,
  RenderViewGraphEncodeOrder,
  RenderViewRecordSettleOrder,
} from '../system-order';
import { sharedFeatureGraphEncoded, sharedFeatureGraphStaged } from './feature-graph-systems';
import {
  closeFrameEncoder,
  RenderRecordInput,
  type RenderRecordInputState,
  renderFrameEncoder,
} from './record-systems';
import { RenderViewInput, ViewRecorder } from './render-views';
import { publishRenderSubmission, RenderRecord, renderSubmission } from './render-world';
import { surfaceUi } from './surface-ui';
import { encodeSurfaceUi, RENDER_SURFACE_UI_ENCODE_SYSTEM } from './surface-ui-systems';
import { addSimpleSystem, readViewState, requireViewState } from './view-field';
import { ViewFrame, type ViewFrameState } from './view-frame-systems';
import { ViewOutputOwnerKey, viewComposition } from './view-output-systems';
import { ViewRecordAttempt, type ViewRecordAttemptState } from './view-record-attempt';
import { recordContext } from './view-record-context';
import { requireViewOwner, type ViewSettlementOwner } from './view-settlement';

export const RENDER_COMPOSITE_ENCODE_SYSTEM = 'render-composite-encode';
export const RENDER_FRAME_SUBMIT_SYSTEM = 'render-frame-submit';
export interface FrameSubmitState {
  readonly frame: number;
  recordStarted: boolean;
  result: RendererFrameStageResult<void>;
  readonly failures: unknown[];
  captureReady: boolean;
  rejectionCause?: RendererOperationCause;
  composite: 'not-required' | 'pending' | 'encoded' | 'rejected';
}
const RenderFrameSubmit = defineResource<FrameSubmitState>('RenderFrameSubmit');
export function frameSubmitOutcome(world: World): FrameSubmitState {
  if (!world.hasResource(RenderFrameSubmit))
    return {
      frame: renderSubmission(world).frame,
      recordStarted: false,
      result: { ok: false, stage: 'execute' },
      failures: [],
      captureReady: true,
      composite: 'not-required',
    };
  return world.getResource(RenderFrameSubmit);
}
export function beginFrameSubmission(world: World): void {
  world.insertResource<FrameSubmitState>(RenderFrameSubmit, {
    frame: renderSubmission(world).frame,
    recordStarted: false,
    result: { ok: false, stage: 'execute' },
    failures: [],
    captureReady: true,
    composite: 'not-required',
  });
}
function collectFailure(state: FrameSubmitState, action: () => void): void {
  try {
    action();
  } catch (cause) {
    state.failures.push(cause);
  }
}
function profiled<T>(session: RecorderSession | undefined, phase: RenderPhase, action: () => T): T {
  let opened = false;
  try {
    opened = session?.beginPhase('render', phase).ok === true;
  } catch {}
  try {
    return action();
  } finally {
    if (opened) {
      try {
        session?.endPhase();
      } catch {}
    }
  }
}
function encodeComposite(
  world: World,
  input: RenderRecordInputState,
  encoder: RhiCommandEncoder,
): boolean {
  const internals = input.rendererInternals;
  if (internals === undefined || !world.hasResource(ViewOutputOwnerKey)) return false;
  const plan = viewComposition(world);
  const owner = world.getResource(ViewOutputOwnerKey);
  for (const view of plan.recorded) {
    if (view.target === undefined || view.output === undefined) continue;
    const target = internals.getRenderTargetPhysical?.(view.target);
    if (target === undefined) return false;
    if (!view.composite.encode(encoder, view.output, target.texture, target)) return false;
  }
  if (plan.directDisplay !== undefined) {
    recordContext(internals).encodeRenderTargetReadbacks?.(encoder);
    return true;
  }
  if (internals.context === null) return false;
  const output = internals.presentationOutput ?? internals.context.getCurrentTexture().unwrap();
  const display = world.hasResource(RenderViewInput)
    ? world.getResource(RenderViewInput).opts.displayComposition
    : undefined;
  if (!owner.compositor.encode(encoder, plan.pictures, output, undefined, display)) return false;
  recordContext(internals).encodeRenderTargetReadbacks?.(encoder);
  return true;
}

function publishPhysicalSubmission(
  world: World,
  input: RenderRecordInputState,
  works: readonly RecordedView[],
  state: FrameSubmitState,
  owner: RenderSystemInternals | undefined,
): boolean {
  state.result = { ok: true, value: undefined };
  state.captureReady = works.every((view) => view.presentation !== 'pending');
  const queue = input.device.queue;
  const completion = queue.onSubmittedWorkDone();
  // Every observer sees this physical fence even if a sibling observer throws.
  for (const view of works)
    if (view.onSubmittedWork !== undefined)
      collectFailure(state, () => view.onSubmittedWork?.(completion));
  if (owner !== undefined) {
    owner.gpuPassTimingSubmittedWork = completion;
    // Recording ended at the physical queue submit. The next attempt opens its
    // own list, so previous inspection receipts keep these exact commands.
    owner.submittedPassNames = Object.freeze(owner.framePassNames ?? []);
    collectFailure(state, () => owner.gpuPassTimingCapture?.markSubmitted(completion));
  }
  publishRenderSubmission(world, {
    accepted:
      input.isCurrent?.() !== false &&
      works.every((view) => view.isCurrent?.() !== false) &&
      (!sharedFeatureGraphStaged(world) || sharedFeatureGraphEncoded(world)),
    completion,
    creditCompletion: queue.onSubmittedWorkDoneUnheld?.(),
    generation: input.generation ?? owner?.deviceScope.generation ?? 0,
  });
  return true;
}

/** Physical submission kernel. All owners receive the same queue fence before any settlement. */
export function submitEncodedFrame(
  world: World,
  input: RenderRecordInputState,
  works: readonly RecordedView[],
  state: FrameSubmitState,
): boolean {
  const open = renderFrameEncoder(world);
  if (open.kind !== 'open' || (works.length === 0 && input.shared !== true)) return false;
  const owner = input.rendererInternals;
  const work: RecordedView | undefined =
    input.shared === true && owner !== undefined
      ? {
          beforeSubmit: owner.beforeSubmit,
          reportError: (error) => owner.errorRegistry.fire(error),
        }
      : works.at(-1);
  if (work === undefined) return false;
  let session: RecorderSession | undefined;
  try {
    session = activeRenderProfileSession(owner);
  } catch {}
  let textureMips: ReturnType<RenderSystemInternals['gpuStore']['prepareTextureMips']> | undefined;
  let canvasMips:
    | ReturnType<NonNullable<RenderSystemInternals['dynamicTextureStore']>['prepareMipmaps']>
    | undefined;
  let morph: import('../device/morph-geometry').MorphGeometryWork | undefined;
  try {
    state.result = { ok: false, stage: 'finish' };
    const commands = profiled(session, 'submission/finish', () => {
      textureMips = owner?.gpuStore?.prepareTextureMips();
      if (textureMips !== undefined && !textureMips.ok) {
        work.reportError(textureMips.error);
        return undefined;
      }
      morph = owner?.gpuStore?.morphGeometry.prepare(input.device, work.reportError);
      canvasMips = owner?.dynamicTextureStore?.prepareMipmaps(input.device);
      if (canvasMips !== undefined && !canvasMips.ok) {
        work.reportError(canvasMips.error);
        return undefined;
      }
      const capture = owner?.gpuPassTimingCapture;
      if (capture !== undefined) {
        const tail = capture.encodeTail(open.encoder, owner?.observationGraphGeneration);
        if (!tail.ok) capture.abort({ code: tail.error.code });
      }
      const finished = open.encoder.finish();
      if (!finished.ok) {
        work.reportError(finished.error);
        return undefined;
      }
      return finished.value;
    });
    if (commands === undefined) return false;
    state.result = { ok: false, stage: 'submit' };
    const submitted = profiled(session, 'submission/submit', () => {
      const injected = work.beforeSubmit?.(input.device);
      if (injected !== undefined) {
        state.rejectionCause = injected;
        work.reportError(injected);
        return false;
      }
      const frameCurrent = input.isCurrent?.() !== false;
      const stale = works.find((view) => view.isCurrent?.() === false);
      if (!frameCurrent || stale !== undefined) {
        state.rejectionCause = {
          code: 'frame-generation-stale',
          expected: 'the encoded frame inputs remain current until queue submission',
          hint: 'reprepare the rejected frame with current input owners',
          detail: { frameCurrent },
        };
        try {
          state.rejectionCause = stale?.rejectionCause?.() ?? state.rejectionCause;
        } catch {
          // Diagnostics cannot replace the original submission rejection.
        }
        return false;
      }
      const buffers: CommandBuffer[] = [];
      const mipBuffer = textureMips?.ok ? textureMips.value?.buffer : undefined;
      if (mipBuffer !== undefined) buffers.push(mipBuffer);
      if (canvasMips?.ok) buffers.push(canvasMips.value.buffer);
      if (morph !== undefined) buffers.push(morph.buffer);
      buffers.push(commands);
      const accepted = input.device.queue.submit(buffers);
      if (!accepted.ok) {
        state.rejectionCause = accepted.error;
        work.reportError(accepted.error);
        return false;
      }
      return publishPhysicalSubmission(world, input, works, state, owner);
    });
    if (!submitted) return false;
    return true;
  } catch (cause) {
    state.failures.push(cause);
    return state.result.ok;
  } finally {
    collectFailure(state, () => {
      if (textureMips?.ok) textureMips.value?.complete(state.result.ok);
    });
    collectFailure(state, () => {
      if (canvasMips?.ok) canvasMips.value.complete(state.result.ok);
    });
    collectFailure(state, () => morph?.complete(state.result.ok));
    if (!renderSubmission(world).accepted)
      collectFailure(state, () =>
        owner?.gpuPassTimingCapture?.abort({
          code: state.result.ok ? 'scene-input-pending' : state.result.stage,
        }),
      );
    closeFrameEncoder(world);
  }
}

function pendingViewWork(
  owner: ViewSettlementOwner,
  attempt: ViewRecordAttemptState,
): RecordedView {
  const { internals } = owner;
  const generation = attempt.generation;
  return {
    presentation: 'pending',
    isCurrent: () => recordContext(internals).deviceScope.generation === generation,
    beforeSubmit: internals.beforeSubmit,
    reportError: (error) => internals.errorRegistry.fire(error),
  };
}

type ViewSubmitWork =
  | { readonly kind: 'ready'; readonly work: RecordedView }
  | { readonly kind: 'held' | 'rejected' };

/** Admit only this view's prepared barrier or actual encoded product to the shared submit. */
function selectViewWork(
  owner: ViewSettlementOwner,
  attempt: ViewRecordAttemptState,
  state: FrameSubmitState,
): ViewSubmitWork {
  const preparation = attempt.preparation;
  if (preparation?.kind === 'failed') {
    if (!preparation.reported) state.failures.push(preparation.cause);
    return { kind: 'rejected' };
  }
  if (preparation?.kind === 'rejected' || preparation === undefined) return { kind: 'rejected' };
  if (preparation.kind === 'held') return { kind: 'held' };
  if (preparation.kind === 'pending' || attempt.encoding?.kind === 'pending')
    return { kind: 'ready', work: pendingViewWork(owner, attempt) };
  if (attempt.encoding?.kind === 'encoded') {
    const encoded = attempt.encoding.value;
    return {
      kind: 'ready',
      work: encoded.kind === 'capture' ? encoded.work : encoded.encoded.work,
    };
  }
  if (attempt.encoding?.kind === 'failed') state.failures.push(attempt.encoding.cause);
  else if (attempt.outcome?.kind === 'failed') state.failures.push(attempt.outcome.error);
  return { kind: 'rejected' };
}

/** Shared kernel for the Record system and explicit low-level submission fixtures. */
export function encodeFramePresentation(
  world: World,
  input: RenderRecordInputState,
  encoder: RhiCommandEncoder,
  sceneOutputEncoded: boolean,
): void {
  let session: RecorderSession | undefined;
  try {
    session = activeRenderProfileSession(input.rendererInternals);
  } catch {}
  profiled(session, 'submission/presentation', () =>
    encodeSurfaceUi(world, input.rendererInternals, input.frameId, encoder, sceneOutputEncoded),
  );
}

/** A preparation barrier has not initialized the surface behind its UI. */
function hasEncodedSurfaceView(world: World, primary: EntityHandle | undefined): boolean {
  const frame = renderSubmission(world).frame;
  const encodedDisplay = (entity: EntityHandle): boolean => {
    const attempt = readViewState<ViewRecordAttemptState>(world, entity, ViewRecordAttempt);
    return (
      attempt?.frame === frame &&
      attempt.encoding?.kind === 'encoded' &&
      attempt.encoding.value.kind === 'display'
    );
  };
  // Primary display recording is absent from the composed recorder list.
  // Attempts use Render World frame identity, not UI/public observation identity.
  if (!viewComposition(world).active && primary !== undefined && encodedDisplay(primary))
    return true;
  for (const view of viewComposition(world).recorded) {
    if (view.target !== undefined) continue;
    if (encodedDisplay(view.entity)) return true;
  }
  return false;
}

/** All required presentation products must exist before the physical submit owner runs. */
function frameOutputsReady(
  world: World,
  input: RenderRecordInputState,
  state: FrameSubmitState,
): boolean {
  if (state.composite === 'pending') return true;
  if (input.composite === true && state.composite !== 'encoded') return false;
  const ui = surfaceUi(world);
  return ui === undefined || ui.encodedFrame === input.frameId;
}

export function registerFrameSubmitSystems(world: World): void {
  const compositeToken = addSimpleSystem(world, RenderRecord, {
    name: RENDER_COMPOSITE_ENCODE_SYSTEM,
    after: [RenderViewGraphEncodeOrder],
    queries: [{ read: [ViewRecordAttempt] }],
    fn: (w, [rows]) => {
      const state = frameSubmitOutcome(w);
      if (!w.hasResource(RenderRecordInput)) return;
      const input = w.getResource(RenderRecordInput);
      if (input.composite !== true) return;
      const frame = renderSubmission(w).frame;
      for (const row of rows) {
        const attempt = readViewState<ViewRecordAttemptState>(w, row.entity, ViewRecordAttempt);
        if (attempt?.frame === frame && attempt.encoding?.kind === 'pending') {
          state.composite = 'pending';
          return;
        }
      }
      const encoder = renderFrameEncoder(w);
      if (encoder.kind !== 'open') {
        state.composite = 'rejected';
        return;
      }
      try {
        state.composite = encodeComposite(w, input, encoder.encoder) ? 'encoded' : 'rejected';
      } catch (cause) {
        state.composite = 'rejected';
        state.failures.push(cause);
      }
    },
  });
  const uiToken = addSimpleSystem(world, RenderRecord, {
    name: RENDER_SURFACE_UI_ENCODE_SYSTEM,
    ...(compositeToken ? { after: [compositeToken] } : {}),
    fn: (w) => {
      if (!w.hasResource(RenderRecordInput)) return;
      const input = w.getResource(RenderRecordInput);
      const encoder = renderFrameEncoder(w);
      if (encoder.kind !== 'open') return;
      const state = frameSubmitOutcome(w);
      if (state.composite === 'pending') return;
      try {
        const sceneOutputEncoded =
          state.composite === 'encoded' ||
          (renderSubmission(w).open &&
            hasEncodedSurfaceView(w, input.rendererInternals?.viewEntity));
        encodeFramePresentation(w, input, encoder.encoder, sceneOutputEncoded);
      } catch (cause) {
        state.failures.push(cause);
      }
    },
  });
  addSimpleSystem(world, RenderRecord, {
    set: RenderFrameSubmitOrder,
    name: RENDER_FRAME_SUBMIT_SYSTEM,
    ...(uiToken ? { after: [uiToken] } : {}),
    queries: [{ read: [ViewRecordAttempt, ViewFrame, ViewRecorder] }],
    fn: (w, [rows]) => {
      if (!w.hasResource(RenderRecordInput)) return;
      const input = w.getResource(RenderRecordInput);
      if (input.rendererInternals === undefined) return;
      const state = frameSubmitOutcome(w);
      if (!frameOutputsReady(w, input, state)) return;
      if (!renderSubmission(w).open) {
        submitEncodedFrame(w, input, [], state);
        return;
      }
      const works: RecordedView[] = [];
      const frame = renderSubmission(w).frame;
      for (const row of rows) {
        const entity = row.entity;
        const attempt = requireViewState<ViewRecordAttemptState>(w, entity, ViewRecordAttempt);
        const staged = requireViewState<ViewFrameState>(w, entity, ViewFrame);
        if (staged.frame !== frame) continue;
        if (attempt.frame !== frame) return;
        const selected = selectViewWork(requireViewOwner(w, entity), attempt, state);
        if (selected.kind === 'rejected') return;
        if (selected.kind === 'ready') works.push(selected.work);
      }
      submitEncodedFrame(w, input, works, state);
    },
  });
  addSimpleSystem(world, RenderRecord, {
    name: 'render-frame-submit-report',
    after: [RenderViewRecordSettleOrder],
    fn: (w) => {
      if (!w.hasResource(RenderRecordInput)) return;
      const encoder = renderFrameEncoder(w);
      if (encoder.kind === 'failed')
        w.getResource(RenderRecordInput).rendererInternals?.errorRegistry.fire(encoder.error);
    },
  });
}
