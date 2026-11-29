import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { defineComponent, defineSystem } from '@forgeax/engine-ecs';
import { buildCaptureFaces, type CaptureFace } from '../capture/faces';
import { PlanarTargetLease } from '../capture/planar-target';
import type { RendererCaptureOwner } from '../capture/renderer-captures';
import type { CubeCaptureWork } from '../capture/scheduler';
import { RenderTargetDescriptorInvalidError } from '../errors/render';
import { preparePlanarCapture } from '../record/frame';
import type { CubeCaptureGraphWork } from '../record/target-capture-graph';
import type { CameraSnapshot, RendererError, RenderTargetWrite } from '../render-contract';
import { projectAuxiliaryCamerasForView } from '../render-system-extract';
import {
  RenderCaptureScheduleOrder,
  RenderFeatureBatchOrder,
  RenderFeatureViewsOrder,
} from '../system-order';
import {
  renderTargetLayerCount,
  renderTargetMipCount,
  resolveRenderTargetMipExtent,
} from '../targets/contracts';
import type { RenderTargetPhysical } from '../targets/physical';
import { planarFaceFeatureWork } from './capture-face-feature-systems';
import { featureFrameOutcome, viewFeatureInputOf } from './feature-systems';
import { ViewRecorder } from './render-views';
import { RenderCommit, RenderPrepare, renderSubmission } from './render-world';
import { readViewField, readViewState, requireViewField } from './view-field';
import {
  stagedViewInputs,
  ViewFrame,
  type ViewFrameState,
  type ViewRecordMode,
} from './view-frame-systems';
import { recordContext } from './view-record-context';
import { ownerOf, type ViewSettlementOwner } from './view-settlement';

export const CUBE_CAPTURE_COMMIT_SYSTEM = 'cube-capture-commit';
export const RENDER_CAPTURE_SCHEDULE_SYSTEM = 'render-capture-schedule';
export const RENDER_VIEW_CAPTURE_COMMIT_SYSTEM = 'render-view-capture-commit';

/** The Renderer-shared capture work one view records: progressive cube faces and Feature scene inputs. */
export interface ViewCaptureRoute {
  readonly cube: readonly CubeCaptureWork[];
  readonly sceneInputs: readonly CubeCaptureGraphWork[];
}

/** One view's capture work this frame, prepared by `render-capture-schedule`. */
export interface ViewCaptureFrame extends ViewCaptureRoute {
  /** The view's auxiliary target cameras, re-projected against its display camera. */
  readonly auxiliaryCameras: readonly CameraSnapshot[];
  /** Every non-probe face this view records, with the key its cascades fit under. */
  readonly faces: readonly CaptureFace[];
}

/** A view's `render-capture-schedule` outcome; `failed` is a cause its recording rethrows. */
export type ViewCaptureOutcome =
  | { readonly kind: 'prepared'; readonly value: ViewCaptureFrame }
  | { readonly kind: 'failed'; readonly cause: unknown };

/** The Renderer-shared capture schedule one view produced, or the cause its recording rethrows. */
export type ViewCaptureScheduleOutcome =
  | { readonly kind: 'prepared'; readonly value: ViewCaptureRoute }
  | { readonly kind: 'failed'; readonly cause: unknown };

/** Whether this attempt reaches recording, including capture work beside a held display view. */
export function recordsViewWork(
  mode: ViewRecordMode,
  captures: Pick<ViewCaptureFrame, 'cube' | 'sceneInputs' | 'auxiliaryCameras'>,
): boolean {
  return (
    mode === true ||
    captures.cube.length > 0 ||
    captures.sceneInputs.length > 0 ||
    captures.auxiliaryCameras.length > 0
  );
}

interface ViewCaptureWorkState {
  frame: number;
  outcome: ViewCaptureOutcome;
}

/** A recording view's capture work; written only by `render-capture-schedule`. */
export const ViewCaptureWork = defineComponent('ViewCaptureWork', {
  state: 'unique<ViewCaptureWork>',
});

function guarded<T extends { readonly kind: 'prepared' }>(
  run: () => T,
): T | { readonly kind: 'failed'; readonly cause: unknown } {
  try {
    return run();
  } catch (cause) {
    return { kind: 'failed', cause };
  }
}

