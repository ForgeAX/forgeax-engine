import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { DirectionalLight } from '../components/directional-light';
import {
  RenderCascadeFitOrder,
  RenderRecordCommitOrder,
  RenderSceneOrder,
  RenderShadowCommitOrder,
} from '../system-order';
import {
  type CascadeFit,
  type CascadeHistory,
  createViewRecord,
  RenderLight,
  RenderPointShadow,
  renderLightsOf,
  ViewCascadeFit,
  ViewCascadeHistory,
  type ViewRecord,
} from './render-lights';
import {
  RenderView,
  ViewCamera,
  type ViewCameraState,
  type ViewHistory,
  ViewRecorder,
  ViewSubmission,
} from './render-views';
import {
  RenderCleanup,
  RenderCommit,
  RenderExtract,
  RenderPrepare,
  renderSubmission,
} from './render-world';
import { RenderLightInput } from './scene-systems';
import {
  addSimpleSystem,
  addViewEachSystem,
  readViewField,
  requireViewField,
  requireViewState,
} from './view-field';
import {
  RENDER_SHADOW_DISCARD_SYSTEM,
  registerViewCommit,
  requireViewOwner,
  type ViewSettlementOwner,
} from './view-settlement';

/** System names other Render World systems order against. */
export const RENDER_LIGHTS_SYSTEM = 'render-lights';
export const RENDER_SHADOW_VIEWS_SYSTEM = 'render-shadow-views';
export const RENDER_CASCADE_FIT_SYSTEM = 'render-cascade-fit';
export const RENDER_CASCADE_HISTORY_SYSTEM = 'render-cascade-history';

/**
 * A submitted attempt promotes its staged shadow raster ledger, depth layers,
 * cascade cadence and directional cache. The cache takes over the staged mesh
 * lease only when it replaces the accepted one.
 */
function commitShadow({ frameState }: ViewSettlementOwner): void {
  const staged = frameState.shadowCandidate;
  if (staged === undefined) return;
  frameState.shadowRaster.commit();
  frameState.shadowDepthLayers?._commit();
  frameState.directionalCascadeCadence = staged.cadence;
  const cache = staged.cache;
  if (cache === undefined) return;
  const previous = frameState.directionalShadowCache;
  const next =
    cache.miss !== undefined
      ? frameState.directionalShadowCacheRecorded
        ? cache.next
        : null
      : (cache.next ?? previous);
  if (next === previous) return;
  const target =
    next !== null && frameState.compiledFrameGraph?.directionalShadowViewCount === 'current'
      ? frameState.shadowDepthLayers?.allocation('directional-shadow-depth')
      : undefined;
  frameState.directionalShadowCache =
    next !== null && target !== undefined && next.depthTarget !== target
      ? { ...next, depthTarget: target }
      : next;
  if (next !== null) frameState.shadowCandidate = { ...staged, lease: undefined };
  previous?.meshReads.release();
}

/** Whatever candidate remains is released: the lease, and depth rasters whose submit failed. */
function discardShadow({ frameState }: ViewSettlementOwner): void {
  frameState.shadowCandidate?.lease?.reads.release();
  frameState.shadowCandidate = undefined;
  frameState.shadowDepthLayers?._abort();
}

/** Fallback normal bias of a cascade fit without an authored one. */

/**
 * Register the light systems of a Render World:
 * - `render-lights` (RenderExtract, after `render-scene`) adopts the frame's
 *   {@link RenderLightInput} roster into one `RenderLight` entity per light;
 * - `render-shadow-views` (RenderPrepare) refits the point face and spot
 *   `ShadowView` entities of the lights whose rows changed;
 * - `render-cascade-fit` (RenderPrepare, after `render-shadow-views`) fits
 *   each enabled view entity's directional cascades from its resolved
 *   {@link ViewCamera} and submitted {@link ViewCascadeHistory} into its
 *   {@link ViewCascadeFit}, the lights its recording reads. The shared
 *   capture view fits against fresh cascades (it retains no history). Probe
 *   faces fit in `render-capture-fit` (reflection-systems); a capture's cube,
 *   auxiliary and scene-input faces still fit at record time, because the
 *   capture scheduler and Feature batch produce them after RenderPrepare;
 * - `render-cascade-history` (RenderCommit) advances a view's history to the
 *   cascades its accepted scene submission of this frame rasterized.
 */
