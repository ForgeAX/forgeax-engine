import { requireWaterValue } from '@forgeax/engine-water/internal';
// @forgeax/engine-runtime - RendererState record stage: helpers.
// Extracted from render-system-record.ts (feat-20260704 M3/w17, pure move).

import { type Mat4, mat4 } from '@forgeax/engine-math';
import type { AssetHandle, EquirectAsset, GpuTextureAsset } from '@forgeax/engine-types';

/** Unwrap a Result or plain `{ ok, value | error }` mock object from unit-test RHI stubs. */
export function unwrapRhi<T, E>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** Omit `undefined` entries so optional fields satisfy `exactOptionalPropertyTypes`. */
export function pickDefined<T extends Record<string, unknown>>(
  entries: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) if (value !== undefined) out[key] = value;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

import { cameraLensProjection } from '../camera-projection';
import { EquirectProjectionFailedError } from '../errors/render';
import { isStandardPbrMaterialShader } from '../pbr-pipeline';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { CameraSnapshot } from '../render-contract';
import type {
  ExtractedFrame,
  LightRoster,
  MaterialSnapshot,
  SkyboxSnapshot,
  SkylightSnapshot,
} from '../render-system-extract';
import { describeSsrFallback, type SsrSpatialAdmission } from '../ssr/admission';
import type { RenderFrameState } from './frame-snapshot';
import type { RenderSystemInternals } from './render-context';

/** Convert pass-owned shader definitions into the manifest's canonical variant key. */
export function variantSetFromDefines(
  defines: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (defines === undefined) return undefined;
  // Published pass defines are immutable records: fold each once instead of
  // per draw. A shallow field check still observes an in-place edit.
  const cached = variantSets.get(defines);
  if (cached !== undefined && sameDefines(defines, cached.copy)) return cached.value;
  const entries = Object.entries(defines);
  const value =
    entries.length === 0
      ? undefined
      : entries
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, value]) => `${name}=${value}`)
          .join('+');
  variantSets.set(defines, { copy: { ...defines }, value });
  return value;
}

const variantSets = new WeakMap<
  Readonly<Record<string, string>>,
  { readonly copy: Readonly<Record<string, string>>; readonly value: string | undefined }
>();

function sameDefines(
  defines: Readonly<Record<string, string>>,
  copy: Readonly<Record<string, string>>,
): boolean {
  let count = 0;
  for (const key in defines) {
    count++;
    if (defines[key] !== copy[key]) return false;
  }
  for (const _ in copy) count--;
  return count === 0;
}

/** Prepare both authored image sources; a shared image is projected once. */
export function selectLazyEquirectHandles(
  skylight: Pick<SkylightSnapshot, 'equirectHandle'> | undefined,
  skybox: Pick<SkyboxSnapshot, 'equirectHandle'> | undefined,
): readonly number[] {
  return [...new Set([skylight?.equirectHandle ?? 0, skybox?.equirectHandle ?? 0])].filter(
    (handle) => handle !== 0,
  );
}

/**
 * feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w19:
 * once-warn for >1 Skylight entity (first archetype hit wins). Fires at most
 * once per RendererState lifetime and names the WINNING entity handle so the
 * scene author can tell which Skylight is used and that the rest are ignored
 * (F-8: warn carries conflicting entity info; charter P3 explicit failure with
 * a warn-once signal floor, no per-frame flooding).
 */
export function warnMultiSkylight(
  frameState: Pick<RenderFrameState, 'warnedMultiSkylight'>,
  skylightCount: number,
  winningEntityHandle: number,
): void {
  if (!frameState.warnedMultiSkylight && skylightCount > 1) {
    frameState.warnedMultiSkylight = true;
    console.warn(
      `[forgeax] Skylight: ${skylightCount} Skylight entities found; using entity ` +
        `${winningEntityHandle} (first by archetype order) for IBL ambient. The other ` +
        `${skylightCount - 1} Skylight ${skylightCount - 1 === 1 ? 'entity is' : 'entities are'} ignored. ` +
        `Keep a single Skylight per scene, or reorder so the intended one is first.`,
    );
  }
}

/**
 * feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w19:
 * once-warn for >1 SkyboxBackground entity (mirrors warnMultiSkylight). Names
 * the winning entity handle; fires once per RendererState lifetime.
 */
export function warnMultiSkybox(
  frameState: Pick<RenderFrameState, 'warnedMultiSkybox'>,
  skyboxCount: number,
  winningEntityHandle: number,
): void {
  if (!frameState.warnedMultiSkybox && skyboxCount > 1) {
    frameState.warnedMultiSkybox = true;
    console.warn(
      `[forgeax] SkyboxBackground: ${skyboxCount} SkyboxBackground entities found; using ` +
        `entity ${winningEntityHandle} (first by archetype order). The other ` +
        `${skyboxCount - 1} ${skyboxCount - 1 === 1 ? 'entity is' : 'entities are'} ignored. ` +
        `Keep a single SkyboxBackground per scene.`,
    );
  }
}