const EMPTY_ROUTE: ViewCaptureRoute = Object.freeze({ cube: [], sceneInputs: [] });

/** The view's capture work prepared this renderer frame; undefined when the system did not run for it. */
export function viewCaptureWorkOf(
  world: World,
  entity: EntityHandle | undefined,
): ViewCaptureOutcome | undefined {
  const state = readViewState<ViewCaptureWorkState>(world, entity, ViewCaptureWork);
  if (state === undefined) return undefined;
  return state.frame === renderSubmission(world).frame ? state.outcome : undefined;
}

/** A viewport or scissor is a positive integer rectangle inside the written level. */
function rectangleWithin(
  rectangle: readonly number[],
  extent: { readonly width: number; readonly height: number },
): boolean {
  const [x = 0, y = 0, width = 0, height = 0] = rectangle;
  return (
    rectangle.length === 4 &&
    rectangle.every((value) => Number.isSafeInteger(value) && value >= 0) &&
    width > 0 &&
    height > 0 &&
    x + width <= extent.width &&
    y + height <= extent.height
  );
}

/** Admit an explicit target write against the live target it names. */
function admitTargetWrite(
  write: RenderTargetWrite,
  physical: RenderTargetPhysical,
): { readonly layer: number; readonly mipLevel: number } {
  const layer = write.layer ?? 0,
    mipLevel = write.mipLevel ?? 0;
  if (
    !Number.isSafeInteger(layer) ||
    layer < 0 ||
    layer >= renderTargetLayerCount(physical.descriptor) ||
    !Number.isSafeInteger(mipLevel) ||
    mipLevel < 0 ||
    mipLevel >= renderTargetMipCount(physical.descriptor)
  )
    throw new RenderTargetDescriptorInvalidError({
      field: 'targetWrite',
      value: write,
      expected: 'an admitted target layer and mip',
    });
  const extent = resolveRenderTargetMipExtent(physical.descriptor, mipLevel);
  for (const [field, rectangle] of [
    ['targetWrite.viewport', write.viewport],
    ['targetWrite.scissor', write.scissor],
  ] as const)
    if (rectangle !== undefined && !rectangleWithin(rectangle, extent))
      throw new RenderTargetDescriptorInvalidError({
        field,
        value: write,
        expected: 'a positive integer rectangle within the written level',
      });
  if (write.generateMipmaps === true && (physical.descriptor.shape !== '2d' || mipLevel !== 0))
    throw new RenderTargetDescriptorInvalidError({
      field: 'targetWrite.generateMipmaps',
      value: write,
      expected: 'a level-0 write of a 2D target',
    });
  if (
    physical.descriptor.shape === 'cube' &&
    physical.descriptor.depth !== undefined &&
    !write.clearDepth &&
    !write.clearOnly
  )
    throw new RenderTargetDescriptorInvalidError({
      field: 'targetWrite.clearDepth',
      value: false,
      expected: 'a depth clear for cube scene writes; native private depth is shared across faces',
    });
  return { layer, mipLevel };
}

/** Schedule the Renderer's shared capture work from the first shared view's frame. */
function scheduleRendererCaptures(
  world: World,
  staged: ViewFrameState,
  { internals }: ViewSettlementOwner,
): ViewCaptureRoute {
  const input = stagedViewInputs(world, staged);
  const write = staged.opts.targetWrite;
  if (write !== undefined) {
    const physical = internals.getRenderTargetPhysical?.(write.target);
    const camera = input.cameras[0];
    if (physical === undefined || camera === undefined)
      throw new RenderTargetDescriptorInvalidError({
        field: 'targetWrite',
        value: write,
        expected: 'a live renderer target and camera',
      });
    const { layer, mipLevel } = admitTargetWrite(write, physical);
    return {
      cube: [],
      sceneInputs: [{ target: write.target, layer, mipLevel, physical, faceCamera: camera, write }],
    };
  }
  const snapshots =
    staged.result?.ok === true ? stagedViewInputs(world, staged).frame.cubeCameras : [];
  return {
    cube: internals.rendererCaptureOwner?.prepare(snapshots) ?? [],
    sceneInputs: recordContext(internals).featureSceneInputs?.work ?? [],
  };
}

