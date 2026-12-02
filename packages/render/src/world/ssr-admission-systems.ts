import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { RhiCaps } from '@forgeax/engine-rhi';
import { extendedLightingSampledTextureCapacityAvailable } from '../prepare/extended-lighting/resources';
import type { RenderResourceScope } from '../publication/resource-scope';
import { type SsrSceneInputs, ssrSceneInputs } from '../record/main-pass';
import type { RenderSystemInternals } from '../record/render-context';
import type { CameraSnapshot } from '../render-contract';
import { sameValue } from '../same-value';
import {
  admitSsrSpatial,
  notRequestedSsrAdmission,
  type SsrDependenciesInspection,
  type SsrSpatialAdmission,
} from '../ssr/admission';
import { RenderPhaseSortOrder, RenderSsrAdmissionOrder } from '../system-order';
import { type PassPlanInput, type ViewPassPlanQueue, ViewPassPlans } from './pass-plan-systems';
import { type ViewPhaseQueue, ViewPhases } from './queue-systems';
import { ViewRecorder } from './render-views';
import { RenderQueue, renderSubmission, renderWorldFor } from './render-world';
import { ViewStandardLighting, viewStandardLightingOf } from './standard-lighting-systems';
import {
  addSimpleSystem,
  attachViewStates,
  defineViewStateComponent,
  type PendingViewStates,
  readViewField,
  readViewState,
  requireViewState,
} from './view-field';
import { currentViewState } from './view-frame-systems';
import { ownerOf } from './view-settlement';

/** RenderQueue: the view's deferred or forward SSR admission and reflection-fallback demand. */
export const RENDER_SSR_ADMISSION_SYSTEM = 'render-ssr-admission';

/** What a view's SSR admission reads; staged with its pass-plan input before the queue barrier. */
export interface SsrAdmissionInput {
  readonly forwardPrepass?: boolean | undefined;
  readonly directOutput?: boolean | undefined;
  /** The view camera, or the internal fallback snapshot of a Camera-less view. */
  readonly camera: CameraSnapshot;
  readonly dependencies: SsrDependenciesInspection;
  /** Whether this view's reflection probes demand the fallback lane. */
  readonly probeFallbackDemand: boolean;
  readonly capabilities: Pick<RhiCaps, 'compute' | 'storageTexture' | 'rgba16floatRenderable'> &
    Partial<Pick<RhiCaps, 'maxColorAttachments' | 'backendKind'>>;
  readonly extendedLightingAvailable?: boolean;
  readonly sampledTextureLimit?: number;
}

/**
 * One view's `render-ssr-admission` outcome. `resolved`: the spatial admission
 * and whether the reflection fallback lane is demanded. `unavailable`: the view
 * prepared no Standard lighting, so its render path is unknown. `failed`: the
 * scene inputs could not be read; the recording rethrows `cause`.
 */
export type ViewSsrAdmissionOutcome =
  | {
      readonly kind: 'resolved';
      readonly admission: SsrSpatialAdmission;
      readonly reflectionFallbackCandidate: boolean;
      readonly reflectionFallbackDemand: boolean;
      /** The admitted Forward trace runs inside its receivers, so no pass carries the fallback attachment. */
      readonly forwardInline: boolean;
    }
  | { readonly kind: 'unavailable'; readonly code: 'standard-lighting-unavailable' }
  | { readonly kind: 'failed'; readonly code: 'scene-input-rejected'; readonly cause: unknown };

interface ViewSsrAdmissionState {
  frame: number;
  outcome: ViewSsrAdmissionOutcome;
  demand?: SsrSceneInputDemand;
}

interface SsrSceneInputDemand {
  readonly camera: CameraSnapshot;
  readonly renderPath: 'forward' | 'deferred';
  readonly sceneInputs: SsrSceneInputs;
  readonly requested: boolean;
  readonly source: {
    readonly resource: RenderResourceScope;
    readonly revision: RenderResourceScope['revision'];
  };
}

