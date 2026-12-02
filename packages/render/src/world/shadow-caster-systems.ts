import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { box3, frustum } from '@forgeax/engine-math';
import type { GpuDrawSelection } from '../gpu-driven/draw-selection';
import { hasShadowViewDemand } from '../record/frame-targets';
import type { RenderSystemInternals } from '../record/render-context';
import { shadowCasterBounds } from '../record/shadow-culling';
import type { ExtractedFrame, RenderableSnapshot } from '../render-system-extract';
import { type FrameList, sparseRowsOf } from '../scene/frame-list';
import type { PersistentShadowCasterProjection } from '../scene/render-scene';
import { RenderCascadeFitOrder, RenderViewFrameOrder } from '../system-order';
import {
  shadowViewCasterChannels,
  ViewCascadeFit,
  type ViewLights,
  viewLightsOf,
} from './render-lights';
import { ViewRecorder } from './render-views';
import { RenderPrepare, renderSubmission } from './render-world';
import {
  addSimpleSystem,
  attachViewStates,
  defineViewStateComponent,
  type PendingViewStates,
  readViewState,
  requireViewState,
} from './view-field';
import { ViewFrame, type ViewFrameState } from './view-frame-systems';
import { recordContext } from './view-record-context';
import { requireViewOwner, type ViewSettlementOwner } from './view-settlement';

/** System names other Render World systems order against. */
export const RENDER_SHADOW_CASTERS_SYSTEM = 'render-shadow-casters';

/** What a view's shadow casters are projected from: its frame's retained caster rows. */
export interface ShadowCasterSource {
  readonly renderables: FrameList<RenderableSnapshot>;
  readonly worldBoundsOf: PersistentShadowCasterProjection['worldBoundsOf'];
  readonly skinRows?: PersistentShadowCasterProjection['skinRows'];
  /**
   * The view records capture faces (cube, auxiliary, reflection probe or
   * Feature scene input). Cube, auxiliary and scene-input faces still fit
   * their cascades at record time, after RenderPrepare, so their shadow views
   * are unknown here and every caster stays admitted.
   */
  readonly capture: boolean;
}

/** Whether this view's frame records capture faces: cube, auxiliary, probe or Feature scene input. */
export function recordsCaptures(internals: RenderSystemInternals, frame: ExtractedFrame): boolean {
  return (
    frame.cubeCameras.length > 0 ||
    (frame.reflectionProbes?.length ?? 0) > 0 ||
    frame.auxiliaryCameras.length > 0 ||
    (recordContext(internals).featureSceneInputs?.work.length ?? 0) > 0
  );
}

/** The followed frame's caster source; undefined before the view has a caster projection. */
function shadowCasterSource(
  owner: ViewSettlementOwner,
  frame: ExtractedFrame,
): ShadowCasterSource | undefined {
  const projection = owner.scene.shadowCasterProjection();
  return projection === undefined
    ? undefined
    : {
        renderables: projection.renderables,
        worldBoundsOf: projection.worldBoundsOf,
        skinRows: projection.skinRows,
        capture: recordsCaptures(owner.internals, frame),
      };
}

/** This frame's captured caster query and its reusable demand-projection memo. */
interface ViewShadowCastersState {
  frame: number;
  /** Skin casters some shadow view of this frame may raster; reused across frames. */
  readonly skin: RenderableSnapshot[];
  readonly volumes: SkinShadowVolumes;
  source: ShadowCasterSource;
  lights: ViewLights;
  projected: boolean;
  owner: Pick<GpuDrawSelection, 'ownsAll'> | undefined;
  capture: boolean;
}

export const ViewShadowCasters = defineViewStateComponent('ViewShadowCasters');

/**
 * Resolve this frame's CPU Skin casters under the demand consumer's current
 * GPU owner; undefined when the view has no shadow view demand.
 */
export function viewShadowCastersOf(
  world: World,
  entity: EntityHandle | undefined,
  owner?: Pick<GpuDrawSelection, 'ownsAll'>,
  capture = false,
): readonly RenderableSnapshot[] | undefined {
  const state = readViewState<ViewShadowCastersState>(world, entity, ViewShadowCasters);
  if (state === undefined) return undefined;
  if (state.frame !== renderSubmission(world).frame) return undefined;
  if (!state.projected || state.owner !== owner || state.capture !== capture) {
    projectSkinShadowCasters(state.source, state.lights, state.skin, owner, capture, state.volumes);
    state.projected = true;
    state.owner = owner;
    state.capture = capture;
  }
  return state.skin;
}

