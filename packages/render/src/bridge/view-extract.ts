import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  Disabled,
  ENTITY_NULL_RAW,
  Entity,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { type WorldRead, worldRead } from '@forgeax/engine-ecs/world-read';
import {
  applyKernelPreViewTranslation,
  buildCameraBasePostInput,
  buildCameraClipPlanesInput,
  buildDirectionalLightKernelInput,
  buildFallbackKernelCamera,
  buildKernelCameraOptics,
  buildPointLightKernelInput,
  buildRectAreaWorldFrame,
  buildSpotLightKernelInput,
  gaussianBloomTier,
  isIdentityMat4At,
  type KernelLodCameraParams,
  type KernelStableViewOrigin,
  type KernelStandardCameraInput,
  type KernelStandardFogInput,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardRenderObjectInput,
  type KernelStandardSkyboxInput,
  kernelMat4Invert,
  kernelMat4Multiply,
  kernelObjectTint,
  type LightFunctionAtlasCandidate,
  type LightFunctionSnapshot,
  type RenderQualityBudgets,
  rankKernelLocalLights,
  resolveExtractSubmeshMaterialKeys,
  resolveKernelDirectLightFunctionSnapshot,
  resolveLightLinearColor,
  selectKernelSkylight,
  validateRectAreaLightData,
  writeKernelPoseMatrixAt,
} from '@forgeax/engine-render-kernel';

import { ChildOf, GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle } from '@forgeax/engine-types';
import * as camC from '../components/camera';
import * as comp from '../components/index';

export {
  buildRectAreaWorldFrame,
  type KernelObjectTint,
  kernelObjectTint,
  type RectAreaWorldFrame,
  rectAreaFacesPoint,
} from '@forgeax/engine-render-kernel';

import { resolveVisibility } from '../components/visibility';
import { getActiveCamera } from '../systems/active-camera';
export const writePoseMatrixAt = writeKernelPoseMatrixAt;
type LightMod = Readonly<Record<'lightId' | 'entity', number>> &
  Partial<
    Record<
      'iesHandle' | 'textureHandle' | 'rollDeg' | 'halfWidth' | 'halfHeight' | 'rectRange',
      number | undefined
    >
  > &
  Partial<Record<'axisX' | 'axisY', ArrayLike<number> | undefined>>;