/** Borrow the normal Queue producer's scalar corpus proof, never its pass plan. */
export function readSsrSceneInputDemand(
  world: World,
  entity: EntityHandle,
  camera: CameraSnapshot,
  renderPath: 'forward' | 'deferred',
  resources: RenderResourceScope,
  requested: boolean,
): SsrSceneInputs | undefined {
  const ref = readViewField(world, entity, ViewSsrAdmission, 'state');
  if (ref === undefined) return undefined;
  const demand = world.resolveUniqueRef<ViewSsrAdmissionState>(ref).unwrap().demand;
  if (
    demand === undefined ||
    demand.renderPath !== renderPath ||
    demand.requested !== requested ||
    !sameValue(demand.camera, camera) ||
    demand.source.resource !== resources ||
    demand.source.resource.revision !== demand.source.revision
  )
    return undefined;
  return demand.sceneInputs;
}

function ssrEarlyDepthAvailable(
  input: SsrAdmissionInput,
  renderPath: 'forward' | 'deferred',
): boolean {
  return (
    renderPath !== 'forward' || (input.forwardPrepass !== false && input.directOutput !== true)
  );
}

function reflectionFallbackRequested(
  input: SsrAdmissionInput,
  renderPath: 'forward' | 'deferred',
): boolean {
  return (
    input.probeFallbackDemand ||
    (ssrEarlyDepthAvailable(input, renderPath) &&
      input.dependencies.requested === true &&
      input.dependencies.reflectionFallback !== undefined)
  );
}

export function ssrSceneInputsRequested(
  input: SsrAdmissionInput,
  renderPath: 'forward' | 'deferred',
): boolean {
  return (
    reflectionFallbackRequested(input, renderPath) ||
    (ssrEarlyDepthAvailable(input, renderPath) && input.camera.screenSpaceReflection !== undefined)
  );
}

/** Whether a Forward view traces inside its receivers instead of in a separate pass. */
export function forwardInlineSsrCapable(
  input: Pick<
    SsrAdmissionInput,
    'capabilities' | 'dependencies' | 'extendedLightingAvailable' | 'sampledTextureLimit'
  >,
  renderPath: 'forward' | 'deferred',
): boolean {
  if (renderPath !== 'forward') return false;
  const { capabilities, dependencies } = input;
  const rasterPyramid =
    dependencies.format?.verdict === 'admitted' &&
    dependencies.format.profile === 'r32float-mip-sampled-render';
  return (
    (capabilities.compute &&
      capabilities.storageTexture &&
      input.extendedLightingAvailable !== false &&
      extendedLightingSampledTextureCapacityAvailable(input.sampledTextureLimit)) ||
    (capabilities.backendKind === 'wgpu-webgl2' &&
      capabilities.rgba16floatRenderable &&
      rasterPyramid &&
      (input.sampledTextureLimit ?? 0) >= 16)
  );
}

