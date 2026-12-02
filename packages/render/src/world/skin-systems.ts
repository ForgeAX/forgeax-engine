import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { isTemporalAntialias } from '../components/camera';
import type { GpuDrawSelection } from '../gpu-driven/draw-selection';
import type { SkinTaskBinding } from '../record/skin-tasks';
import type { ExtractedFrame, RenderableSnapshot } from '../render-system-extract';
import { recordRetirementError } from '../render-system-record-attempt';
import { sparseRowsOf } from '../scene/frame-list';
import {
  RenderGpuDrivenPrepareOrder,
  RenderRecordCommitOrder,
  RenderRecordRetireOrder,
  RenderSkinDemandOrder,
  RenderSkinTrackOrder,
} from '../system-order';
import { standardSceneTemporalDemand } from '../temporal/standard-scene-data';
import { viewRecordHistory } from './record-history';
import { ViewRecorder, ViewSubmission } from './render-views';
import { RenderCleanup, RenderQueue, renderSubmission } from './render-world';
import { recordsCaptures, viewShadowCastersOf } from './shadow-caster-systems';
import {
  addSimpleSystem,
  addViewEachSystem,
  attachViewState,
  defineViewStateComponent,
  readViewState,
  requireViewField,
  requireViewState,
} from './view-field';
import {
  currentViewState,
  ViewFrame,
  type ViewFrameState,
  viewFrameOf,
} from './view-frame-systems';
import { recordContext } from './view-record-context';
import {
  RENDER_SKIN_COMPLETE_SYSTEM,
  registerViewCommit,
  requireViewOwner,
  type ViewSettlementOwner,
} from './view-settlement';

/** System names other Render World systems order against. */
export const RENDER_SKIN_DEMAND_SYSTEM = 'render-skin-demand';

/**
 * The CPU Skin rows a view may draw, keyed by the complete entity handle: the row's task
 * binding, composed and uploaded in RenderQueue, or `undefined` when the row
 * has no Scene slot or no current pose (no draw). Recording only reads it; a
 * CPU Skin draw whose row is absent is a `skin-demand-missing` diagnostic.
 */
export type SkinDemandSet = ReadonlyMap<number, SkinTaskBinding | undefined>;

/** The GPU raster lane `render-skin-demand` predicts this frame's GPU-drawn Skin rows from. */
export interface SkinDemandLane {
  /** The lane's GPU draw selection: a row it owns entirely draws on the GPU in the main view. */
  readonly selection: Pick<GpuDrawSelection, 'ownsAll'>;
  /** GPU Shadow executions covered by the current accepted program proof. */
  readonly shadowSelection: Pick<GpuDrawSelection, 'ownsAll'> | undefined;
}

/**
 * The Skin rows a CPU walk may draw, given the GPU lane `owner` that draws a
 * row it owns entirely; without an owner every row may draw on the CPU. A row
 * without GPU-driven draws (unbatched geometry) or a member of a binding the
 * selection does not cover stays.
 */
export function cpuSkinRows(
  rows: Iterable<RenderableSnapshot>,
  owner: Pick<GpuDrawSelection, 'ownsAll'> | undefined,
): Iterable<RenderableSnapshot> {
  if (owner === undefined) return rows;
  return (function* () {
    for (const row of rows) if (!owner.ownsAll(row)) yield row;
  })();
}

/** A view's demand set, or the structured cause its recording reports. */
export type SkinDemandResult =
  | { readonly ok: true; readonly value: SkinDemandSet }
  | { readonly ok: false; readonly cause: unknown };

/**
 * The CPU Skin rows this view's frame may draw, read only from the ViewFrame
 * cull, the view's `render-shadow-casters` projection and its GPU raster
 * lane. On the GPU lane the main view draws the residual rows of the
 * committed raster selection; before a commit (pipelines still preparing)
 * the latest staged lane predicts them. A consumer that records every Skin
 * row on the CPU (temporal scene data, coverage, outline, capture or the
 * direct lane) widens it to every author-visible Skin row. Shadow views add
 * the projected Skin casters the GPU shadow views do not draw.
 */
