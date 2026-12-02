import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { makeZeroCameraFallbackSnapshot } from '../record/frame-snapshot';
import type { RenderSystemInternals } from '../record/render-context';
import {
  planViewTopology,
  type ViewTopology,
  type ViewTopologyFailureCode,
  type ViewTopologyOutcome,
} from '../record/view-topology';
import {
  RenderStandardLightingOrder,
  RenderViewFrameOrder,
  RenderViewTopologyOrder,
} from '../system-order';
import { viewLightsOf } from './render-lights';
import { ViewRecorder } from './render-views';
import { RenderPrepare, renderSubmission, renderWorldFor } from './render-world';
import { viewStandardLightingOf } from './standard-lighting-systems';
import {
  defineViewStateComponent,
  registerViewOutcomeSystem,
  requireViewState,
  SKIP_VIEW_OUTCOME,
  type ViewFrameOutcome,
} from './view-field';
import {
  currentViewState,
  stagedViewInputs,
  ViewFrame,
  type ViewFrameState,
} from './view-frame-systems';
import { recordContext } from './view-record-context';
import { requireViewOwner, type ViewSettlementOwner } from './view-settlement';

export type { ViewTopology, ViewTopologyFailureCode, ViewTopologyOutcome };

export const RENDER_VIEW_TOPOLOGY_SYSTEM = 'render-view-topology';

function prepareViewTopology(
  world: World,
  entity: EntityHandle,
  view: ViewFrameState,
  owner: ViewSettlementOwner,
): ViewTopologyOutcome {
  let staged: ReturnType<typeof stagedViewInputs>;
  try {
    staged = stagedViewInputs(world, view);
  } catch (cause) {
    return { kind: 'failed', code: 'view-not-staged', cause };
  }
  const { frame, mode, cameras, source: resourceWorld } = staged;
  const lights = viewLightsOf(world, entity);
  if (lights === undefined)
    return {
      kind: 'failed',
      code: 'view-not-staged',
      cause: new Error('A view plans topology after render-cascade-fit'),
    };
  const { internals } = owner;
  const displayMedia = mode !== 'capture' && recordContext(internals).captureView === undefined;
  return planViewTopology({
    internals,
    frameState: owner.frameState,
    world: resourceWorld,
    sourceScope: resourceWorld,
    camera: cameras[0] ?? makeZeroCameraFallbackSnapshot(),
    lights,
    sourceRenderables:
      owner.scene.shadowCasterProjection()?.renderables ??
      (cameras.length === 0 ? [] : frame.renderables),
    volumetricFog: displayMedia ? frame.volumetricFog : undefined,
    cloudLayer: displayMedia ? frame.cloudLayer : undefined,
    analyticFog: frame.environment?.fog,
  });
}

export const ViewTopologyInputs = defineViewStateComponent('ViewTopologyInputs');

export function viewTopologyOf(
  world: World,
  entity: EntityHandle | undefined,
): ViewTopologyOutcome | undefined {
  return currentViewState<ViewFrameOutcome<ViewTopologyOutcome>>(world, entity, ViewTopologyInputs)
    ?.outcome;
}

export function consumeViewTopology(
  internals: RenderSystemInternals,
  direct: () => ViewTopologyOutcome,
): ViewTopology {
  const outcome =
    internals.viewEntity === undefined
      ? direct()
      : viewTopologyOf(renderWorldFor(internals), internals.viewEntity);
  if (outcome === undefined)
    throw new Error(`${RENDER_VIEW_TOPOLOGY_SYSTEM} did not plan the recorded view`);
  if (outcome.kind === 'failed') throw outcome.cause;
  return outcome.topology;
}

export function registerViewTopologySystem(world: World): void {
  registerViewOutcomeSystem<ViewTopologyOutcome, 'ViewTopologyInputs'>(world, {
    schedule: RenderPrepare,
    name: RENDER_VIEW_TOPOLOGY_SYSTEM,
    set: RenderViewTopologyOrder,
    after: [RenderViewFrameOrder, RenderStandardLightingOrder],
    read: [ViewRecorder, ViewFrame],
    component: ViewTopologyInputs,
    frameOf: (w) => renderSubmission(w).frame,
    evaluate: (w, entity, frame) => {
      const staged = requireViewState<ViewFrameState>(w, entity, ViewFrame);
      if (staged.frame !== frame || staged.result?.ok !== true) return SKIP_VIEW_OUTCOME;
      if (viewStandardLightingOf(w, entity)?.kind !== 'prepared') return SKIP_VIEW_OUTCOME;
      return prepareViewTopology(w, entity, staged, requireViewOwner(w, entity));
    },
  });
}