/** Normal recording and detached candidate demand share the same spatial admission. */
export function admitSsrPipelineDemand(
  input: SsrAdmissionInput,
  renderPath: 'forward' | 'deferred',
  sceneInputs: SsrSceneInputs,
): Extract<ViewSsrAdmissionOutcome, { kind: 'resolved' }> {
  const { camera, capabilities, dependencies } = input;
  const rasterPyramid =
    dependencies.format?.verdict === 'admitted' &&
    dependencies.format.profile === 'r32float-mip-sampled-render';
  const reflectionFallbackCandidate = reflectionFallbackRequested(input, renderPath);
  const inline = forwardInlineSsrCapable(input, renderPath);
  const admission = admitSsrSpatial({
    camera,
    environment: {
      lane: renderPath,
      forwardPrepass: input.forwardPrepass,
      directOutput: input.directOutput,
      inline,
      m0: dependencies.admission,
      sceneInputs: sceneInputs.available,
      ...(sceneInputs.withheld === undefined ? {} : { sceneInputWithheld: sceneInputs.withheld }),
      temporal: sceneInputs.available,
      reflectionFallback: dependencies.reflectionFallback !== undefined,
      capabilities: {
        compute: capabilities.compute,
        storageTexture: capabilities.storageTexture,
        rgba16floatRenderable: capabilities.rgba16floatRenderable,
        r32floatSampledStorage:
          dependencies.format?.verdict === 'admitted' &&
          dependencies.format.profile === 'r32float-mip-sampled-storage',
        r32floatSampledRender: rasterPyramid,
        maxColorAttachments: capabilities.maxColorAttachments ?? 0,
        maxSampledTexturesPerShaderStage: input.sampledTextureLimit ?? 0,
      },
      recovery: true,
    },
  });
  // An admitted inline trace reads the scene colour and the opaque depth pyramid in each
  // receiver, and the Forward lane then declares no fallback attachment.
  const forwardInline = inline && admission.status === 'admitted';
  return {
    kind: 'resolved',
    admission,
    reflectionFallbackCandidate,
    reflectionFallbackDemand:
      !forwardInline &&
      (reflectionFallbackCandidate || admission.status === 'admitted') &&
      sceneInputs.fallbackWriters,
    forwardInline,
  };
}

export const ViewSsrAdmission = defineViewStateComponent('ViewSsrAdmission');

/** The view's admission written this renderer frame; undefined when the system did not run for it. */
export function viewSsrAdmissionOf(
  world: World,
  entity: EntityHandle | undefined,
): ViewSsrAdmissionOutcome | undefined {
  return currentViewState<ViewSsrAdmissionState>(world, entity, ViewSsrAdmission)?.outcome;
}

/**
 * The resolved admission this recording draws with; a rejected input rethrows
 * inside its record recovery. A direct recorder outside a Render World view
 * has no SSR dependencies, so its camera is never admitted for SSR.
 */
export function consumeViewSsrAdmission(
  internals: RenderSystemInternals,
  camera: Pick<CameraSnapshot, 'near' | 'far'>,
): Extract<ViewSsrAdmissionOutcome, { kind: 'resolved' }> {
  if (internals.viewEntity === undefined)
    return {
      kind: 'resolved',
      admission: notRequestedSsrAdmission('forward', camera.far - camera.near),
      reflectionFallbackCandidate: false,
      reflectionFallbackDemand: false,
      forwardInline: false,
    };
  const outcome = viewSsrAdmissionOf(renderWorldFor(internals), internals.viewEntity);
  if (outcome === undefined)
    throw new Error(`${RENDER_SSR_ADMISSION_SYSTEM} did not admit the recorded view`);
  if (outcome.kind === 'failed') throw outcome.cause;
  if (outcome.kind === 'unavailable')
    throw new Error(`${RENDER_SSR_ADMISSION_SYSTEM}: ${outcome.code}`);
  return outcome;
}

/** Whether this view's frame demands the reflection fallback lane; false until admitted. */
export function reflectionFallbackDemandOf(internals: RenderSystemInternals): boolean {
  const outcome = viewSsrAdmissionOf(renderWorldFor(internals), internals.viewEntity);
  return outcome?.kind === 'resolved' && outcome.reflectionFallbackDemand;
}

const SSR_SCENE_INPUTS_NOT_REQUESTED: SsrSceneInputs = { available: false, fallbackWriters: false };

/**
 * The SSR scene inputs of one requesting view. Single-layer Water traces for itself on a
 * Forward view that has the extended bindings, so it completes the inputs on its own.
 */