export type ExtractWorldToKernelOptions = Readonly<Record<'width' | 'height', number>> & {
  readonly defaultDirectionalShadowFilter?: 'pcfMobile3' | undefined;
  readonly defaultAntialias?: number | undefined;
  readonly postProcessQuality?: RenderQualityBudgets['postProcess'];
  readonly defaultClearColor?: readonly [number, number, number, number] | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly userData?: unknown;
  readonly cameraEntity?: EntityHandle | undefined;
  readonly contactShadows?: boolean | undefined;
};
const DEFAULT_CLEAR_COLOR: readonly [number, number, number, number] = Object.freeze([
  0.05, 0.06, 0.08, 1,
]);
const [ancScratch, chainScratch] = [new Float32Array(16), [] as EntityHandle[]];
function clearChainScratch(len: number): void {
  // Overwrite slots without truncating length so V8 does not discard the backing array.
  for (let i = 0; i < len; i++) chainScratch[i] = 0 as EntityHandle;
}
function collectParentChain(world: World, read: WorldRead, entity: EntityHandle): number {
  let len = 0;
  let cur: EntityHandle | undefined = entity;
  while (cur !== undefined && len < 32) {
    chainScratch[len++] = cur;
    const pRaw = read.getFieldValue(cur, ChildOf, 'parent');
    if (
      pRaw === undefined ||
      pRaw === ENTITY_NULL_RAW ||
      !world.hasComponent(pRaw as EntityHandle, Entity)
    )
      break;
    cur = pRaw as EntityHandle;
  }
  return len;
}
export function resolveEntityWorldMatrix(
  world: World,
  entity: EntityHandle | undefined,
  gt: { readonly world?: Float32Array | ArrayLike<number> } | undefined,
  t: Readonly<Record<'pos' | 'quat' | 'scale', ArrayLike<number>>> | undefined,
  out: Float32Array = new Float32Array(16),
): Float32Array {
  if (entity === undefined || !t || !world.hasComponent(entity, ChildOf)) {
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const len = collectParentChain(world, world[worldRead], entity);
  if (len <= 1) {
    clearChainScratch(len);
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const root = chainScratch[len - 1] as EntityHandle;
  const [rGt, rTr] = [world.get(root, GlobalTransform), world.get(root, Transform)];
  writePoseMatrixAt(rGt.ok ? rGt.value : undefined, rTr.ok ? rTr.value : undefined, out, 0);
  for (let i = len - 2; i >= 0; i--) {
    const e = chainScratch[i] as EntityHandle;
    const trVal =
      e === entity ? t : (world.get(e, Transform) as { ok: boolean; value?: typeof t }).value;
    writePoseMatrixAt(undefined, trVal, ancScratch, 0);
    kernelMat4Multiply(out, ancScratch, out);
  }
  clearChainScratch(len);
  return out;
}
const rc = <T extends { readonly name: string }>(w: World, c: T): T =>
  (w.components.resolve(c.name) as T | undefined) ?? c;
const fin = (v: unknown, fb?: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
const v3 = (
  a: ArrayLike<number>,
  x: number,
  y: number,
  z: number,
  o = 0,
): [number, number, number] => [a[o] ?? x, a[o + 1] ?? y, a[o + 2] ?? z];
function arrEl(
  read: WorldRead,
  entity: EntityHandle,
  compToken: unknown,
  field: string,
  index: number,
  fallback: number,
): number {
  return read.getArrayElement(entity, compToken as never, field, index) ?? fallback;
}
function composeNarrowTrsAt(read: WorldRead, entity: EntityHandle, out: Float32Array): void {
  const x = arrEl(read, entity, Transform, 'quat', 0, 0);
  const y = arrEl(read, entity, Transform, 'quat', 1, 0);
  const z = arrEl(read, entity, Transform, 'quat', 2, 0);
  const w = arrEl(read, entity, Transform, 'quat', 3, 1);
  const sx = arrEl(read, entity, Transform, 'scale', 0, 1);
  const sy = arrEl(read, entity, Transform, 'scale', 1, 1);
  const sz = arrEl(read, entity, Transform, 'scale', 2, 1);
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = arrEl(read, entity, Transform, 'pos', 0, 0);
  out[13] = arrEl(read, entity, Transform, 'pos', 1, 0);
  out[14] = arrEl(read, entity, Transform, 'pos', 2, 0);
  out[15] = 1;
}
function fillIdentityMat4(out: Float32Array): void {
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
}
function writeNarrowPoseMatrix(
  read: WorldRead,
  world: World,
  entity: EntityHandle,
  out: Float32Array,
): void {
  if (world.hasComponent(entity, Transform)) {
    composeNarrowTrsAt(read, entity, out);
    if (!isIdentityMat4At(out, 0) || !world.hasComponent(entity, GlobalTransform)) return;
  }
  if (read.copyArray(entity, GlobalTransform, 'world', out) === 16) return;
  fillIdentityMat4(out);
}
function resolveEntityWorldMatrixNarrow(
  world: World,
  entity: EntityHandle,
  out: Float32Array,
): Float32Array {
  const read = world[worldRead];
  if (!world.hasComponent(entity, ChildOf)) {
    writeNarrowPoseMatrix(read, world, entity, out);
    return out;
  }
  const len = collectParentChain(world, read, entity);
  if (len <= 1) {
    clearChainScratch(len);
    writeNarrowPoseMatrix(read, world, entity, out);
    return out;
  }
  const root = chainScratch[len - 1] as EntityHandle;
  writeNarrowPoseMatrix(read, world, root, out);
  for (let i = len - 2; i >= 0; i--) {
    const e = chainScratch[i] as EntityHandle;
    if (world.hasComponent(e, Transform)) composeNarrowTrsAt(read, e, ancScratch);
    else fillIdentityMat4(ancScratch);
    kernelMat4Multiply(out, ancScratch, out);
  }
  clearChainScratch(len);
  return out;
}
function readVec3OrDefault(
  read: WorldRead,
  entity: EntityHandle,
  compToken: unknown,
  field: string,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  if (read.getArrayLength(entity, compToken as never, field) === undefined) return [x, y, z];
  return [
    arrEl(read, entity, compToken, field, 0, x),
    arrEl(read, entity, compToken, field, 1, y),
    arrEl(read, entity, compToken, field, 2, z),
  ];
}
function readOptionalDir(
  read: WorldRead,
  entity: EntityHandle,
  compToken: unknown,
): [number, number, number] | undefined {
  if (read.getArrayLength(entity, compToken as never, 'direction') === undefined) return undefined;
  const dx = arrEl(read, entity, compToken, 'direction', 0, 0);
  const dy = arrEl(read, entity, compToken, 'direction', 1, 0);
  const dz = arrEl(read, entity, compToken, 'direction', 2, 0);
  return Math.hypot(dx, dy, dz) > 1e-6 ? [dx, dy, dz] : undefined;
}
function readOptionalColor(
  read: WorldRead,
  entity: EntityHandle,
  compToken: unknown,
): [number, number, number] | undefined {
  if (read.getArrayLength(entity, compToken as never, 'color') === undefined) return undefined;
  const r = arrEl(read, entity, compToken, 'color', 0, 1);
  const g = arrEl(read, entity, compToken, 'color', 1, 1);
  const b = arrEl(read, entity, compToken, 'color', 2, 1);
  return r === 1 && g === 1 && b === 1 ? undefined : [r, g, b];
}
function readRawVec3ForValidation(
  read: WorldRead,
  entity: EntityHandle,
  compToken: unknown,
  field: string,
): unknown {
  const len = read.getArrayLength(entity, compToken as never, field);
  if (len === undefined) return undefined;
  if (len === 3) {
    return [
      arrEl(read, entity, compToken, field, 0, 1),
      arrEl(read, entity, compToken, field, 1, 1),
      arrEl(read, entity, compToken, field, 2, 1),
    ];
  }
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    out[i] = read.getArrayElement(entity, compToken as never, field, i) ?? Number.NaN;
  }
  return out;
}
function readEntityComp<T>(world: World, entity: EntityHandle, tok: unknown): T | undefined {
  if (!world.hasComponent(entity, tok as never)) return undefined;
  const r = world.get(entity, tok as never);
  return r.ok ? (r.value as T) : undefined;
}
function readCameraClearColor(
  read: WorldRead,
  entity: EntityHandle,
  camTok: typeof camC.Camera,
): readonly [number, number, number, number] | undefined {
  if ((read.getArrayLength(entity, camTok, 'clearColor') ?? 0) < 4) return undefined;
  return [
    arrEl(read, entity, camTok, 'clearColor', 0, 0),
    arrEl(read, entity, camTok, 'clearColor', 1, 0),
    arrEl(read, entity, camTok, 'clearColor', 2, 0),
    arrEl(read, entity, camTok, 'clearColor', 3, 1),
  ];
}
function readCameraMotionBlur(
  read: WorldRead,
  world: World,
  effEnt: EntityHandle,
):
  | {
      readonly shutterAngle: number;
      readonly maxRadiusPixels: number;
      readonly sampleCount: number;
      readonly targetFps: number;
    }
  | undefined {
  const mbTok = rc(world, comp.MotionBlur);
  if (!world.hasComponent(effEnt, mbTok)) return undefined;
  const shutterAngle = read.getFieldValue(effEnt, mbTok, 'shutterAngle') ?? 0;
  const maxRadiusPixels = read.getFieldValue(effEnt, mbTok, 'maxRadiusPixels') ?? 0;
  if (!(shutterAngle > 0 && maxRadiusPixels > 0)) return undefined;
  return {
    shutterAngle,
    maxRadiusPixels,
    sampleCount: read.getFieldValue(effEnt, mbTok, 'sampleCount') ?? 0,
    targetFps: read.getFieldValue(effEnt, mbTok, 'targetFps') ?? 60,
  };
}
function resolveCameraLocalExposure(
  local: comp.LocalExposureData,
  postProcessQuality: RenderQualityBudgets['postProcess'],
): KernelStandardCameraInput['localExposure'] {
  const contrast = postProcessQuality?.defaultLocalExposureContrastScale ?? 1;
  const highlightContrastScale =
    local.highlightContrastScale === comp.LOCAL_EXPOSURE_INHERIT
      ? contrast
      : local.highlightContrastScale;
  const shadowContrastScale =
    local.shadowContrastScale === comp.LOCAL_EXPOSURE_INHERIT
      ? contrast
      : local.shadowContrastScale;
  if (highlightContrastScale === 1 && shadowContrastScale === 1 && local.detailStrength === 1)
    return undefined;
  return {
    highlightContrastScale,
    shadowContrastScale,
    blurTier: postProcessQuality?.tier,
    detailStrength: local.detailStrength,
    blurredLuminanceBlend: local.blurredLuminanceBlend,
    blurredLuminanceKernelSizePercent: local.blurredLuminanceKernelSizePercent,
    middleGreyBias: local.middleGreyBias,
  };
}

function readCameraPostEffectsInto(
  out: MutableKernelCameraInput,
  world: World,
  read: WorldRead,
  effEnt: EntityHandle,
  near: number,
  far: number,
  fov: number,
  isOrtho: boolean,
  postProcessing: boolean,
  exposure: number,
  exposureMode: number,
  compensationEv: number,
  bloom: number,
  bloomThreshold: number,
  bloomIntensity: number,
  bloomRadius: number,
  bloomSmoothWidth: number | undefined,
  bloomQuality: camC.BloomQuality | undefined,
  bloomGaussianTier: ReturnType<typeof gaussianBloomTier>,
  colorLut: number | undefined,
  colorLutStrength: number | undefined,
  temperature: number,
  tint: number,
  w: number,
  h: number,
  postProcessQuality: RenderQualityBudgets['postProcess'],
  entity: EntityHandle,
  camTok: typeof camC.Camera,
): void {
  const mb = postProcessing ? readCameraMotionBlur(read, world, effEnt) : undefined;
  const dof =
    postProcessing && !isOrtho
      ? readEntityComp<Partial<comp.DepthOfFieldData> & { focalLength?: number }>(
          world,
          effEnt,
          rc(world, comp.DepthOfField),
        )
      : undefined;
  const isAuto = exposureMode === camC.CAMERA_EXPOSURE_MODE_AUTO;
  const post = buildCameraBasePostInput(
    {
      near,
      far,
      fov,
      isOrtho,
      exposure,
      bloom,
      bloomThreshold,
      bloomIntensity,
      bloomRadius,
      exposureMode,
      compensationEv,
      temperature,
      tint,
      rangeEv: isAuto
        ? [
            arrEl(read, entity, camTok, 'rangeEv', 0, -8),
            arrEl(read, entity, camTok, 'rangeEv', 1, 8),
          ]
        : undefined,
      rates: isAuto
        ? [arrEl(read, entity, camTok, 'rates', 0, 3), arrEl(read, entity, camTok, 'rates', 1, 1)]
        : undefined,
      bloomSmoothWidth,
      bloomQuality,
      bloomGaussianTier,
      postProcessing,
      colorLut,
      colorLutStrength,
    },
    mb,
    dof,
    w,
    h,
    camC.BLOOM_ENABLED,
    camC.CAMERA_EXPOSURE_MODE_AUTO,
  );
  Object.assign(out, post);
  if (postProcessing) {
    const local = readEntityComp<comp.LocalExposureData>(
      world,
      effEnt,
      rc(world, comp.LocalExposure),
    );
    if (local) {
      const settings = resolveCameraLocalExposure(local, postProcessQuality);
      if (settings) out.localExposure = settings;
    }
  }
  const leTok = rc(world, comp.LensEffects);
  if (world.hasComponent(effEnt, leTok)) {
    const leRes = comp.resolveLensEffects(readEntityComp(world, effEnt, leTok) as never);
    if (leRes.ok && leRes.value) {
      (out as { lensEffects?: Readonly<Record<string, unknown>> }).lensEffects = {
        ...leRes.value,
        vignetteColor: v3(leRes.value.vignetteColor, 0, 0, 0),
      };
    }
  }
  const lfTok = rc(world, comp.LensFlare);
  if (world.hasComponent(effEnt, lfTok)) {
    const lfRes = comp.resolveLensFlare(readEntityComp(world, effEnt, lfTok) as never);
    if (lfRes.ok && lfRes.value) {
      out.lensFlare = { ...lfRes.value, tint: v3(lfRes.value.tint, 1, 1, 1) };
    }
  }
}
type MutableKernelCameraInput = {
  -readonly [P in keyof KernelStandardCameraInput]: KernelStandardCameraInput[P];
};
function buildCameraOpticsFromEntity(
  read: WorldRead,
  entity: EntityHandle,
  camTok: typeof camC.Camera,
  isOrtho: boolean,
  rawNear: number,
  rawFar: number,
  rawFov: number,
  aspectFallback: number,
  hasCameraView: boolean,
) {
  return buildKernelCameraOptics(
    {
      near: rawNear,
      far: rawFar,
      fov: rawFov,
      aspect: read.getFieldValue(entity, camTok, 'aspect') ?? 0,
      isOrtho,
      infiniteFarPlane: read.getFieldValue(entity, camTok, 'infiniteFarPlane') === 1,
      left: isOrtho ? (read.getFieldValue(entity, camTok, 'left') ?? -1) : -1,
      right: isOrtho ? (read.getFieldValue(entity, camTok, 'right') ?? 1) : 1,
      bottom: isOrtho ? (read.getFieldValue(entity, camTok, 'bottom') ?? -1) : -1,
      top: isOrtho ? (read.getFieldValue(entity, camTok, 'top') ?? 1) : 1,
      autoAspect: read.getFieldValue(entity, camTok, 'autoAspect') !== 0,
    },
    aspectFallback,
    hasCameraView,
  );
}
function applyCameraBaseAndPostFields(
  out: MutableKernelCameraInput,
  world: World,
  read: WorldRead,
  entity: EntityHandle,
  effEnt: EntityHandle,
  camTok: typeof camC.Camera,
  rawNear: number,
  rawFar: number,
  rawFov: number,
  isOrtho: boolean,
  postProcessing: boolean,
  exposure: number,
  exposureMode: number,
  w: number,
  h: number,
  postProcessQuality: RenderQualityBudgets['postProcess'],
): void {
  const whitePoint = read.getFieldValue(entity, camTok, 'whitePoint');
  if (typeof whitePoint === 'number' && Number.isFinite(whitePoint) && whitePoint > 0) {
    out.whitePoint = whitePoint;
  }
  const outputGamma = read.getFieldValue(entity, camTok, 'outputGamma');
  if (typeof outputGamma === 'number' && Number.isFinite(outputGamma) && outputGamma > 0) {
    out.outputGamma = Math.max(1, outputGamma);
  }
  if (!postProcessing) out.postProcessing = false;
  const cpTok = rc(world, comp.ClippingPlanes);
  if (world.hasComponent(effEnt, cpTok)) {
    const clipObj = buildCameraClipPlanesInput(
      comp.extractClippingPlanes(readEntityComp(world, effEnt, cpTok) as never),
    );
    if ('clippingPlanes' in clipObj && clipObj.clippingPlanes !== undefined) {
      Object.assign(out, clipObj);
    }
  }
  const rawBloomQuality = fin(read.getFieldValue(entity, camTok, 'bloomQuality'));
  readCameraPostEffectsInto(
    out,
    world,
    read,
    effEnt,
    rawNear,
    rawFar,
    rawFov,
    isOrtho,
    postProcessing,
    exposure,
    exposureMode,
    read.getFieldValue(entity, camTok, 'compensationEv') ?? 0,
    read.getFieldValue(entity, camTok, 'bloom') ?? 0,
    read.getFieldValue(entity, camTok, 'bloomThreshold') ?? -1,
    read.getFieldValue(entity, camTok, 'bloomIntensity') ?? 0.5,
    read.getFieldValue(entity, camTok, 'bloomRadius') ?? 0,
    read.getFieldValue(entity, camTok, 'bloomSmoothWidth'),
    rawBloomQuality !== undefined ? camC.bloomQualityFromF32(rawBloomQuality) : undefined,
    gaussianBloomTier(read.getFieldValue(entity, camTok, 'bloomGaussianTier')),
    read.getFieldValue(entity, camTok, 'colorLut'),
    read.getFieldValue(entity, camTok, 'colorLutStrength'),
    read.getFieldValue(entity, camTok, 'temperature') ?? 6504,
    read.getFieldValue(entity, camTok, 'tint') ?? 0,
    w,
    h,
    postProcessQuality,
    entity,
    camTok,
  );
}
function resolveCameraCoreExposure(exposureMode: number, exposure: number): number {
  return exposureMode === camC.CAMERA_EXPOSURE_MODE_AUTO ? 1 : exposure > 0 ? exposure : 1;
}
function applyCameraOutputFlags(
  out: MutableKernelCameraInput,
  optics: ReturnType<typeof buildKernelCameraOptics>,
  postProcessing: boolean,
  resolvedAa: number,
  contactShadows: boolean | undefined,
): void {
  if (optics.projection === 'orthographic') {
    out.orthoHalfWidth = optics.orthoHalfWidth;
    out.orthoHalfHeight = optics.orthoHalfHeight;
  }
  if (
    postProcessing &&
    (resolvedAa === camC.ANTIALIAS_FXAA || resolvedAa === camC.ANTIALIAS_MSAA_FXAA)
  ) {
    out.fxaa = true;
  }
  if (resolvedAa === camC.ANTIALIAS_MSAA || resolvedAa === camC.ANTIALIAS_MSAA_FXAA) {
    out.sampleCount = 4 as const;
  }
  if (contactShadows !== undefined) out.contactShadows = contactShadows;
}
function buildCameraInputFromEntity(
  world: World,
  entity: EntityHandle,
  camTok: typeof camC.Camera,
  cvTok: typeof comp.CameraView,
  aspectFallback: number,
  w: number,
  h: number,
  options: ExtractWorldToKernelOptions,
  defaultAntialias: number | undefined,
  postProcessQuality: RenderQualityBudgets['postProcess'],
  effectsSource?: EntityHandle,
): KernelStandardCameraInput {
  const read = world[worldRead];
  const effEnt = effectsSource ?? entity;
  const hasCameraView = world.hasComponent(effEnt, cvTok);
  const isOrtho =
    read.getFieldValue(entity, camTok, 'projection') === camC.CAMERA_PROJECTION_ORTHOGRAPHIC;
  const rawNear = read.getFieldValue(entity, camTok, 'near') ?? 0.1;
  const rawFar = read.getFieldValue(entity, camTok, 'far') ?? 2000;
  const rawFov = read.getFieldValue(entity, camTok, 'fov') ?? 0;
  const postProcessing = read.getFieldValue(entity, camTok, 'postProcessing') !== 0;
  const exposure = read.getFieldValue(entity, camTok, 'exposure') ?? 1;
  const exposureMode = read.getFieldValue(entity, camTok, 'exposureMode') ?? 0;
  const resolvedAa = camC.resolveCameraAntialias(
    read.getFieldValue(entity, camTok, 'antialias') ?? camC.ANTIALIAS_INHERIT,
    defaultAntialias,
  );
  const curve = camC.tonemapFromF32(
    read.getFieldValue(entity, camTok, 'tonemap') ?? camC.TONEMAP_FILMIC,
  );
  const cw = resolveEntityWorldMatrixNarrow(world, entity, new Float32Array(16));
  const px = cw[12] ?? 0;
  const py = cw[13] ?? 0;
  const pz = cw[14] ?? 0;
  // kernelMat4Invert reads all 16 source lanes into locals before writing out.
  const view = kernelMat4Invert(cw, cw);
  const optics = buildCameraOpticsFromEntity(
    read,
    entity,
    camTok,
    isOrtho,
    rawNear,
    rawFar,
    rawFov,
    aspectFallback,
    hasCameraView,
  );
  const out: MutableKernelCameraInput = {
    viewProj: kernelMat4Multiply(optics.proj, view, new Float32Array(16)),
    view,
    proj: optics.proj,
    near: optics.near,
    far: optics.far,
    fov: optics.fov,
    aspect: optics.aspect,
    projection: optics.projection,
    position: [px, py, pz],
    clearColor:
      readCameraClearColor(read, entity, camTok) ??
      options.defaultClearColor ??
      DEFAULT_CLEAR_COLOR,
    exposure: resolveCameraCoreExposure(exposureMode, exposure),
    tonemap: curve === 'aces-filmic' ? 'aces' : curve,
    cullMask: (read.getFieldValue(entity, camTok, 'cullMask') ?? 0) >>> 0 || 0xffff_ffff,
    fxaa: false,
    viewHistoryKey: `camera:${Number(entity)}`,
    historyVersion: read.getFieldValue(entity, camTok, 'historyVersion') ?? 0,
  };
  applyCameraOutputFlags(out, optics, postProcessing, resolvedAa, options.contactShadows);
  applyCameraBaseAndPostFields(
    out,
    world,
    read,
    entity,
    effEnt,
    camTok,
    rawNear,
    rawFar,
    rawFov,
    isOrtho,
    postProcessing,
    exposure,
    exposureMode,
    w,
    h,
    postProcessQuality,
  );
  return out;
}
function extractCamera(
  world: World,
  w: number,
  h: number,
  options: ExtractWorldToKernelOptions,
  defaultAntialias: number | undefined,
  postProcessQuality: RenderQualityBudgets['postProcess'],
): KernelStandardCameraInput {
  const { cameraEntity: reqCam, contactShadows } = options;
  const camTok = rc(world, camC.Camera);
  const cvTok = rc(world, comp.CameraView);
  const actRaw = reqCam === undefined ? getActiveCamera(world) : undefined;
  const actEnt =
    actRaw && world.hasComponent(actRaw.entity as EntityHandle, camTok)
      ? (actRaw.entity as EntityHandle)
      : undefined;
  const actView = actRaw?.viewEntity as EntityHandle | undefined;
  const effectsSource =
    actEnt !== undefined &&
    actView !== undefined &&
    actView !== actEnt &&
    world.hasComponent(actView, camTok)
      ? actView
      : undefined;
  const camEnt = reqCam ?? actEnt;
  const aspect = Math.max(w, 1) / Math.max(h, 1);
  if (
    camEnt !== undefined &&
    (reqCam === undefined || world.hasComponent(camEnt, camTok)) &&
    !world.hasComponent(camEnt, Disabled)
  ) {
    return buildCameraInputFromEntity(
      world,
      camEnt,
      camTok,
      cvTok,
      aspect,
      w,
      h,
      options,
      defaultAntialias,
      postProcessQuality,
      effectsSource,
    );
  }
  const selTarget = camEnt ?? (actRaw?.entity as EntityHandle | undefined);
  let selectedEnt: EntityHandle | undefined;
  let fallbackEnt: EntityHandle | undefined;
  let sawDisabled = false;
  const read = world[worldRead];
  const q = world.query({ read: [camTok] });
  if (q.ok)
    q.value.forEach((row) => {
      if (selectedEnt !== undefined) return;
      const entity = row.entity;
      const targetVal = read.getFieldValue(entity, camTok, 'target') ?? 0;
      if (
        camEnt === undefined &&
        !targetVal &&
        world.hasComponent(entity, cvTok) &&
        read.getFieldValue(entity, cvTok, 'enabled') === 0
      ) {
        sawDisabled = true;
        return;
      }
      const isMatch = selTarget !== undefined ? entity === selTarget : !targetVal;
      if (!isMatch && (camEnt !== undefined || fallbackEnt !== undefined)) return;
      if (isMatch) selectedEnt = entity;
      else fallbackEnt = entity;
    });
  const picked = selectedEnt ?? fallbackEnt;
  if (picked !== undefined) {
    return buildCameraInputFromEntity(
      world,
      picked,
      camTok,
      cvTok,
      aspect,
      w,
      h,
      options,
      defaultAntialias,
      postProcessQuality,
      selectedEnt !== undefined ? effectsSource : undefined,
    );
  }
  const fallback = buildFallbackKernelCamera(
    aspect,
    sawDisabled,
    options.defaultClearColor ?? DEFAULT_CLEAR_COLOR,
  );
  return contactShadows === undefined ? fallback : { ...fallback, contactShadows };
}
function readDirectLightFunction(
  world: World,
  entity: EntityHandle,
  lfComp: typeof comp.LightFunction,
): LightFunctionSnapshot | undefined {
  if (!world.assets || !world.hasComponent(entity, lfComp)) return undefined;
  const read = world[worldRead];
  const rawMat = read.getFieldValue(entity, lfComp, 'material') as number | undefined;
  const matH = rawMat === undefined ? 0 : Math.round(Number(rawMat));
  if (!Number.isFinite(matH) || matH <= 0) return undefined;
  const store = runtimeAssets(world.assets);
  const reg = runtimeAssetRegistry(world.assets);
  return resolveKernelDirectLightFunctionSnapshot({
    entityNum: Number(entity),
    matH,
    resolved: store.resolveAsset(matH) as never,
    rawFields: {
      scale: readRenderArrayView(world, entity, lfComp, 'scale') as Float32Array | undefined,
      fadeDistance: read.getFieldValue(entity, lfComp, 'fadeDistance') as number | undefined,
      disabledBrightness: read.getFieldValue(entity, lfComp, 'disabledBrightness') as
        | number
        | undefined,
      uvMode: read.getFieldValue(entity, lfComp, 'uvMode') as number | undefined,
      anchor: readRenderArrayView(world, entity, lfComp, 'anchor') as Float32Array | undefined,
      rollDeg: read.getFieldValue(entity, lfComp, 'rollDeg') as number | undefined,
      rectConeAngleDeg: read.getFieldValue(entity, lfComp, 'rectConeAngleDeg') as
        | number
        | undefined,
    },
    getProjectionPasses: (mat) => reg.getMaterialProjectionForPayload(mat)?.passes,
    guidOf: (h) => reg.guidOf(h as AssetHandle<'material'>),
    isVideoHandle: (h) => {
      const r = store.resolveAsset(h as AssetHandle<'texture' | 'gpu-texture' | 'video'>);
      return r.ok && r.value.kind === 'video';
    },
    onError: (err) =>
      routeWorldError(world, err as never, { systemName: 'RenderSystem.extract (light-function)' }),
  });
}
const DIR_LIGHT_QUERY = Object.freeze({ read: [comp.DirectionalLight] } as const);
const POINT_LIGHT_QUERY = Object.freeze({ read: [comp.PointLight] } as const);
const SPOT_LIGHT_QUERY = Object.freeze({ read: [comp.SpotLight] } as const);
const RECT_LIGHT_QUERY = Object.freeze({ read: [comp.RectAreaLight] } as const);
const FOG_QUERY = Object.freeze({ read: [comp.Fog] } as const);
function assignDirectionalShaftFields(
  rec: Record<string, unknown>,
  read: WorldRead,
  entity: EntityHandle,
): void {
  const dl = comp.DirectionalLight;
  const shaftOcc = read.getFieldValue(entity, dl, 'lightShaftOcclusion') === 1;
  const shaftBloom = read.getFieldValue(entity, dl, 'lightShaftBloom') === 1;
  if (!shaftOcc && !shaftBloom) return;
  rec.lightShaftOcclusion = shaftOcc;
  rec.occlusionMaskDarkness = read.getFieldValue(entity, dl, 'occlusionMaskDarkness');
  rec.occlusionDepthRange = read.getFieldValue(entity, dl, 'occlusionDepthRange');
  rec.lightShaftBloom = shaftBloom;
  rec.bloomScale = read.getFieldValue(entity, dl, 'bloomScale');
  rec.bloomThreshold = read.getFieldValue(entity, dl, 'bloomThreshold');
  rec.bloomMaxBrightness = read.getFieldValue(entity, dl, 'bloomMaxBrightness');
  if (read.getArrayLength(entity, dl, 'bloomTint') !== undefined) {
    rec.bloomTint = readVec3OrDefault(read, entity, dl, 'bloomTint', 1, 1, 1);
  }
  if (read.getArrayLength(entity, dl, 'lightShaftOverrideDirection') !== undefined) {
    rec.lightShaftOverrideDirection = readVec3OrDefault(
      read,
      entity,
      dl,
      'lightShaftOverrideDirection',
      0,
      0,
      0,
    );
  }
}
function buildDirectionalRecord(
  read: WorldRead,
  entity: EntityHandle,
  direction: [number, number, number] | undefined,
): Record<string, unknown> {
  const dl = comp.DirectionalLight;
  const rec: Record<string, unknown> = {
    direction,
    color: readOptionalColor(read, entity, dl),
    useTemperature: read.getFieldValue(entity, dl, 'useTemperature') === 1,
    temperature: read.getFieldValue(entity, dl, 'temperature'),
    intensity: read.getFieldValue(entity, dl, 'intensity'),
    castShadow: read.getFieldValue(entity, dl, 'castShadow') === 1,
    atmosphereSunLight: read.getFieldValue(entity, dl, 'atmosphereSunLight') !== 0,
    atmosphereSunLightIndex: read.getFieldValue(entity, dl, 'atmosphereSunLightIndex') ?? 0,
    perPixelAtmosphereTransmittance:
      read.getFieldValue(entity, dl, 'perPixelAtmosphereTransmittance') === 1,
    cascadeCount: read.getFieldValue(entity, dl, 'cascadeCount'),
    cascadeBlend: read.getFieldValue(entity, dl, 'cascadeBlend'),
    shadowDistance: read.getFieldValue(entity, dl, 'shadowDistance'),
    shadowIntensity: read.getFieldValue(entity, dl, 'shadowIntensity'),
    shadowBiasMode: read.getFieldValue(entity, dl, 'shadowBiasMode'),
    staticShadowCache: read.getFieldValue(entity, dl, 'staticShadowCache') !== 0,
    staggerCascades: read.getFieldValue(entity, dl, 'staggerCascades') === 1,
    contactShadowLength: read.getFieldValue(entity, dl, 'contactShadowLength'),
    lightingChannels: read.getFieldValue(entity, dl, 'lightingChannels'),
    indirectLightingIntensity: read.getFieldValue(entity, dl, 'indirectLightingIntensity'),
    splitLambda: read.getFieldValue(entity, dl, 'splitLambda'),
    mapSize: read.getFieldValue(entity, dl, 'mapSize'),
    depthBias: read.getFieldValue(entity, dl, 'depthBias'),
    normalBias: read.getFieldValue(entity, dl, 'normalBias'),
    shadowFilter: read.getFieldValue(entity, dl, 'shadowFilter'),
    shadowAngularRadius: read.getFieldValue(entity, dl, 'shadowAngularRadius'),
    sourceAngle: read.getFieldValue(entity, dl, 'sourceAngle'),
    maxPenumbraTexels: read.getFieldValue(entity, dl, 'maxPenumbraTexels'),
  };
  assignDirectionalShaftFields(rec, read, entity);
  return rec;
}
function buildPointRecord(read: WorldRead, entity: EntityHandle): Record<string, unknown> {
  const pl = comp.PointLight;
  return {
    color: readOptionalColor(read, entity, pl),
    useTemperature: read.getFieldValue(entity, pl, 'useTemperature') === 1,
    temperature: read.getFieldValue(entity, pl, 'temperature'),
    intensity: read.getFieldValue(entity, pl, 'intensity'),
    range: read.getFieldValue(entity, pl, 'range'),
    decay: read.getFieldValue(entity, pl, 'decay'),
    lightingChannels: read.getFieldValue(entity, pl, 'lightingChannels'),
    indirectLightingIntensity: read.getFieldValue(entity, pl, 'indirectLightingIntensity'),
    volumetricScatteringIntensity: read.getFieldValue(entity, pl, 'volumetricScatteringIntensity'),
    sourceLength: read.getFieldValue(entity, pl, 'sourceLength'),
    sourceRadius: read.getFieldValue(entity, pl, 'sourceRadius'),
    castVolumetricShadow: read.getFieldValue(entity, pl, 'castVolumetricShadow') === 1,
  };
}
function buildPointShadowRecord(read: WorldRead, entity: EntityHandle): Record<string, unknown> {
  const ps = comp.PointLightShadow;
  return {
    nearPlane: read.getFieldValue(entity, ps, 'nearPlane'),
    farPlane: read.getFieldValue(entity, ps, 'farPlane'),
    shadowIntensity: read.getFieldValue(entity, ps, 'shadowIntensity'),
    depthBias: read.getFieldValue(entity, ps, 'depthBias'),
    normalBias: read.getFieldValue(entity, ps, 'normalBias'),
    shadowBiasMode: read.getFieldValue(entity, ps, 'shadowBiasMode'),
    shadowFilter: read.getFieldValue(entity, ps, 'shadowFilter'),
  };
}
function buildSpotRecord(read: WorldRead, entity: EntityHandle): Record<string, unknown> {
  const sl = comp.SpotLight;
  return {
    direction: readOptionalDir(read, entity, sl),
    color: readOptionalColor(read, entity, sl),
    useTemperature: read.getFieldValue(entity, sl, 'useTemperature') === 1,
    temperature: read.getFieldValue(entity, sl, 'temperature'),
    intensity: read.getFieldValue(entity, sl, 'intensity'),
    range: read.getFieldValue(entity, sl, 'range'),
    decay: read.getFieldValue(entity, sl, 'decay'),
    outerConeDeg: read.getFieldValue(entity, sl, 'outerConeDeg'),
    innerConeDeg: read.getFieldValue(entity, sl, 'innerConeDeg'),
    lightingChannels: read.getFieldValue(entity, sl, 'lightingChannels'),
    indirectLightingIntensity: read.getFieldValue(entity, sl, 'indirectLightingIntensity'),
    volumetricScatteringIntensity: read.getFieldValue(entity, sl, 'volumetricScatteringIntensity'),
    sourceLength: read.getFieldValue(entity, sl, 'sourceLength'),
    sourceRadius: read.getFieldValue(entity, sl, 'sourceRadius'),
    castShadow: read.getFieldValue(entity, sl, 'castShadow') === 1,
    castVolumetricShadow: read.getFieldValue(entity, sl, 'castVolumetricShadow') === 1,
    nearPlane: read.getFieldValue(entity, sl, 'nearPlane'),
    farPlane: read.getFieldValue(entity, sl, 'farPlane'),
    shadowIntensity: read.getFieldValue(entity, sl, 'shadowIntensity'),
  };
}
function buildLightFunctionCandidate(
  light: KernelStandardLightInput,
  entity: EntityHandle,
  axisX: ArrayLike<number> | undefined,
  axisY: ArrayLike<number> | undefined,
  lf: LightFunctionSnapshot,
): LightFunctionAtlasCandidate {
  return {
    entityKey: light.id,
    sourceEntity: Number(entity),
    kind: light.kind === 'rect' ? 'rect-area' : light.kind,
    position: light.position,
    direction: light.kind === 'rect' ? undefined : light.direction,
    axisX,
    axisY,
    cosOuter: light.outerConeCos,
    range: light.kind === 'rect' ? light.rectRange : light.range,
    ...(light.kind === 'rect'
      ? {
          rectWidth: (light.range ?? 1) * 2,
          rectHeight: (light.rectHalfHeight?.[3] ?? 0.5) * 2,
        }
      : {}),
    lightFunction: lf,
  };
}
interface LightExtractExtras {
  modifiers: LightMod[] | undefined;
  functions: LightFunctionAtlasCandidate[] | undefined;
}
function appendExtractedLight(
  world: World,
  lfComp: typeof comp.LightFunction,
  lights: KernelStandardLightInput[],
  entityById: number[],
  extras: LightExtractExtras,
  light: KernelStandardLightInput,
  entity: EntityHandle,
  modData?: Omit<LightMod, 'lightId' | 'entity' | 'axisX' | 'axisY'>,
  matForAxes?: Float32Array,
  preAxisX?: ArrayLike<number>,
  preAxisY?: ArrayLike<number>,
): void {
  lights.push(light);
  entityById.push(Number(entity));
  if (!(light.intensity > 0) || light.lightingChannels === 0) return;
  const hasLf = world.assets !== undefined && world.hasComponent(entity, lfComp);
  if (modData === undefined && !hasLf) return;
  const axisX = preAxisX ?? (matForAxes ? v3(matForAxes, 1, 0, 0) : undefined);
  const axisY = preAxisY ?? (matForAxes ? v3(matForAxes, 0, 1, 0, 4) : undefined);
  if (modData !== undefined) {
    extras.modifiers ??= [];
    extras.modifiers.push({
      ...modData,
      lightId: light.id,
      entity: Number(entity),
      axisX,
      axisY,
    });
  }
  if (!hasLf) return;
  const lf = readDirectLightFunction(world, entity, lfComp);
  if (!lf) return;
  extras.functions ??= [];
  extras.functions.push(buildLightFunctionCandidate(light, entity, axisX, axisY, lf));
}
function extractLights(
  world: World,
  camPos: readonly [number, number, number],
  defaultFilter?: 'pcfMobile3',
) {
  const read = world[worldRead];
  const lights: KernelStandardLightInput[] = [];
  const entityById: number[] = [];
  let lightMat: Float32Array | undefined;
  const ensureLightMat = () => {
    lightMat ??= new Float32Array(16);
    return lightMat;
  };
  const lfComp =
    (world.components.resolve(comp.LightFunction.name) as typeof comp.LightFunction | undefined) ??
    comp.LightFunction;
  const extras: LightExtractExtras = { modifiers: undefined, functions: undefined };
  let nextId = 1;
  const dirQ = world.query(DIR_LIGHT_QUERY);
  if (dirQ.ok)
    dirQ.value.forEach((row) => {
      const entity = row.entity;
      const dir = readOptionalDir(read, entity, comp.DirectionalLight);
      const m =
        dir === undefined &&
        (world.hasComponent(entity, GlobalTransform) || world.hasComponent(entity, Transform))
          ? resolveEntityWorldMatrixNarrow(world, entity, ensureLightMat())
          : undefined;
      appendExtractedLight(
        world,
        lfComp,
        lights,
        entityById,
        extras,
        buildDirectionalLightKernelInput(
          nextId++,
          buildDirectionalRecord(read, entity, dir),
          defaultFilter,
          Number(entity),
          m,
        ),
        entity,
      );
    });
  const ptQ = world.query(POINT_LIGHT_QUERY);
  if (ptQ.ok)
    ptQ.value.forEach((row) => {
      const entity = row.entity;
      const m = resolveEntityWorldMatrixNarrow(world, entity, ensureLightMat());
      const hasShadow = world.hasComponent(entity, comp.PointLightShadow);
      const ies = read.getFieldValue(entity, comp.PointLight, 'iesProfile') ?? 0;
      appendExtractedLight(
        world,
        lfComp,
        lights,
        entityById,
        extras,
        buildPointLightKernelInput(
          nextId++,
          m,
          buildPointRecord(read, entity),
          hasShadow ? buildPointShadowRecord(read, entity) : undefined,
          Number(entity),
        ),
        entity,
        ies > 0 ? { iesHandle: ies } : undefined,
        m,
      );
    });
  const spQ = world.query(SPOT_LIGHT_QUERY);
  if (spQ.ok)
    spQ.value.forEach((row) => {
      const entity = row.entity;
      const m = resolveEntityWorldMatrixNarrow(world, entity, ensureLightMat());
      const projVal = read.getFieldValue(entity, comp.SpotLight, 'projector') ?? 0;
      const ck =
        projVal > 0 ? projVal : (read.getFieldValue(entity, comp.SpotLight, 'cookie') ?? 0);
      const ies = read.getFieldValue(entity, comp.SpotLight, 'iesProfile') ?? 0;
      let modData: Omit<LightMod, 'lightId' | 'entity' | 'axisX' | 'axisY'> | undefined;
      if (ies > 0 || ck > 0) {
        modData = {
          rollDeg: read.getFieldValue(entity, comp.SpotLight, 'rollDeg'),
          ...(ies > 0 ? { iesHandle: ies } : {}),
          ...(ck > 0 ? { textureHandle: ck } : {}),
        };
      }
      appendExtractedLight(
        world,
        lfComp,
        lights,
        entityById,
        extras,
        buildSpotLightKernelInput(nextId++, m, buildSpotRecord(read, entity), Number(entity)),
        entity,
        modData,
        m,
      );
    });
  const rcQ = world.query(RECT_LIGHT_QUERY);
  if (rcQ.ok)
    rcQ.value.forEach((row) => {
      const built = buildRectAreaEntry(world, read, row.entity, ensureLightMat(), nextId);
      if (built === undefined) return;
      nextId++;
      appendExtractedLight(
        world,
        lfComp,
        lights,
        entityById,
        extras,
        built.light,
        row.entity,
        built.mod,
        undefined,
        built.axisX,
        built.axisY,
      );
    });
  const out = rankKernelLocalLights(lights, camPos);
  return {
    lights: out,
    // rankKernelLocalLights returns the original array unchanged when lights.length <= 16.
    lightEntities: out === lights ? entityById : out.map((l) => entityById[l.id - 1]),
    lightModifiers: extras.modifiers,
    lightFunctionCandidates: extras.functions,
  };
}
function buildRectAreaMod(
  iesHandle: number,
  textureHandle: number,
  halfWidth: number,
  halfHeight: number,
  rectRange: number | undefined,
): Omit<LightMod, 'lightId' | 'entity' | 'axisX' | 'axisY'> | undefined {
  if (!(iesHandle > 0 || textureHandle > 0 || rectRange !== undefined)) return undefined;
  return {
    ...(iesHandle > 0 ? { iesHandle } : {}),
    ...(textureHandle > 0 ? { textureHandle } : {}),
    halfWidth,
    halfHeight,
    rectRange,
  };
}
function buildRectAreaLightInput(
  id: number,
  position: [number, number, number],
  frame: ReturnType<typeof buildRectAreaWorldFrame>,
  color: [number, number, number],
  intensity: number,
  validRectRange: number | undefined,
  castShadow: boolean,
  lightingChannels: number,
  indirect: number | undefined,
  volumetricScatteringIntensity?: number | undefined,
): KernelStandardLightInput {
  return {
    id,
    kind: 'rect',
    position,
    direction: [-(frame.axisX[0] ?? 1), -(frame.axisX[1] ?? 0), -(frame.axisX[2] ?? 0)],
    rectHalfHeight: [
      frame.axisY[0] ?? 0,
      frame.axisY[1] ?? 1,
      frame.axisY[2] ?? 0,
      frame.halfHeight,
    ],
    color,
    intensity,
    ...(volumetricScatteringIntensity !== undefined &&
    Number.isFinite(volumetricScatteringIntensity)
      ? { volumetricScatteringIntensity: Math.max(0, volumetricScatteringIntensity) }
      : {}),
    range: frame.halfWidth,
    ...(validRectRange !== undefined ? { rectRange: validRectRange } : {}),
    castShadow,
    lightingChannels,
    ...(indirect !== undefined && Number.isFinite(indirect)
      ? { indirectLightingIntensity: Math.max(0, indirect) }
      : {}),
  };
}
function buildRectAreaEntry(
  world: World,
  read: WorldRead,
  entity: EntityHandle,
  lightMat: Float32Array,
  id: number,
):
  | {
      readonly light: KernelStandardLightInput;
      readonly mod: Omit<LightMod, 'lightId' | 'entity' | 'axisX' | 'axisY'> | undefined;
      readonly axisX: Float32Array;
      readonly axisY: Float32Array;
    }
  | undefined {
  const rl = comp.RectAreaLight;
  const rawWidth = read.getFieldValue(entity, rl, 'width');
  const rawHeight = read.getFieldValue(entity, rl, 'height');
  const rawRange = read.getFieldValue(entity, rl, 'range');
  const rawIntensity = read.getFieldValue(entity, rl, 'intensity');
  const rawColor = readRawVec3ForValidation(read, entity, rl, 'color');
  const vr = validateRectAreaLightData({
    width: rawWidth,
    height: rawHeight,
    range: rawRange,
    intensity: rawIntensity,
    color: rawColor,
  });
  if (!vr.ok) {
    routeWorldError(world, vr.error, { systemName: 'KernelRenderHost.rect-area-light' });
    return undefined;
  }
  const m = resolveEntityWorldMatrixNarrow(world, entity, lightMat);
  const position = v3(m, 0, 0, 0, 12);
  const f = buildRectAreaWorldFrame({
    center: position,
    axisX: v3(m, 1, 0, 0),
    axisY: v3(m, 0, 1, 0, 4),
    width: rawWidth ?? 1,
    height: rawHeight ?? 1,
  });
  const validRectRange =
    rawRange !== undefined && Number.isFinite(rawRange) && rawRange > 0 ? rawRange : undefined;
  const color = resolveLightLinearColor(
    rawColor,
    read.getFieldValue(entity, rl, 'useTemperature') === 1,
    read.getFieldValue(entity, rl, 'temperature'),
  );
  return {
    light: buildRectAreaLightInput(
      id,
      position,
      f,
      color,
      rawIntensity ?? 1,
      validRectRange,
      read.getFieldValue(entity, rl, 'castShadow') === 1,
      (read.getFieldValue(entity, rl, 'lightingChannels') ?? 0) >>> 0,
      read.getFieldValue(entity, rl, 'indirectLightingIntensity'),
      read.getFieldValue(entity, rl, 'volumetricScatteringIntensity'),
    ),
    mod: buildRectAreaMod(
      read.getFieldValue(entity, rl, 'iesProfile') ?? 0,
      read.getFieldValue(entity, rl, 'sourceTexture') ?? 0,
      f.halfWidth,
      f.halfHeight,
      validRectRange,
    ),
    axisX: f.axisX,
    axisY: f.axisY,
  };
}
function extractFog(world: World): KernelStandardFogInput | undefined {
  let out: KernelStandardFogInput | undefined;
  const read = world[worldRead];
  const q = world.query(FOG_QUERY);
  if (q.ok)
    q.value.forEach((row) => {
      if (out) return;
      const entity = row.entity;
      const modeVal = read.getFieldValue(entity, comp.Fog, 'mode');
      out = {
        sourceEntity: Number(entity),
        mode:
          modeVal === comp.FogModeValue.linear
            ? 'linear'
            : modeVal === comp.FogModeValue.exp2
              ? 'exp2'
              : 'exp',
        color: readVec3OrDefault(read, entity, comp.Fog, 'color', 0, 0, 0),
        density: read.getFieldValue(entity, comp.Fog, 'density') ?? 0,
        heightFalloff: read.getFieldValue(entity, comp.Fog, 'heightFalloff') ?? 0,
        near: read.getFieldValue(entity, comp.Fog, 'near') ?? 0,
        far: read.getFieldValue(entity, comp.Fog, 'far') ?? 0,
        maxOpacity: read.getFieldValue(entity, comp.Fog, 'maxOpacity') ?? 0,
        skyOpacity: read.getFieldValue(entity, comp.Fog, 'skyOpacity') ?? 0,
        cutoffDistance: read.getFieldValue(entity, comp.Fog, 'cutoffDistance') ?? 0,
        sunScatter: read.getFieldValue(entity, comp.Fog, 'sunScatter') ?? 0,
        directionalInscatteringExponent:
          read.getFieldValue(entity, comp.Fog, 'directionalInscatteringExponent') ?? 4,
        directionalInscatteringStartDistance:
          read.getFieldValue(entity, comp.Fog, 'directionalInscatteringStartDistance') ?? 0,
      };
    });
  return out;
}
export type ExtractedKernelWorldView = Omit<KernelStandardFrameInput, 'objects'> & {
  readonly lightEntities?: readonly (number | undefined)[];
  readonly lightModifiers?: readonly LightMod[];
  readonly lightFunctionCandidates?: readonly LightFunctionAtlasCandidate[];
};
const SKYLIGHT_SELECT_COMPS = {
  Skylight: comp.Skylight,
  Atmosphere: comp.Atmosphere,
  Transform,
  GlobalTransform,
  getWorldRead: (w: unknown) => (w as World)[worldRead],
};
export function extractWorldViewToKernel(
  world: World,
  options: ExtractWorldToKernelOptions,
  selection = selectKernelSkylight(world, SKYLIGHT_SELECT_COMPS),
  stableOrigin?: KernelStableViewOrigin,
  quality?: RenderQualityBudgets,
  defaultAntialias = options.defaultAntialias,
): ExtractedKernelWorldView {
  const width = Math.max(1, options.width | 0);
  const height = Math.max(1, options.height | 0);
  const baseCam = extractCamera(
    world,
    width,
    height,
    options,
    defaultAntialias,
    options.postProcessQuality ?? quality?.postProcess,
  );
  const raw = extractLights(
    world,
    baseCam.position,
    options.defaultDirectionalShadowFilter ?? quality?.defaultDirectionalShadowFilter,
  );
  const { camera, lights } = applyKernelPreViewTranslation(baseCam, raw.lights, stableOrigin);
  const fog = extractFog(world);
  const out: {
    width: number;
    height: number;
    camera: KernelStandardCameraInput;
    skylight: KernelStandardFrameInput['skylight'];
    lights: readonly KernelStandardLightInput[];
    lightEntities: readonly (number | undefined)[];
    fog?: KernelStandardFogInput;
    skybox?: KernelStandardSkyboxInput;
    lightModifiers?: readonly LightMod[];
    lightFunctionCandidates?: readonly LightFunctionAtlasCandidate[];
    readbackTicketId?: number;
    userData?: unknown;
  } = {
    width,
    height,
    camera,
    skylight: selection.skylight,
    lights,
    lightEntities: raw.lightEntities,
  };
  if (fog) out.fog = fog;
  if (options.skybox) out.skybox = options.skybox;
  if (raw.lightModifiers) out.lightModifiers = raw.lightModifiers;
  if (raw.lightFunctionCandidates) out.lightFunctionCandidates = raw.lightFunctionCandidates;
  if (options.readbackTicketId !== undefined) out.readbackTicketId = options.readbackTicketId;
  if (options.userData !== undefined) out.userData = options.userData;
  return out;
}
export function extractWorldToKernelFrame(
  world: World,
  options: ExtractWorldToKernelOptions,
): KernelStandardFrameInput {
  const [view, objects] = [
    extractWorldViewToKernel(world, options),
    [] as KernelStandardRenderObjectInput[],
  ];
  const [mfTok, MeshRenderer, spTok] = [
    rc(world, comp.MeshFilter),
    rc(world, comp.MeshRenderer),
    rc(world, comp.ShadowParticipation),
  ];
  const q = world.query({
    read: [mfTok, MeshRenderer],
    optional: [Transform, GlobalTransform, spTok],
  });
  if (q.ok) {
    const [vis, pvt] = [resolveVisibility(world), view.camera.preViewTranslation];
    let overflowRowId = 0x100_0000_0000;
    q.value.forEach((row) => {
      if (vis.effective(row.entity) === 'hidden') return;
      const [mf, mr] = [row.get(mfTok), row.get(MeshRenderer)];
      const meshKey = Number(mf.assetHandle);
      const rawAssets = (
        world as { readonly assets?: { read?(h: unknown): { ok: boolean; value?: unknown } } }
      ).assets;
      const matKeys = resolveExtractSubmeshMaterialKeys(
        (rawAssets ? runtimeAssetRegistry(world.assets) : undefined) ?? rawAssets,
        mf.assetHandle,
        mr.materials,
      );
      if (!meshKey || !matKeys.length) return;
      const worldMatrix = resolveEntityWorldMatrix(
        world,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
      );
      if (pvt) {
        worldMatrix[12] = (worldMatrix[12] ?? 0) + pvt[0];
        worldMatrix[13] = (worldMatrix[13] ?? 0) + pvt[1];
        worldMatrix[14] = (worldMatrix[14] ?? 0) + pvt[2];
      }
      const sp = row.get(spTok);
      const [castShadow, receiveShadow, tint] = [
        sp ? sp.cast !== false : true,
        sp ? sp.receive !== false : true,
        kernelObjectTint(mr.tint),
      ];
      const eNum = Number(row.entity) >>> 0;
      for (let s = 0; s < matKeys.length; s++) {
        const materialKey = matKeys[s];
        if (materialKey)
          objects.push({
            entityId: s < 16 ? eNum * 16 + s : overflowRowId++,
            meshKey,
            submeshIndex: s,
            materialKey,
            worldMatrix,
            visible: true,
            castShadow,
            receiveShadow,
            frustumCulled: mr.frustumCulled !== false,
            ...(mr.rayTracingFarField === true ? { rayTracingFarField: true } : {}),
            layerMask: mr.renderLayers >>> 0 || 1,
            tint,
          });
      }
    });
  }
  return { ...view, objects };
}
export function extractLodCameraParams(
  world: World,
  cameraEntity?: EntityHandle,
): KernelLodCameraParams | undefined {
  const q = world.query({
    read: [camC.Camera],
    optional: [comp.CameraView, Transform, GlobalTransform],
  });
  if (!q.ok) return undefined;
  const target = cameraEntity ?? (getActiveCamera(world)?.entity as EntityHandle | undefined);
  const read = world[worldRead];
  let [picked, fallback] = [
    undefined as KernelLodCameraParams | undefined,
    undefined as KernelLodCameraParams | undefined,
  ];
  q.value.forEach((row) => {
    if (picked) return;
    const entity = row.entity;
    const offscreen = read.getFieldValue(entity, camC.Camera, 'target');
    if (
      cameraEntity === undefined &&
      !offscreen &&
      read.getFieldValue(entity, comp.CameraView, 'enabled') === 0
    )
      return;
    const isMatch = target !== undefined ? entity === target : !offscreen;
    if (!isMatch && (cameraEntity !== undefined || fallback !== undefined)) return;
    const cw = resolveEntityWorldMatrix(
      world,
      row.entity,
      row.get(GlobalTransform),
      row.get(Transform),
    );
    const ortho =
      read.getFieldValue(entity, camC.Camera, 'projection') === camC.CAMERA_PROJECTION_ORTHOGRAPHIC;
    const fov = read.getFieldValue(entity, camC.Camera, 'fov') ?? 0;
    const top = read.getFieldValue(entity, camC.Camera, 'top') ?? 1;
    const bottom = read.getFieldValue(entity, camC.Camera, 'bottom') ?? -1;
    const built: KernelLodCameraParams = {
      posX: cw[12] as number,
      posY: cw[13] as number,
      posZ: cw[14] as number,
      projection: ortho ? 'orthographic' : 'perspective',
      fov: fov > 0 ? fov : (60 * Math.PI) / 180,
      orthoHeight: Math.abs(top - bottom),
    };
    if (isMatch) picked = built;
    else fallback = built;
  });
  return picked ?? fallback;
}