/**
 * Warn when a camera requests ScreenSpaceReflection and its view draws none. The message
 * names the admission reason and the renderable that withholds the scene inputs; it
 * repeats only when that reason changes.
 */
export function warnSsrFallbackOnly(
  frameState: Pick<RenderFrameState, 'warnedSsrUnavailable'>,
  internals: Pick<RenderSystemInternals, 'viewEntity'>,
  admission: SsrSpatialAdmission,
): void {
  // Only a recorded view speaks for its camera; detached candidate recordings stay quiet.
  if (internals.viewEntity === undefined) return;
  const message = describeSsrFallback(admission);
  if (message === undefined) {
    if (admission.status === 'admitted') delete frameState.warnedSsrUnavailable;
    return;
  }
  if (frameState.warnedSsrUnavailable === message) return;
  frameState.warnedSsrUnavailable = message;
  console.warn(`[forgeax] ${message}`);
}

/**
 * Once-warn when more than one DirectionalLight sets castShadow. There is one
 * CSM, owned by the first castShadow light; the rest render unshadowed. Names
 * the owner and the ignored entities, once per RendererState lifetime.
 */
export function warnIgnoredDirectionalShadowCasters(
  frameState: Pick<RenderFrameState, 'warnedIgnoredDirectionalShadow'>,
  lights: Pick<LightRoster, 'directional' | 'ignoredDirectionalShadowCasters'>,
): void {
  const ignored = lights.ignoredDirectionalShadowCasters ?? [];
  if (frameState.warnedIgnoredDirectionalShadow || ignored.length === 0) return;
  frameState.warnedIgnoredDirectionalShadow = true;
  console.warn(
    `[forgeax] DirectionalLight: ${ignored.length + 1} DirectionalLights set castShadow; ` +
      `entity ${lights.directional?.entity ?? 0} owns the single CSM shadow and ` +
      `${ignored.length === 1 ? 'entity' : 'entities'} ${ignored.join(', ')} render unshadowed. ` +
      'Set castShadow on one DirectionalLight only.',
  );
}

/**
 * `render-standard-lighting`'s sky step for one view: the multi-Skylight and
 * multi-SkyboxBackground once-warns, then the lazy equirect projection of the
 * handle(s) the sky names (see {@link driveLazyEquirectProjection}).
 */
export function prepareViewSky(
  internals: RenderSystemInternals,
  world: RenderResourceScope,
  frameState: RenderFrameState,
  sky: Pick<ExtractedFrame, 'skylight' | 'skylightCount' | 'skybox' | 'skyboxCount'>,
): void {
  warnMultiSkylight(frameState, sky.skylightCount, sky.skylight?.entityHandle ?? 0);
  warnMultiSkybox(frameState, sky.skyboxCount, sky.skybox?.entityHandle ?? 0);
  for (const handle of selectLazyEquirectHandles(sky.skylight, sky.skybox))
    driveLazyEquirectProjection(internals, world, frameState, handle);
}

/**
 * feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w18:
 * lazy equirect-to-cubemap projection trigger. Driven once per frame from
 * `recordFrame` for the active equirect handle (Skylight's, or the
 * SkyboxBackground's when no Skylight cubemap is present -- both reuse one
 * handle). Implements the plan-strategy D-4 state machine:
 *
 *   undefined (no entry) -> resolve POD + fire-and-forget projection; the
 *                                    store selects rgba8 output on WebGL2
 *                                     (the store writes status:'pending'
 *                                     synchronously, so this launches once)
 *   pending                        -> in flight; bind white fallback (no fire)
 *   ready                          -> bound by encodeMainPass's IBL cache check
 *   failed                         -> fire EquirectProjectionFailedError ONCE
 *                                     per handle (R-2/AC-09 no retry)
 * Fire-and-forget: `_uploadCubemapFromEquirect` is invoked WITHOUT await so the
 * record stay synchronous; the store mutates its own status map and (on
 * success) the per-device IblPipelineCache, which encodeMainPass reads on a
 * later frame. The structured error from a fire-and-forget failure is reported
 * via the explicit `status === 'failed'` arm here (read on the next frame), not
 * by awaiting the promise (which would block record).
 */