export function registerLightSystems(world: World): void {
  const owner = renderLightsOf(world);
  addSimpleSystem(world, RenderExtract, {
    name: RENDER_LIGHTS_SYSTEM,
    after: [RenderSceneOrder],
    fn: (w) => {
      const roster = w.getResource(RenderLightInput).roster;
      if (roster !== undefined) owner.adopt(roster);
    },
  });
  const shadowViews = addSimpleSystem(world, RenderPrepare, {
    name: RENDER_SHADOW_VIEWS_SYSTEM,
    queries: [
      { read: [RenderLight], changed: [RenderLight] },
      { read: [RenderPointShadow], changed: [RenderPointShadow] },
    ],
    fn: (_w, [lights, shadows]) => owner.fitShadowViews(lights, shadows),
  });
  addSimpleSystem(world, RenderPrepare, {
    set: RenderCascadeFitOrder,
    name: RENDER_CASCADE_FIT_SYSTEM,
    queries: [{ read: [RenderView, ViewCamera], optional: [ViewCascadeFit, ViewCascadeHistory] }],
    ...(shadowViews ? { after: [shadowViews] } : {}),
    fn: (w, [views]) => {
      const roster = owner.roster;
      const normalBias =
        roster.normalBias ?? (DirectionalLight.fields.normalBias.default as number);
      const retired: ViewRecord[] = [];
      const fits: { record: ViewRecord; fit: CascadeFit }[] = [];
      const unfitted: EntityHandle[] = [];
      views.forEach((row) => {
        const entity = row.entity;
        const fit = readViewField(w, entity, ViewCascadeFit, 'fit');
        const record = fit === undefined ? undefined : w.resolveUniqueRef<ViewRecord>(fit).unwrap();
        const history = readViewField(w, entity, ViewCascadeHistory, 'history');
        if (!requireViewField(w, entity, RenderView, 'enabled')) {
          if (record !== undefined) retired.push(record);
          if (history !== undefined)
            w.resolveUniqueRef<CascadeHistory>(history).unwrap().lightViewProj = undefined;
          return;
        }
        const fresh =
          requireViewField(w, entity, RenderView, 'primary') &&
          requireViewField(w, entity, RenderView, 'capture');
        if (fresh && history !== undefined)
          w.resolveUniqueRef<CascadeHistory>(history).unwrap().lightViewProj = undefined;
        if (record === undefined || history === undefined) {
          unfitted.push(entity);
          return;
        }
        fits.push({
          record,
          fit: {
            camera: requireViewState<ViewCameraState>(w, entity, ViewCamera).camera,
            retained: fresh
              ? undefined
              : w.resolveUniqueRef<CascadeHistory>(history).unwrap().lightViewProj,
            normalBias,
          },
        });
      });
      for (const record of retired) owner.retireFit(record);
      for (const { record, fit } of fits) owner.fitView(record, roster, fit);
      for (const entity of unfitted) {
        const record = createViewRecord(entity);
        w.addComponent(entity, {
          component: ViewCascadeFit,
          data: { fit: w.allocUniqueRef('ViewCascadeFit', record) },
        }).unwrap();
        w.addComponent(entity, {
          component: ViewCascadeHistory,
          data: { history: w.allocUniqueRef('CascadeHistory', { lightViewProj: undefined }) },
        }).unwrap();
        owner.fitView(record, roster, {
          camera: requireViewState<ViewCameraState>(w, entity, ViewCamera).camera,
          normalBias,
        });
      }
    },
  });
  addViewEachSystem(world, RenderCommit, {
    name: RENDER_CASCADE_HISTORY_SYSTEM,
    read: [RenderView, ViewSubmission, ViewCascadeFit, ViewCascadeHistory],
    optional: [ViewRecorder],
    each: (w, entity) => {
      if (
        requireViewField(w, entity, RenderView, 'primary') &&
        requireViewField(w, entity, RenderView, 'capture')
      )
        return;
      if (
        !requireViewField(w, entity, ViewSubmission, 'accepted') ||
        requireViewField(w, entity, ViewSubmission, 'attempt') !== renderSubmission(w).frame ||
        !requireViewField(w, entity, ViewSubmission, 'scene')
      )
        return;
      const recorder = readViewField(w, entity, ViewRecorder, 'state');
      if (
        !requireViewField(w, entity, RenderView, 'primary') &&
        recorder !== undefined &&
        !w.resolveUniqueRef<ViewHistory>(recorder).unwrap().rendered
      )
        return;
      const record = w
        .resolveUniqueRef<ViewRecord>(requireViewField(w, entity, ViewCascadeFit, 'fit'))
        .unwrap();
      w
        .resolveUniqueRef<CascadeHistory>(
          requireViewField(w, entity, ViewCascadeHistory, 'history'),
        )
        .unwrap().lightViewProj = record.cascades?.lightViewProj;
    },
  });
}

export function registerShadowSettlement(world: World): void {
  registerViewCommit(
    world,
    RenderShadowCommitOrder,
    commitShadow,
    RenderRecordCommitOrder,
    'scene',
  );
  addViewEachSystem(world, RenderCleanup, {
    name: RENDER_SHADOW_DISCARD_SYSTEM,
    read: [ViewRecorder],
    each: (w, entity) => discardShadow(requireViewOwner(w, entity)),
  });
}
