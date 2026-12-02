import type { World } from '@forgeax/engine-ecs';
import { EMPTY_GPU_DRAW_SELECTION, type GpuDrawSelection } from '../gpu-driven/draw-selection';
import type { GpuDrivenMaterialProgramIndex } from '../gpu-driven/material-artifacts';
import type { PreparedGpuDrivenFrame } from '../gpu-driven/production-raster';
import type { GpuDrivenRecordInput } from '../record/frame';
import type { RenderSystemInternals } from '../record/render-context';
import type { GpuRasterOwnership } from '../scene/render-scene';
import {
  RenderGpuDrivenPrepareOrder,
  RenderGpuDrivenRasterOrder,
  RenderOpaquePlanOrder,
  RenderSkinDemandOrder,
} from '../system-order';
import {
  selectedGpuDrivenFrame,
  storeViewGpuDrivenOutcome,
  ViewGpuDriven,
  ViewGpuDrivenPrepareInput,
  viewGpuDrivenOf,
  viewGpuDrivenSourcesOf,
} from './gpu-driven-systems';
import { ViewPassPlans, viewPassPlanQueue } from './pass-plan-systems';
import { ViewRecorder } from './render-views';
import { RenderQueue, renderWorldFor } from './render-world';

import { addViewEachSystem } from './view-field';
import { requireViewOwner } from './view-settlement';

export const RENDER_GPU_DRIVEN_RASTER_SYSTEM = 'render-gpu-driven-raster';

/** The raster geometry and shadow ownership this view's frame records. */
export interface GpuDrivenRasterLane {
  readonly raster: PreparedGpuDrivenFrame | undefined;
  readonly selection: GpuDrawSelection;
  readonly ownership: GpuRasterOwnership | undefined;
}

/** One derivation shared by the Queue system and a direct positional recorder. */
function rasterLane(
  frame: GpuDrivenRecordInput | undefined,
  prepared: PreparedGpuDrivenFrame | undefined,
  captureShadows: boolean,
  programs: GpuDrivenMaterialProgramIndex | undefined,
): GpuDrivenRasterLane {
  const raster = frame?.geometryLane === 'direct' ? undefined : prepared;
  const selection = raster?.selection ?? EMPTY_GPU_DRAW_SELECTION;
  const shadows =
    !captureShadows &&
    raster?.shadowSelection !== undefined &&
    raster.shadowViewPool !== undefined &&
    programs !== undefined
      ? { selection: raster.shadowSelection, programs }
      : undefined;
  return {
    raster,
    selection,
    ownership: raster === undefined ? undefined : { selection, shadows },
  };
}

/** A view records the Queue product; a direct recorder retains its positional lane. */
export function consumeViewGpuDrivenRaster(
  internals: RenderSystemInternals,
  input: GpuDrivenRecordInput | undefined,
  frame: GpuDrivenRecordInput | undefined,
  prepared: PreparedGpuDrivenFrame | undefined,
  captureShadows: boolean,
  programs: GpuDrivenMaterialProgramIndex | undefined,
): GpuDrivenRasterLane {
  if (internals.viewEntity === undefined || input === undefined) {
    const lane = rasterLane(frame, prepared, captureShadows, programs);
    input?.onRasterLane?.(lane.ownership);
    return lane;
  }
  const outcome = viewGpuDrivenOf(renderWorldFor(internals), internals.viewEntity);
  if (outcome?.kind === 'failed') throw outcome.cause;
  if (outcome?.kind !== 'selected' || outcome.raster === undefined)
    throw new Error(`${RENDER_GPU_DRIVEN_RASTER_SYSTEM} did not stage the recorded view`);
  return outcome.raster;
}

/** Stage the next lane after Skin consumed the previous one, and refine HZB before compile. */
export function registerGpuDrivenRasterSystem(world: World): void {
  addViewEachSystem(world, RenderQueue, {
    set: RenderGpuDrivenRasterOrder,
    name: RENDER_GPU_DRIVEN_RASTER_SYSTEM,
    after: [RenderGpuDrivenPrepareOrder, RenderSkinDemandOrder, RenderOpaquePlanOrder],
    read: [ViewRecorder, ViewGpuDriven, ViewPassPlans],
    optional: [ViewGpuDrivenPrepareInput],
    each: (w, entity) => {
      const outcome = viewGpuDrivenOf(w, entity);
      if (outcome?.kind !== 'selected' || outcome.raster !== undefined) return;
      try {
        const sources = viewGpuDrivenSourcesOf(w, entity);
        if (sources === undefined) return;
        const lane = rasterLane(
          selectedGpuDrivenFrame(outcome, sources.gpuDriven),
          outcome.preparation?.prepared,
          sources.captureShadows === true,
          sources.shadowCasterProjection?.materialPrograms,
        );
        requireViewOwner(w, entity).scene.stageRasterLane(lane.ownership);
        const queue = viewPassPlanQueue(w, entity);
        if (queue.opaque !== undefined) {
          queue.requestedLateOcclusion = queue.opaque.lateOcclusion;
          queue.opaque = {
            ...queue.opaque,
            lateOcclusion: queue.opaque.lateOcclusion && lane.raster !== undefined,
          };
        }
        storeViewGpuDrivenOutcome(w, entity, { ...outcome, raster: lane });
      } catch (cause) {
        storeViewGpuDrivenOutcome(w, entity, {
          kind: 'failed',
          code: 'raster-lane-rejected',
          cause,
        });
      }
    },
  });
}