function viewSsrSceneInputs(
  input: PassPlanInput,
  dispatch: PassPlanInput['dispatch'],
  reportedPath: Parameters<typeof ssrSceneInputs>[1],
): SsrSceneInputs {
  const renderPath: 'forward' | 'deferred' = reportedPath === 'deferred' ? 'deferred' : 'forward';
  const hasWater = input.materials.hasWater || input.preparation?.hasWater === true;
  const pairedMsaaSurface =
    reportedPath === 'forward' && input.ssr.camera.antialias === 'msaa' && hasWater;
  const scene = ssrSceneInputs(
    { renderables: input.renderables, dispatch, materialFrame: input.materials },
    reportedPath,
    { pairedMsaaSurface, forwardInline: forwardInlineSsrCapable(input.ssr, renderPath) },
  );
  const forwardWater =
    renderPath === 'forward' &&
    hasWater &&
    extendedLightingSampledTextureCapacityAvailable(input.ssr.sampledTextureLimit);
  return forwardWater && !(scene.available && scene.fallbackWriters)
    ? { available: true, fallbackWriters: true }
    : scene;
}

/** Admit one view's SSR against its prepared render path; never throws. */
function admitViewSsr(
  world: World,
  entity: EntityHandle,
  input: PassPlanInput,
  dispatch: PassPlanInput['dispatch'],
): { outcome: ViewSsrAdmissionOutcome; demand?: SsrSceneInputDemand } {
  const lighting = viewStandardLightingOf(world, entity);
  if (lighting?.kind !== 'prepared' || !lighting.lighting.ok)
    return { outcome: { kind: 'unavailable', code: 'standard-lighting-unavailable' } };
  const { camera } = input.ssr;
  const reportedPath = lighting.lighting.value.standard.prepared.renderPath;
  const renderPath: 'forward' | 'deferred' = reportedPath === 'deferred' ? 'deferred' : 'forward';
  const requested = ssrSceneInputsRequested(input.ssr, renderPath);
  try {
    const sceneInputs = requested
      ? viewSsrSceneInputs(input, dispatch, reportedPath)
      : SSR_SCENE_INPUTS_NOT_REQUESTED;
    const recorder = readViewField(world, entity, ViewRecorder, 'state');
    const retained =
      recorder === undefined
        ? undefined
        : ownerOf(world, recorder).scene?.compositionRetainedScene?.();
    const demand: SsrSceneInputDemand | undefined =
      retained?.isSourceCurrent() === true
        ? {
            camera,
            renderPath,
            sceneInputs,
            requested,
            source: { resource: retained.source, revision: retained.source.revision },
          }
        : undefined;
    return {
      outcome: admitSsrPipelineDemand(input.ssr, renderPath, sceneInputs),
      ...(demand === undefined ? {} : { demand }),
    };
  } catch (cause) {
    return { outcome: { kind: 'failed', code: 'scene-input-rejected', cause } };
  }
}

export function registerSsrAdmissionSystem(world: World): void {
  addSimpleSystem(world, RenderQueue, {
    set: RenderSsrAdmissionOrder,
    guardIfPresent: true,
    name: RENDER_SSR_ADMISSION_SYSTEM,
    after: [RenderPhaseSortOrder],
    queries: [
      { read: [ViewPassPlans], optional: [ViewPhases, ViewStandardLighting, ViewSsrAdmission] },
    ],
    fn: (w, [views]) => {
      const frame = renderSubmission(w).frame;
      let first: PendingViewStates<ViewSsrAdmissionState> | undefined;
      views.forEach((row) => {
        const entity = row.entity;
        const input = requireViewState<ViewPassPlanQueue>(w, entity, ViewPassPlans).staged;
        if (input === undefined) return;
        const previous = readViewState<ViewSsrAdmissionState>(w, entity, ViewSsrAdmission);
        if (previous?.frame === frame) return;
        const ordered = input.phaseSorted
          ? readViewState<ViewPhaseQueue>(w, entity, ViewPhases)?.ordered
          : undefined;
        const { outcome, demand } = admitViewSsr(w, entity, input, ordered ?? input.dispatch);
        if (previous === undefined) {
          first ??= [];
          first.push({
            entity,
            state: { frame, outcome, ...(demand === undefined ? {} : { demand }) },
          });
          return;
        }
        previous.frame = frame;
        previous.outcome = outcome;
        if (demand === undefined) delete previous.demand;
        else previous.demand = demand;
      });
      attachViewStates(w, ViewSsrAdmission, first);
    },
  });
}
