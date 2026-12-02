import { defineResource, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { type VisibleSurfaceProjection, VisibleSurfaceRows } from '../raytracing/visible-surface';
import {
  commitDiffuseGi,
  type FrameDiffuseGi,
  prepareViewDiffuseGi,
  type ViewDiffuseGiOutcome,
} from '../record/frame-diffuse-gi';
import type { ProjectedRows } from '../scene/row-projection';
import {
  GiSubmissionCommitOrder,
  RenderCascadeFitOrder,
  RenderScenePublishOrder,
  RenderViewFrameOrder,
  ViewDiffuseGiOrder,
  ViewReflectionProbesOrder,
  VisibleSurfaceRowsOrder,
} from '../system-order';
import { ViewCascadeFit } from './render-lights';
import { ViewRecorder } from './render-views';
import { RenderCleanup, RenderCommit, RenderPrepare, renderSubmission } from './render-world';
import {
  addSimpleSystem,
  defineViewStateComponent,
  registerViewOutcomeSystem,
  requireViewState,
  SKIP_VIEW_OUTCOME,
  type ViewFrameOutcome,
} from './view-field';
import { currentViewState, ViewFrame, type ViewFrameState } from './view-frame-systems';
import { requireViewOwner } from './view-settlement';

export const GI_SUBMISSION_COMMIT_SYSTEM = 'gi-submission-commit';
export const GI_SUBMISSION_CLEANUP_SYSTEM = 'gi-submission-cleanup';
export const VISIBLE_SURFACE_ROWS_SYSTEM = 'visible-surface-rows';
export const VIEW_DIFFUSE_GI_SYSTEM = 'view-diffuse-gi';

export interface GiSubmissionQueue {
  readonly prepared: FrameDiffuseGi[];
  readonly submitted: FrameDiffuseGi[];
}

export const GiSubmissions = defineResource<GiSubmissionQueue>('GiSubmissions');

export function giSubmissionsOf(world: World | undefined): GiSubmissionQueue | undefined {
  return world?.hasResource(GiSubmissions) === true ? world.getResource(GiSubmissions) : undefined;
}

export function requireGiSubmissions(internals: {
  readonly renderWorld?: World | undefined;
}): GiSubmissionQueue {
  const queue = giSubmissionsOf(internals.renderWorld);
  if (queue === undefined)
    throw new Error('diffuse GI submission requires the Renderer frame entry of its Render World');
  return queue;
}

export function registerGiSystems(world: World): void {
  if (world.hasResource(GiSubmissions)) return;
  world.insertResource(GiSubmissions, { prepared: [], submitted: [] });
  addSimpleSystem(world, RenderCommit, {
    set: GiSubmissionCommitOrder,
    name: GI_SUBMISSION_COMMIT_SYSTEM,
    fn: (w) => {
      for (const gi of w.getResource(GiSubmissions).submitted) commitDiffuseGi(gi);
    },
  });
  addSimpleSystem(world, RenderCleanup, {
    name: GI_SUBMISSION_CLEANUP_SYSTEM,
    fn: (w) => {
      const queue = w.getResource(GiSubmissions);
      for (const gi of queue.prepared) gi.probePlacement?.abort();
      queue.prepared.length = 0;
      queue.submitted.length = 0;
    },
  });
}

export interface VisibleSurfaceState {
  readonly rows: VisibleSurfaceRows;
  projection: VisibleSurfaceProjection | undefined;
  failure: unknown;
}

export const VisibleSurfaceInput = defineResource<VisibleSurfaceState>('VisibleSurfaceInput');

export interface VisibleSurfaceSource {
  readonly enabled: () => boolean;
  readonly retained: () => ProjectedRows | undefined;
  readonly maxRecords: () => number;
}

export function visibleSurfaceOf(world: World): VisibleSurfaceState | undefined {
  return world.hasResource(VisibleSurfaceInput)
    ? world.getResource(VisibleSurfaceInput)
    : undefined;
}

export function registerVisibleSurfaceSystem(world: World, source: VisibleSurfaceSource): void {
  world.insertResource(VisibleSurfaceInput, {
    rows: new VisibleSurfaceRows(),
    projection: undefined,
    failure: undefined,
  });
  addSimpleSystem(world, RenderPrepare, {
    set: VisibleSurfaceRowsOrder,
    name: VISIBLE_SURFACE_ROWS_SYSTEM,
    after: [RenderScenePublishOrder],
    runIf: source.enabled,
    fn: (w) => {
      const state = w.getResource(VisibleSurfaceInput);
      state.projection = undefined;
      state.failure = undefined;
      const retained = source.retained();
      if (retained === undefined) return;
      const updated = state.rows.update(retained, source.maxRecords());
      if (updated.ok) state.projection = updated.value;
      else state.failure = updated.error;
    },
  });
}

export const ViewDiffuseGi = defineViewStateComponent('ViewDiffuseGi');

export function viewDiffuseGiOf(
  world: World,
  entity: EntityHandle | undefined,
): ViewDiffuseGiOutcome | undefined {
  return currentViewState<ViewFrameOutcome<ViewDiffuseGiOutcome>>(world, entity, ViewDiffuseGi)
    ?.outcome;
}

export function registerViewDiffuseGiSystem(world: World): void {
  registerViewOutcomeSystem<ViewDiffuseGiOutcome, 'ViewDiffuseGi'>(world, {
    schedule: RenderPrepare,
    name: VIEW_DIFFUSE_GI_SYSTEM,
    set: ViewDiffuseGiOrder,
    after: [
      RenderViewFrameOrder,
      RenderCascadeFitOrder,
      VisibleSurfaceRowsOrder,
      ViewReflectionProbesOrder,
    ],
    read: [ViewRecorder, ViewFrame],
    optional: [ViewDiffuseGi, ViewCascadeFit],
    component: ViewDiffuseGi,
    frameOf: (w) => renderSubmission(w).frame,
    evaluate: (w, entity, frame) => {
      const staged = requireViewState<ViewFrameState>(w, entity, ViewFrame);
      if (staged.frame !== frame || staged.result?.ok !== true) return SKIP_VIEW_OUTCOME;
      return prepareViewDiffuseGi(w, entity, requireViewOwner(w, entity), staged);
    },
  });
}