function* skinDemandRows(
  world: World,
  entity: EntityHandle,
  owner: ViewSettlementOwner,
  frame: ExtractedFrame,
): Generator<RenderableSnapshot> {
  const { internals } = owner;
  const capture = recordsCaptures(internals, frame);
  const camera = frame.cameras[0];
  const lane =
    capture ||
    recordContext(internals).captureView !== undefined ||
    camera?.dynamicResolution !== undefined ||
    camera?.outline !== undefined ||
    camera?.screenSpaceReflection !== undefined ||
    standardSceneTemporalDemand(camera, internals.standardProfile?.visibleSurface === true) ||
    viewFrameOf(world, entity)?.opts.geometryLane === 'direct'
      ? undefined
      : owner.scene.skinDemandLane();
  // Capture and TAA requests draw rows the camera frustum rejects.
  const admitted = !capture && !isTemporalAntialias(camera?.antialias);
  const owned = lane === undefined ? undefined : frame.gpuOwned;
  const main =
    owned !== undefined
      ? (owned.residualSkin?.() ?? owned.residual(owned.selection))
      : cpuSkinRows(sparseRowsOf(frame.renderables, 'skin'), lane?.selection);
  for (const row of main)
    if (
      row.skinBinding !== undefined &&
      row.authorVisible !== false &&
      (!admitted || frame.cameraVisible?.(row) !== false)
    )
      yield row;
  yield* viewShadowCastersOf(world, entity, lane?.shadowSelection, capture) ?? [];
}

/** Payload of {@link ViewSkinDemand}; `frame` is the renderer frame `result` belongs to. */
export interface ViewSkinDemandState {
  frame: number;
  result: SkinDemandResult | undefined;
}

/** Every recording view's CPU Skin demand; written by `render-skin-demand` in RenderQueue. */
export const ViewSkinDemand = defineViewStateComponent('ViewSkinDemand');

/** The view's demand of the current renderer frame; undefined when it was not prepared. */
export function viewSkinDemandOf(
  world: World,
  entity: EntityHandle | undefined,
): SkinDemandResult | undefined {
  return currentViewState<ViewSkinDemandState>(world, entity, ViewSkinDemand)?.result;
}

export function registerSkinDemandSystem(world: World): void {
  addSimpleSystem(world, RenderQueue, {
    set: RenderSkinDemandOrder,
    name: RENDER_SKIN_DEMAND_SYSTEM,
    after: [RenderGpuDrivenPrepareOrder],
    queries: [{ read: [ViewRecorder, ViewFrame], optional: [ViewSkinDemand] }],
    fn: (w, [rows]) => {
      const frame = renderSubmission(w).frame;
      const first: [EntityHandle, ViewSkinDemandState][] = [];
      rows.forEach((row) => {
        const entity = row.entity;
        const view = requireViewState<ViewFrameState>(w, entity, ViewFrame);
        if (view.frame !== frame) return;
        let result: SkinDemandResult | undefined;
        if (view.mode !== false && view.result?.ok === true) {
          try {
            const owner = requireViewOwner(w, entity);
            result = {
              ok: true,
              value: owner.skin.prepareDemand(skinDemandRows(w, entity, owner, view.result.value)),
            };
          } catch (cause) {
            result = { ok: false, cause };
          }
        }
        const demand = readViewState<ViewSkinDemandState>(w, entity, ViewSkinDemand);
        if (demand === undefined) {
          first.push([entity, { frame, result }]);
          return;
        }
        demand.frame = frame;
        demand.result = result;
      });
      for (const [entity, state] of first) attachViewState(w, entity, ViewSkinDemand, state);
    },
  });
}

export function registerSkinSettlement(world: World): void {
  registerViewCommit(
    world,
    RenderSkinTrackOrder,
    ({ skin, internals }, renderWorld) => {
      const completion = renderSubmission(renderWorld).completion;
      if (completion === undefined) return;
      try {
        skin.trackSubmittedWork(completion);
      } catch (cause) {
        internals.errorRegistry.fire(recordRetirementError([cause]));
      }
    },
    RenderRecordCommitOrder,
  );
  addViewEachSystem(world, RenderCleanup, {
    name: RENDER_SKIN_COMPLETE_SYSTEM,
    read: [ViewRecorder, ViewSubmission],
    after: [RenderRecordRetireOrder],
    each: (w, entity) => {
      if (requireViewField(w, entity, ViewSubmission, 'attempt') !== renderSubmission(w).frame)
        return;
      const { skin, internals } = requireViewOwner(w, entity);
      const failures = skin.complete(
        requireViewField(w, entity, ViewSubmission, 'accepted') &&
          requireViewField(w, entity, ViewSubmission, 'scene') &&
          viewRecordHistory(w, entity)?.presentation === 'ready',
      );
      if (failures.length > 0) internals.errorRegistry.fire(recordRetirementError(failures));
    },
  });
}
