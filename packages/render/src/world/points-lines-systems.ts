import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type {
  PointsLinesFrameOutcome,
  StandardPointsLinesOwner,
} from '../points-lines/standard-owner';
import { standardTopologyKind } from '../record/frame-lighting';
import { RenderCascadeFitOrder, RenderViewFrameOrder } from '../system-order';
import { viewLightsOf } from './render-lights';
import { ViewRecorder, ViewSubmission } from './render-views';
import { RenderCleanup, RenderCommit, RenderPrepare, renderSubmission } from './render-world';
import { addViewEachSystem, requireViewField, requireViewState } from './view-field';
import { stagedViewInputs, ViewFrame, type ViewFrameState } from './view-frame-systems';
import { ViewPointsLines, viewPointsLinesState } from './view-points-lines';
import { recordContext } from './view-record-context';
import { requireViewOwner, type ViewSettlementOwner } from './view-settlement';

export const POINTS_LINES_COMMIT_SYSTEM = 'points-lines-commit';
export const POINTS_LINES_DISCARD_SYSTEM = 'points-lines-discard';
export const VIEW_POINTS_LINES_SYSTEM = 'view-points-lines';
export const POINTS_LINES_SETTLE_SYSTEM = 'points-lines-settle';

/** Admit and upload the staged view's Points/Lines rows into `owner`; never throws. */
function preparePointsLines(
  world: World,
  entity: EntityHandle,
  staged: ViewFrameState,
  view: ViewSettlementOwner,
  owner: StandardPointsLinesOwner,
): PointsLinesFrameOutcome {
  try {
    const { frame, source: resourceWorld } = stagedViewInputs(world, staged);
    const lights = viewLightsOf(world, entity);
    // The lane follows the frame's Standard topology, which the same lights decide.
    const clustered =
      lights !== undefined &&
      standardTopologyKind(
        view.internals.device.caps.storageBuffer,
        lights.point.length + lights.spot.length + lights.rect.length,
      ) === 'clustered';
    // The retained set before the camera cull: a capture pass admits rows the main
    // camera culled, so the cull must not shrink what is prepared.
    const uncull = view.scene.shadowCasterProjection()?.renderables;
    const outcome = owner.prepareFrame(uncull ?? frame.renderables, () => resourceWorld, clustered);
    // The view's parameter buffer grows before recording addresses its slots.
    if (outcome.ok && (outcome.rows.size === 0 || outcome.slots > 0))
      recordContext(view.internals)
        .getPipelineState()
        ?.ensurePointsLinesViewCapacity?.(outcome.slots);
    return outcome;
  } catch (cause) {
    return { ok: false, cause };
  }
}

/**
 * A view's own attempt of this frame decides its Points/Lines observations: an
 * accepted attempt publishes them and fences its retired GPU rows behind the
 * frame's completion, a rejected one drops them. A held view keeps its last
 * publication.
 */
export function registerPointsLinesSystems(world: World): void {
  const ownerOf = (w: World, entity: EntityHandle) =>
    viewPointsLinesState(w, requireViewField(w, entity, ViewPointsLines, 'state'));
  addViewEachSystem(world, RenderPrepare, {
    name: VIEW_POINTS_LINES_SYSTEM,
    after: [RenderViewFrameOrder, RenderCascadeFitOrder],
    read: [ViewRecorder, ViewFrame, ViewPointsLines],
    each: (w, entity) => {
      const frame = renderSubmission(w).frame;
      const staged = requireViewState<ViewFrameState>(w, entity, ViewFrame);
      if (staged.frame !== frame || staged.result?.ok !== true || staged.mode === false) return;
      const owner = ownerOf(w, entity);
      owner.stage(frame, preparePointsLines(w, entity, staged, requireViewOwner(w, entity), owner));
    },
  });
  addViewEachSystem(world, RenderCleanup, {
    name: POINTS_LINES_SETTLE_SYSTEM,
    read: [ViewPointsLines],
    each: (w, entity) => ownerOf(w, entity).settle(),
  });
  addViewEachSystem(world, RenderCommit, {
    name: POINTS_LINES_COMMIT_SYSTEM,
    read: [ViewSubmission, ViewPointsLines],
    each: (w, entity) => {
      const { frame, completion } = renderSubmission(w);
      if (
        requireViewField(w, entity, ViewSubmission, 'accepted') &&
        requireViewField(w, entity, ViewSubmission, 'attempt') === frame
      )
        ownerOf(w, entity).commit(completion);
    },
  });
  addViewEachSystem(world, RenderCleanup, {
    name: POINTS_LINES_DISCARD_SYSTEM,
    read: [ViewSubmission, ViewPointsLines],
    each: (w, entity) => {
      if (
        !requireViewField(w, entity, ViewSubmission, 'accepted') &&
        requireViewField(w, entity, ViewSubmission, 'attempt') === renderSubmission(w).frame
      )
        ownerOf(w, entity).discard();
    },
  });
}
