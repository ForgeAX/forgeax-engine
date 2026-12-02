import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { SelectedEnvironmentFrame } from '../environment/frame';
import { releaseAtmosphere, settleAtmospherePublish } from '../environment/storage';
import { commitSubmittedVolumetricFog } from '../record/volumetric-fog-commit';
import { captureOnlyCameras } from '../render-system-projections';
import {
  RenderAtmosphereCommitOrder,
  RenderEnvironmentAdmitOrder,
  RenderEnvironmentCommitOrder,
  RenderFogCommitOrder,
  RenderRecordCommitOrder,
  RenderViewFrameOrder,
} from '../system-order';
import { ViewRecorder, ViewSubmission } from './render-views';
import { RenderCleanup, RenderPrepare, renderSubmission } from './render-world';

import {
  addSimpleSystem,
  defineViewStateComponent,
  registerViewOutcomeSystem,
  requireViewField,
  requireViewState,
  SKIP_VIEW_OUTCOME,
  type ViewFrameOutcome,
} from './view-field';
import { currentViewState, ViewFrame, type ViewFrameState } from './view-frame-systems';
import { recordContext } from './view-record-context';
import {
  RENDER_ENVIRONMENT_DISCARD_SYSTEM,
  registerViewCommit,
  requireViewOwner,
  type ViewSettlementOwner,
} from './view-settlement';

export function registerEnvironmentSystems(world: World): void {
  registerViewCommit(
    world,
    RenderEnvironmentCommitOrder,
    ({ frameState }) => {
      const generation = frameState.environmentGeneration;
      if (generation === undefined) return;
      frameState.environmentLifecycle?.publish(generation);
      frameState.environmentGeneration = undefined;
    },
    RenderRecordCommitOrder,
    'scene',
  );
  registerViewCommit(
    world,
    RenderAtmosphereCommitOrder,
    ({ frameState }) => settleAtmospherePublish(frameState, true),
    RenderEnvironmentCommitOrder,
    'accepted',
  );
  registerViewCommit(
    world,
    RenderFogCommitOrder,
    ({ frameState, internals }) => {
      const staged = frameState.volumetricFogCandidate;
      if (staged === undefined) return;
      frameState.volumetricFogCandidate = undefined;
      commitSubmittedVolumetricFog(internals, frameState, staged);
    },
    RenderAtmosphereCommitOrder,
    'scene',
  );
  addSimpleSystem(world, RenderCleanup, {
    name: RENDER_ENVIRONMENT_DISCARD_SYSTEM,
    queries: [{ read: [ViewRecorder, ViewSubmission] }],
    fn: (world, [views]) => {
      const frame = renderSubmission(world).frame;
      views.forEach((row) => {
        const entity = row.entity;
        const { frameState } = requireViewOwner(world, entity);
        const stage = frameState.rejectedStage;
        frameState.rejectedStage = undefined;
        frameState.volumetricFogCandidate = undefined;
        if (
          requireViewField(world, entity, ViewSubmission, 'attempt') !== frame ||
          requireViewField(world, entity, ViewSubmission, 'accepted')
        )
          return;
        settleAtmospherePublish(frameState, false);
        const generation = frameState.environmentGeneration;
        if (generation === undefined) return;
        if (stage !== undefined)
          frameState.environmentLifecycle?.recordStageFailure(stage, generation);
        frameState.environmentLifecycle?.discard(generation);
        frameState.environmentGeneration = undefined;
      });
    },
  });
}

export const VIEW_ENVIRONMENT_ADMIT_SYSTEM = 'render-environment-admit';

export type ViewEnvironmentOutcome =
  | { readonly kind: 'admitted' | 'rejected' }
  | { readonly kind: 'failed'; readonly cause: unknown };

const ADMITTED = Object.freeze({ kind: 'admitted' } as const);
const REJECTED = Object.freeze({ kind: 'rejected' } as const);

export const ViewEnvironment = defineViewStateComponent('ViewEnvironment');

export function viewEnvironmentOf(
  world: World,
  entity: EntityHandle | undefined,
): ViewEnvironmentOutcome | undefined {
  return currentViewState<ViewFrameOutcome<ViewEnvironmentOutcome>>(world, entity, ViewEnvironment)
    ?.outcome;
}

export function consumeViewEnvironment(
  world: World,
  entity: EntityHandle | undefined,
): 'admitted' | 'rejected' {
  const outcome = viewEnvironmentOf(world, entity);
  if (outcome === undefined)
    throw new Error(`${VIEW_ENVIRONMENT_ADMIT_SYSTEM} did not admit the recorded view`);
  if (outcome.kind === 'failed') throw outcome.cause;
  return outcome.kind;
}

function admitViewEnvironment(
  { frameState, internals }: ViewSettlementOwner,
  staged: ViewFrameState,
): ViewEnvironmentOutcome {
  if (staged.result?.ok !== true) return REJECTED;
  const frame = staged.result.value;
  const cameraCount =
    staged.mode === 'capture'
      ? captureOnlyCameras(frame.cameras, staged.opts.cameraEntityKey).length
      : frame.cameras.length;
  const environment = frame.environment;
  frameState.environmentFrame = environment as SelectedEnvironmentFrame | undefined;
  if (environment?.source.kind !== 'atmosphere') releaseAtmosphere(internals);
  const lifecycle = frameState.environmentLifecycle;
  if (lifecycle === undefined) return REJECTED;
  lifecycle.bindScope(recordContext(internals).deviceScope);
  if (frame.fogFailure !== undefined) lifecycle.recordSelectionFailure(frame.fogFailure);
  if (!frame.environmentReady || environment === undefined) {
    frameState.temporalView.discard();
    return cameraCount === 0 ? ADMITTED : REJECTED;
  }
  const candidate = lifecycle.ensure(environment);
  if (!candidate.ok) {
    lifecycle.recordCandidateFailure(candidate.error);
    internals.errorRegistry.fire(candidate.error);
    return REJECTED;
  }
  if (!lifecycle.isActive(candidate.value)) frameState.environmentGeneration = candidate.value;
  return ADMITTED;
}

export function registerEnvironmentAdmissionSystem(world: World): void {
  registerViewOutcomeSystem<ViewEnvironmentOutcome, 'ViewEnvironment'>(world, {
    schedule: RenderPrepare,
    name: VIEW_ENVIRONMENT_ADMIT_SYSTEM,
    set: RenderEnvironmentAdmitOrder,
    after: [RenderViewFrameOrder],
    read: [ViewRecorder, ViewFrame],
    component: ViewEnvironment,
    frameOf: (w) => renderSubmission(w).frame,
    evaluate: (w, entity, frame) => {
      const staged = requireViewState<ViewFrameState>(w, entity, ViewFrame);
      if (staged.frame !== frame || staged.result?.ok !== true) return SKIP_VIEW_OUTCOME;
      try {
        return admitViewEnvironment(requireViewOwner(w, entity), staged);
      } catch (cause) {
        return { kind: 'failed', cause };
      }
    },
  });
}
