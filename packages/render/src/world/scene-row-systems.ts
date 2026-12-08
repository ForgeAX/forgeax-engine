import type { World } from '@forgeax/engine-ecs';
import type { RhiError } from '@forgeax/engine-rhi';
import type { SceneComposition } from '../scene/scene-composition';
import {
  RenderFogCommitOrder,
  RenderGpuDrivenCommitOrder,
  RenderRecordCommitOrder,
} from '../system-order';
import { ViewRecorder, ViewSubmission } from './render-views';
import { RenderCleanup, RenderCommit, renderSubmission } from './render-world';
import { addSimpleSystem, addViewEachSystem, requireViewField } from './view-field';
import {
  RENDER_GPU_DRIVEN_ABORT_SYSTEM,
  registerViewCommit,
  requireViewOwner,
} from './view-settlement';

/** RenderCommit: the GPU Scene frame stamp and canonical submitted history advance. */
export const RENDER_SCENE_COMMIT_SYSTEM = 'render-scene-commit';
/** RenderCommit: each view adopts the raster lane its accepted attempt staged. */
export const RENDER_VIEW_RASTER_LANE_SYSTEM = 'render-view-raster-lane';

/**
 * The Renderer's shared scene rows advance once per accepted Renderer
 * submission, however many views drew them: the stamp when an accepted view
 * attempt of this frame submitted scene draws, and canonical history when one
 * of those attempts staged temporal data. Each view's GPU raster lane is
 * adopted the same way, for that view's accepted attempt only.
 */
export function registerSceneRowSystems(
  world: World,
  composition: SceneComposition,
  report: (error: RhiError) => void,
): void {
  addSimpleSystem(world, RenderCommit, {
    name: RENDER_SCENE_COMMIT_SYSTEM,
    queries: [{ read: [ViewSubmission] }],
    after: [RenderRecordCommitOrder],
    fn: (w, [views]) => {
      const submission = renderSubmission(w);
      if (!submission.accepted) return;
      let scene = false;
      let temporal = false;
      for (const span of views.spans().unwrap()) {
        const columns = span.get(ViewSubmission);
        for (let index = 0; index < span.length; index++) {
          if (
            columns.accepted[index] !== 1 ||
            columns.scene[index] !== 1 ||
            columns.attempt[index] !== submission.frame
          )
            continue;
          scene = true;
          temporal ||= columns.temporal[index] === 1;
        }
      }
      if (!scene) return;
      const committed = composition.commitFrame(temporal);
      if (!committed.ok) report(committed.error);
    },
  });
  addViewEachSystem(world, RenderCommit, {
    name: RENDER_VIEW_RASTER_LANE_SYSTEM,
    read: [ViewRecorder, ViewSubmission],
    each: (w, entity) => {
      if (
        requireViewField(w, entity, ViewSubmission, 'accepted') &&
        requireViewField(w, entity, ViewSubmission, 'attempt') === renderSubmission(w).frame
      )
        requireViewOwner(w, entity).scene.commitRasterLane();
    },
  });
}

export function registerGpuDrivenSettlement(world: World): void {
  registerViewCommit(
    world,
    RenderGpuDrivenCommitOrder,
    ({ frameState, internals }) => {
      const staged = frameState.gpuDrivenFrame;
      if (staged?.commit === undefined) return;
      staged.prepared._commitResourceReplacement(staged.commit.shadowGraphGeneration);
      const consumed = staged.prepared._consumeSurfaceDynamicInput?.(staged.commit.frameNumber);
      if (consumed !== undefined && !consumed.ok) internals.errorRegistry.fire(consumed.error);
    },
    RenderFogCommitOrder,
    'scene',
  );
  addViewEachSystem(world, RenderCleanup, {
    name: RENDER_GPU_DRIVEN_ABORT_SYSTEM,
    read: [ViewRecorder],
    each: (w, entity) => {
      const owner = requireViewOwner(w, entity);
      owner.frameState.gpuDrivenFrame?.prepared._abortResourceReplacement?.();
      owner.frameState.gpuDrivenFrame = undefined;
    },
  });
}