/** One view's auxiliary cameras and planar mirror around its shared capture route. */
function prepareViewCaptures(
  world: World,
  staged: ViewFrameState,
  { internals, captures, frameState }: ViewSettlementOwner,
  route: ViewCaptureRoute,
  dropAuxiliary: boolean,
): ViewCaptureFrame {
  if (staged.result?.ok !== true) return { ...route, auxiliaryCameras: [], faces: [] };
  const view = stagedViewInputs(world, staged);
  // Publication carries planar authoring facts from the source realm.
  // Re-project them against this view's selected display camera.
  // A targetless mirror writes the Renderer-owned lease sized from this view.
  captures.planarTarget ??= new PlanarTargetLease();
  const auxiliaryCameras =
    dropAuxiliary || staged.opts.targetWrite !== undefined
      ? []
      : projectAuxiliaryCamerasForView(
          view.cameras[0],
          captures.planarTarget.resolve(
            internals.ownedRenderTargets,
            view.cameras[0],
            view.frame.auxiliaryCameras,
            recordContext(internals).canvas,
          ),
        );
  // Only a recording that draws the display picture selects the planar mirror:
  // the display graph records it on its own shadows. Any other recording
  // keeps the last selection.
  const planar =
    view.mode === true
      ? preparePlanarCapture(internals, captures, auxiliaryCameras, frameState.frameNumber)
      : undefined;
  const displayCamera = view.cameras[0];
  const faces =
    displayCamera === undefined
      ? []
      : buildCaptureFaces({
          ...route,
          auxiliaryCameras,
          planar,
          displayCamera,
          physicalOf: (target) => internals.getRenderTargetPhysical?.(target),
        });
  attachPlanarFaceFeatures(world, faces, displayCamera);
  return { ...route, auxiliaryCameras, faces };
}

/** The planar face records the Feature plans its Feature view sealed. */
function attachPlanarFaceFeatures(
  world: World,
  faces: readonly CaptureFace[],
  displayCamera: CameraSnapshot | undefined,
): void {
  const face = faces.find((candidate) => candidate.key.kind === 'planar');
  if (face === undefined) return;
  face.work.feature = planarFaceFeatureWork(world, displayCamera);
}

interface StagedCaptureView {
  readonly entity: EntityHandle;
  readonly staged: ViewFrameState;
  readonly owner: ViewSettlementOwner;
  readonly mode: ViewFrameState['mode'];
  /** The view joins the sealed Feature frame's shared work, as its recording will. */
  readonly shared: boolean;
  readonly stored: ViewCaptureWorkState | undefined;
}

/**
 * The shared capture recorder: the exclusive capture view, else the first
 * display view, else the first view that joins the shared Feature work.
 */
function sharedCaptureRecorder(views: readonly StagedCaptureView[]): StagedCaptureView | undefined {
  const shared = views.filter((view) => view.shared);
  return (
    shared.find((view) => view.mode === 'capture') ??
    shared.find((view) => view.mode === true) ??
    shared[0]
  );
}

/**
 * Register the per-Render-World view capture systems.
 *
 * `render-capture-schedule` (RenderPrepare, after the Feature batch seals)
 * schedules the Renderer's progressive cube faces and Feature scene inputs
 * once, routes them to the shared capture recorder, and prepares every
 * staged view's auxiliary cameras and planar mirror into {@link ViewCaptureWork}.
 * Recording reads that component and never re-runs the scheduler.
 *
 * `render-view-capture-commit` (RenderCommit) settles each prepared planar
 * capture with {@link renderSubmission}: only an accepted frame that recorded
 * it promotes it; any other frame rolls its selection back.
 */