/** The view owns one channel mask per fitted frustum and one reusable caster bound. */
class SkinShadowVolumes {
  private readonly channels: number[] = [];
  private readonly bounds = box3.create();

  prepare(lights: ViewLights): void {
    const views = lights.shadowViews;
    this.channels.length = views.length;
    for (let i = 0; i < views.length; i++) {
      const view = views[i] as ViewLights['shadowViews'][number];
      this.channels[i] = shadowViewCasterChannels(lights, view.identity) ?? 0xffffffff;
    }
  }

  admits(
    row: RenderableSnapshot,
    lights: ViewLights,
    boundsOf: ShadowCasterSource['worldBoundsOf'],
  ): boolean {
    const channels = row.shadowChannels ?? 0xffffffff;
    let bounds: ReturnType<typeof shadowCasterBounds> | undefined;
    for (let i = 0; i < lights.shadowViews.length; i++) {
      if ((channels & (this.channels[i] as number)) === 0) continue;
      const planes = (lights.shadowViews[i] as ViewLights['shadowViews'][number]).planes;
      if (planes === undefined || planes.length === 0) return true;
      bounds ??= shadowCasterBounds(row, this.bounds, boundsOf);
      if (
        bounds === 'unbounded' ||
        (bounds !== 'empty' && frustum.intersectsBox(planes as frustum.Frustum, bounds))
      )
        return true;
    }
    return false;
  }
}

/**
 * Project the Skin rows any shadow view of `lights` may raster into `out`.
 * Only Skin casters are projected: they are the casters whose palettes
 * `render-skin-demand` composes before recording. A capture view, or a view
 * whose shadow views are not fitted yet, admits every caster.
 */
export function projectSkinShadowCasters(
  source: ShadowCasterSource,
  lights: ViewLights,
  out: RenderableSnapshot[],
  owner?: Pick<GpuDrawSelection, 'ownsAll'>,
  capture = false,
  volumes = new SkinShadowVolumes(),
): void {
  out.length = 0;
  const every = capture || source.capture || lights.shadowViews.length === 0;
  const selected = every ? undefined : owner;
  const candidates = source.skinRows?.(selected) ?? sparseRowsOf(source.renderables, 'skin');
  let projectedChannels = false;
  for (const row of candidates) {
    if (
      row.skinBinding !== undefined &&
      selected?.ownsAll(row) !== true &&
      row.shadowCaster !== false &&
      row.authorVisible !== false
    ) {
      if (!every && !projectedChannels) {
        volumes.prepare(lights);
        projectedChannels = true;
      }
      if (every || volumes.admits(row, lights, source.worldBoundsOf)) out.push(row);
    }
  }
}

export function registerShadowCasterSystem(world: World): void {
  addSimpleSystem(world, RenderPrepare, {
    name: RENDER_SHADOW_CASTERS_SYSTEM,
    after: [RenderViewFrameOrder, RenderCascadeFitOrder],
    queries: [{ read: [ViewRecorder, ViewFrame], optional: [ViewCascadeFit, ViewShadowCasters] }],
    fn: (w, [rows]) => {
      const frame = renderSubmission(w).frame;
      let first: PendingViewStates<ViewShadowCastersState> | undefined;
      rows.forEach((row) => {
        const entity = row.entity;
        const view = requireViewState<ViewFrameState>(w, entity, ViewFrame);
        if (view.frame !== frame || view.mode === false || view.result?.ok !== true) return;
        const lights = viewLightsOf(w, entity);
        if (lights === undefined || !hasShadowViewDemand(lights)) return;
        const source = shadowCasterSource(requireViewOwner(w, entity), view.result.value);
        if (source === undefined) return;
        const existing = readViewState<ViewShadowCastersState>(w, entity, ViewShadowCasters);
        const state = existing ?? {
          frame,
          skin: [],
          volumes: new SkinShadowVolumes(),
          source,
          lights,
          projected: false,
          owner: undefined,
          capture: false,
        };
        state.frame = frame;
        state.source = source;
        state.lights = lights;
        state.projected = false;
        if (existing === undefined) {
          first ??= [];
          first.push({ entity, state });
        }
      });
      attachViewStates(w, ViewShadowCasters, first);
    },
  });
}