export function driveLazyEquirectProjection(
  internals: RenderSystemInternals,
  world: RenderResourceScope,
  frameState: Pick<RenderFrameState, 'firedEquirectProjectionFailedHandles'>,
  equirectHandle: number,
): void {
  const store = internals.gpuStore;
  const handle = equirectHandle as AssetHandle<'equirect'>;
  const failure = store.getCubemapFailure(handle, world);
  if (failure !== undefined) {
    // Fire the structured error exactly once per failed source (the store
    // records failed permanently and never retries; R-2 / AC-09).
    if (!frameState.firedEquirectProjectionFailedHandles.has(equirectHandle)) {
      frameState.firedEquirectProjectionFailedHandles.add(equirectHandle);
      internals.errorRegistry.fire(new EquirectProjectionFailedError(equirectHandle, failure));
    }
    return;
  }

  // 'pending' and 'ready' are both handled downstream (white fallback while
  // pending; real IBL once ready). Only the first sight ('undefined') launches.
  // First sight: resolve the equirect POD and fire-and-forget the projection.
  const podRes = world.resolveAsset<EquirectAsset | GpuTextureAsset>(handle);
  if (!podRes.ok || (podRes.value.kind !== 'equirect' && podRes.value.kind !== 'gpu-texture')) {
    // The handle does not resolve to a live equirect POD (stale / wrong kind).
    // Launch nothing; the store stays empty and the white fallback holds. The
    // skybox / IBL degradation paths surface the missing resource per their own
    // gates -- this trigger only drives a valid equirect source.
    return;
  }
  // Fire-and-forget: do NOT await. The store writes status:'pending'
  // synchronously (before its first await), so a re-entry next frame
  // short-circuits and this launches exactly once.
  if (podRes.value.kind === 'equirect' && store.getCubemapStatus(handle, world) !== undefined)
    return;
  void store._uploadCubemapFromEquirect(world, handle, podRes.value);
}

/**
 * Returns true when a MaterialSnapshot uses a builtin standard/PBR shader
 * that will render black with zero lights.
 *
 * The default mid-grey fallback (materialShaderId === undefined) is excluded
 * — it routes through defaultMaterialSnapshot and never triggers the
 * zero-light warning. Custom shaders are also excluded: their lighting
 * contract is authored by the shader and cannot be inferred from this
 * generic diagnostic.
 *
 * @internal — exported so AC-02 zero-light-warning test can anchor to
 * the production implementation rather than a test-local copy.
 */
export function isLitMaterialSnapshot(material: MaterialSnapshot): boolean {
  return isStandardPbrMaterialShader(material.materialShaderId);
}

export function computeViewMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  // feat-20260601 D-3: view = invert(camera world mat4). The camera's resolved
  // world mat4 (propagateTransforms output) is read straight off the snapshot;
  // no recompose from decomposed TRS.
  return mat4.invert(out, camera.world);
}

export function computeProjectionMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  if (camera.captureProjection !== undefined) {
    const projection = out;
    const captured = camera.captureProjection;
    projection.set(captured);
    projection.fill(0, captured.length);
    return projection;
  }
  return cameraLensProjection(camera, out);
}

/** Water's near-corner tolerance uses view XY after reverse-Z near unprojection. */
export function cameraNearPlaneCornerDistanceM(camera: CameraSnapshot): number {
  const inverse = computeProjectionMatrix(camera, mat4.create());
  mat4.invert(inverse, inverse);
  const x =
    requireWaterValue(inverse[0]) +
    requireWaterValue(inverse[4]) +
    requireWaterValue(inverse[8]) +
    requireWaterValue(inverse[12]);
  const y =
    requireWaterValue(inverse[1]) +
    requireWaterValue(inverse[5]) +
    requireWaterValue(inverse[9]) +
    requireWaterValue(inverse[13]);
  const w =
    requireWaterValue(inverse[3]) +
    requireWaterValue(inverse[7]) +
    requireWaterValue(inverse[11]) +
    requireWaterValue(inverse[15]);
  return Math.hypot(x / w, y / w);
}

function createViewProjectionScratch() {
  return { projection: mat4.create(), view: mat4.create() };
}
let viewProjectionScratch: ReturnType<typeof createViewProjectionScratch> | undefined;
let buildingViewProjection = false;

/** Write the camera product while keeping its intermediate matrices private. */
export function computeViewProjectionMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  const wasBuilding = buildingViewProjection;
  buildingViewProjection = true;
  try {
    viewProjectionScratch ??= createViewProjectionScratch();
    const scratch = wasBuilding ? createViewProjectionScratch() : viewProjectionScratch;
    const projection = computeProjectionMatrix(camera, scratch.projection);
    const view = computeViewMatrix(camera, scratch.view);
    return mat4.multiply(out, projection, view);
  } finally {
    buildingViewProjection = wasBuilding;
  }
}