export function registerViewCaptureSystems(world: World): void {
  const systemToken1 = defineSystem({
    sets: [RenderCaptureScheduleOrder],
    commands: 'none',
    name: RENDER_CAPTURE_SCHEDULE_SYSTEM,
    after: [RenderFeatureViewsOrder, RenderFeatureBatchOrder],
    queries: [{ read: [ViewRecorder, ViewFrame], optional: [ViewCaptureWork] }],
    fn: (world, [rows]) => {
      const frame = renderSubmission(world).frame;
      const sealed = featureFrameOutcome(world)?.kind === 'sealed';
      const views: StagedCaptureView[] = [];

      rows.forEach((row) => {
        const entity = row.entity;

        const staged = world
          .resolveUniqueRef<ViewFrameState>(requireViewField(world, entity, ViewFrame, 'state'))
          .unwrap();
        if (staged.frame !== frame || staged.result?.ok !== true) return;
        const input = viewFeatureInputOf(world, entity);
        const stored = readViewField(world, entity, ViewCaptureWork, 'state');
        views.push({
          entity: entity,
          staged,
          owner: ownerOf(world, requireViewField(world, entity, ViewRecorder, 'state')),
          mode: staged.mode,
          shared: sealed && input?.kind === 'prepared' && input.value.input !== undefined,
          stored:
            stored === undefined
              ? undefined
              : world.resolveUniqueRef<ViewCaptureWorkState>(stored).unwrap(),
        });
      });
      const explicit = views.find((view) => view.staged.opts.targetWrite !== undefined);
      const recorder = explicit ?? sharedCaptureRecorder(views);
      // The first shared view's frame carries the cube snapshots, as its request did.
      const sharedView = explicit ?? views.find((view) => view.shared);
      const scheduled: ViewCaptureScheduleOutcome | undefined =
        sharedView === undefined
          ? undefined
          : guarded(() => ({
              kind: 'prepared' as const,
              value: scheduleRendererCaptures(world, sharedView.staged, sharedView.owner),
            }));
      const first: { entity: EntityHandle; state: ViewCaptureWorkState }[] = [];
      for (const view of views) {
        const outcome: ViewCaptureOutcome =
          view === recorder && scheduled?.kind === 'failed'
            ? scheduled
            : guarded(() => ({
                kind: 'prepared' as const,
                value: prepareViewCaptures(
                  world,
                  view.staged,
                  view.owner,
                  view === recorder && scheduled?.kind === 'prepared'
                    ? scheduled.value
                    : EMPTY_ROUTE,
                  view.shared && view.mode !== true,
                ),
              }));
        if (view.stored === undefined) {
          first.push({ entity: view.entity, state: { frame, outcome } });
          continue;
        }
        view.stored.frame = frame;
        view.stored.outcome = outcome;
      }
      // A view's first capture work attaches its component after the iteration.
      for (const { entity, state } of first)
        world
          .addComponent(entity, {
            component: ViewCaptureWork,
            data: { state: world.allocUniqueRef('ViewCaptureWork', state) },
          })
          .unwrap();
    },
  });
  world.addSystem(RenderPrepare, systemToken1).unwrap();
  const systemToken2 = defineSystem({
    commands: 'none',
    name: RENDER_VIEW_CAPTURE_COMMIT_SYSTEM,
    queries: [{ read: [ViewRecorder, ViewCaptureWork] }],
    fn: (world, [rows]) => {
      const submission = renderSubmission(world);

      rows.forEach((row) => {
        const entity = row.entity;

        const state = world
          .resolveUniqueRef<ViewCaptureWorkState>(
            requireViewField(world, entity, ViewCaptureWork, 'state'),
          )
          .unwrap();
        if (state.frame !== submission.frame) return;
        ownerOf(
          world,
          requireViewField(world, entity, ViewRecorder, 'state'),
        ).captures.planar?.settle(submission.accepted);
      });
    },
  });
  world.addSystem(RenderCommit, systemToken2).unwrap();
}

/**
 * Register the RenderCommit system that settles the Renderer's progressive cube
 * capture with the frame's {@link renderSubmission}: an accepted submission
 * advances the recorded faces at its GPU completion; a rejected or abandoned
 * one aborts the candidate without advancing the target's history.
 */
export function registerCaptureSystems(
  world: World,
  owner: RendererCaptureOwner,
  report: (error: RendererError) => void,
): void {
  const systemToken3 = defineSystem({
    commands: 'none',
    name: CUBE_CAPTURE_COMMIT_SYSTEM,
    queries: [],
    fn: (world) => {
      const submission = renderSubmission(world);
      const completed = owner.complete(submission.accepted, submission.completion);
      if (!completed.ok) report(completed.error);
    },
  });
  world.addSystem(RenderCommit, systemToken3).unwrap();
}
