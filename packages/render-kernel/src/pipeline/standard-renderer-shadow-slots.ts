// Shadow slot layout, cascade/spot/point matrix computation, and shadow clip UBO packing
// for StandardRendererPasses.

import {
  computeCascadeSplitBounds,
  computePointShadowFaceMatricesReverseZ,
  computeSingleCascadeMatrix,
  computeTexelSnappedCascades,
  type createCsmRetainedState,
  type createTexelSnappedCsmScratch,
  extractCameraFrustumRays,
  isDirectionalShadowCaster,
  isVirtualShadowMapOptionEnabled,
  type KernelStandardCameraInput,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  type KernelStandardPointShadowState,
  type KernelStandardSpotShadowState,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
} from '@forgeax/engine-shader/kernel-frame';
import {
  computeLocalPerspectiveShadowMatrix,
  isLocalPerspectiveShadowCaster,
  isSecondaryDirectionalShadowCaster,
  writePointShadowFaceSlots,
} from './standard-renderer-helpers.js';
import {
  computeShadowAtlasLayout,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
  resolveEffectiveShadowTileDim,
  type ShadowAtlasLayout,
} from './standard-renderer-resources.js';

export interface StandardShadowSlotScratch {
  readonly host: {
    readonly shadowMapSize: number;
    readonly supportsScene4Bgl: boolean;
  };
  readonly cascadeVps: readonly Float32Array[];
  readonly cascadeCullVps: readonly Float32Array[];
  readonly cascadeCamPositions: readonly [number, number, number][];
  readonly cascadeLayerMasks: Uint32Array;
  readonly cascadeViewUboF32: readonly Float32Array[];
  readonly csmRetained: ReturnType<typeof createCsmRetainedState>;
  readonly csmScratch: ReturnType<typeof createTexelSnappedCsmScratch>;
  readonly invViewProjScratch: Float32Array<ArrayBuffer>;
  readonly shadowViewScratch: Float32Array<ArrayBuffer>;
  readonly shadowOrthoScratch: Float32Array<ArrayBuffer>;
}

export interface StandardShadowSlotPlan {
  readonly dirIdx: number;
  readonly dirCascadeCount: number;
  readonly csmSlotCount: number;
  readonly totalSlots: number;
  readonly atlas: ShadowAtlasLayout;
  readonly spotShadows: readonly KernelStandardSpotShadowState[];
  readonly pointShadows: readonly KernelStandardPointShadowState[];
  readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
  readonly clipSig?: string | undefined;
}

function computeCascadeShadowMatrices(
  scratch: StandardShadowSlotScratch,
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput | undefined,
  tileDim: number,
): number {
  if (!light) return 0;
  const cascadeCount = Math.max(1, Math.min(4, light.cascadeCount ?? 1));
  const rawDir = light.direction ?? [-0.5, -1.0, -0.3];
  const len = Math.hypot(rawDir[0], rawDir[1], rawDir[2]);
  const dx = len > 1e-5 ? rawDir[0] / len : 0;
  const dy = len > 1e-5 ? rawDir[1] / len : -1;
  const dz = len > 1e-5 ? rawDir[2] / len : 0;
  const hasExplicitVp =
    light.shadowViewProj !== undefined ||
    (light.shadowCascadeVps !== undefined && light.shadowCascadeVps.length > 0);
  if (
    !hasExplicitVp &&
    computeTexelSnappedCascades(
      camera,
      light,
      dx,
      dy,
      dz,
      tileDim,
      cascadeCount,
      scratch.cascadeVps,
      scratch.cascadeCullVps,
      scratch.cascadeCamPositions,
      scratch.cascadeLayerMasks,
      scratch.cascadeViewUboF32,
      scratch.csmRetained,
      scratch.csmScratch,
    )
  ) {
    return cascadeCount;
  }
  const dir: readonly [number, number, number] = [dx, dy, dz];
  const target = light.shadowTarget ?? [0, 0, 0];
  const baseDist = Math.max(2, light.shadowDistance ?? 24);
  const up: readonly [number, number, number] = Math.abs(dir[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const frustumRays =
    light.shadowTarget === undefined || cascadeCount > 1
      ? extractCameraFrustumRays(camera.viewProj, scratch.invViewProjScratch, camera.position)
      : undefined;
  const splits = computeCascadeSplitBounds(cascadeCount, baseDist, light.splitLambda);

  for (let c = 0; c < cascadeCount; c++) {
    scratch.cascadeLayerMasks[c] =
      (light.shadowCascadeLayerMasks?.[c] ?? light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const vpOut = computeSingleCascadeMatrix(
      c,
      cascadeCount,
      light,
      dir,
      up,
      target,
      baseDist,
      scratch.host.shadowMapSize,
      frustumRays,
      splits,
      scratch.shadowViewScratch,
      scratch.shadowOrthoScratch,
      scratch.cascadeVps[c] as Float32Array,
      scratch.cascadeCamPositions[c] as [number, number, number],
    );
    const cUbo = scratch.cascadeViewUboF32[c] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
    cUbo.fill(0, 32, 40);
    (scratch.cascadeCullVps[c] as Float32Array).set(vpOut, 0);
  }
  return cascadeCount;
}

function computeSpotOrPointShadowMatrix(
  scratch: StandardShadowSlotScratch,
  slot: number,
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput,
): void {
  scratch.cascadeLayerMasks[slot] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
  const vpOut = scratch.cascadeVps[slot] as Float32Array;
  const pos = light.position ?? [0, 5, 0];
  const camPos = scratch.cascadeCamPositions[slot] as [number, number, number];
  camPos[0] = pos[0];
  camPos[1] = pos[1];
  camPos[2] = pos[2];
  if (light.shadowViewProj !== undefined) {
    vpOut.set(light.shadowViewProj.subarray(0, 16), 0);
  } else {
    const dir = light.direction ?? [0, -1, 0];
    const dLen = Math.hypot(dir[0], dir[1], dir[2]);
    const dx = dLen > 1e-5 ? dir[0] / dLen : 0;
    const dy = dLen > 1e-5 ? dir[1] / dLen : -1;
    const dz = dLen > 1e-5 ? dir[2] / dLen : 0;
    const target: readonly [number, number, number] = light.shadowTarget ?? [
      pos[0] + dx,
      pos[1] + dy,
      pos[2] + dz,
    ];
    const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
    if (light.kind === 'directional') {
      const baseDist = Math.max(2, light.shadowDistance ?? 24);
      const halfExtent = baseDist * 0.5;
      camPos[0] = target[0] - dx * baseDist;
      camPos[1] = target[1] - dy * baseDist;
      camPos[2] = target[2] - dz * baseDist;
      kernelMat4OrthoReverseZ(
        -halfExtent,
        halfExtent,
        -halfExtent,
        halfExtent,
        0.5,
        baseDist * 2.5,
        scratch.shadowOrthoScratch,
      );
      kernelMat4LookAt(camPos, target, up, scratch.shadowViewScratch);
      kernelMat4Multiply(scratch.shadowOrthoScratch, scratch.shadowViewScratch, vpOut);
    } else {
      computeLocalPerspectiveShadowMatrix(
        light,
        pos,
        [dx, dy, dz],
        vpOut,
        scratch.shadowViewScratch,
        scratch.shadowOrthoScratch,
      );
    }
  }
  const cUbo = scratch.cascadeViewUboF32[slot] as Float32Array;
  cUbo.set(camera.viewProj, 0);
  cUbo.set(vpOut, 16);
  cUbo.fill(0, 32, 40);
  (scratch.cascadeCullVps[slot] as Float32Array).set(vpOut, 0);
}

function computePointShadowFaces(
  scratch: StandardShadowSlotScratch,
  baseSlot: number,
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput,
): {
  readonly near: number;
  readonly far: number;
  readonly pos: readonly [number, number, number];
} {
  const pos = light.position ?? [0, 2, 0];
  const far = Math.max(
    1,
    light.shadowDistance ?? (light.range !== undefined && light.range < 1e7 ? light.range : 30),
  );
  const near = Math.max(0.05, Math.min(far * 0.5, light.shadowNear ?? 0.1));
  const faceVps: Float32Array[] = [];
  for (let f = 0; f < 6; f++) faceVps.push(scratch.cascadeVps[baseSlot + f] as Float32Array);
  computePointShadowFaceMatricesReverseZ(
    pos,
    near,
    far,
    faceVps,
    scratch.shadowViewScratch,
    scratch.shadowOrthoScratch,
  );
  writePointShadowFaceSlots(
    baseSlot,
    light.shadowLayerMask ?? 0xffff_ffff,
    pos,
    camera.viewProj,
    scratch.cascadeLayerMasks,
    scratch.cascadeVps,
    scratch.cascadeCamPositions,
    scratch.cascadeViewUboF32,
    scratch.cascadeCullVps,
  );
  return { near, far, pos };
}

const EMPTY_SPOT_SHADOWS: readonly KernelStandardSpotShadowState[] = Object.freeze([]);
const EMPTY_POINT_SHADOWS: readonly KernelStandardPointShadowState[] = Object.freeze([]);
const EMPTY_SPOT_SHADOW_SLOTS: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']> =
  Object.freeze([]);

function computeSpotShadowSlots(
  scratch: StandardShadowSlotScratch,
  camera: KernelStandardCameraInput,
  lights: readonly KernelStandardLightInput[],
  startSlot: number,
  dirIdx: number,
  virtual: boolean,
): {
  readonly dirSlotCount: number;
  readonly nextSlot: number;
  readonly spotShadows: readonly KernelStandardSpotShadowState[];
  readonly spotShadowSlots: NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>;
} {
  let nonPointSlots = startSlot;
  let spotShadowSlots:
    | NonNullable<KernelStandardPipelineFrame['spotShadowSlots']>[number][]
    | undefined;
  for (let i = 0; !virtual && i < lights.length && nonPointSlots < 4; i++) {
    const l = lights[i] as KernelStandardLightInput;
    if (!isSecondaryDirectionalShadowCaster(l, i, dirIdx)) continue;
    const slot =
      l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
        ? l.cascadeCount - 1
        : nonPointSlots;
    if (slot >= startSlot && slot < 4) {
      computeSpotOrPointShadowMatrix(scratch, slot, camera, l);
      if (slot + 1 > nonPointSlots) nonPointSlots = slot + 1;
    }
  }
  const dirSlotCount = nonPointSlots;
  let spotShadows: KernelStandardSpotShadowState[] | undefined;
  for (
    let i = 0;
    i < lights.length &&
    (spotShadows?.length ?? 0) < MAX_SPOT_SHADOW_SLOTS &&
    nonPointSlots < MAX_SHADOW_SLOTS;
    i++
  ) {
    const l = lights[i] as KernelStandardLightInput;
    if (!isLocalPerspectiveShadowCaster(l)) continue;
    spotShadows ??= [];
    spotShadowSlots ??= [];
    const localSlot = spotShadows.length;
    const atlasSlot = nonPointSlots;
    computeSpotOrPointShadowMatrix(scratch, atlasSlot, camera, l);
    spotShadows.push({ lightIndex: i, localSlot, atlasSlot });
    spotShadowSlots.push({
      lightIndex: i,
      slot: atlasSlot,
      volumetricShadowEntity: l.volumetricShadowEntity,
    });
    nonPointSlots += 1;
  }
  return {
    dirSlotCount,
    nextSlot: nonPointSlots,
    spotShadows: spotShadows ?? EMPTY_SPOT_SHADOWS,
    spotShadowSlots: spotShadowSlots ?? EMPTY_SPOT_SHADOW_SLOTS,
  };
}

function computePointShadowSlots(
  scratch: StandardShadowSlotScratch,
  camera: KernelStandardCameraInput,
  lights: readonly KernelStandardLightInput[],
  startSlot: number,
) {
  let totalSlots = startSlot;
  let pointShadows: KernelStandardPointShadowState[] | undefined;
  for (let i = 0; i < lights.length && totalSlots + 6 <= MAX_SHADOW_SLOTS; i++) {
    const l = lights[i] as KernelStandardLightInput;
    if (l.castShadow !== true || l.kind !== 'point' || l.intensity <= 0) continue;
    pointShadows ??= [];
    const baseSlot = totalSlots;
    const { near, far, pos } = computePointShadowFaces(scratch, baseSlot, camera, l);
    const volumetricShadowEntity = l.volumetricShadowEntity;
    pointShadows.push({
      lightIndex: i,
      baseSlot,
      position: pos,
      near,
      far,
      volumetricShadowEntity,
    });
    totalSlots += 6;
  }
  return { totalSlots, pointShadows: pointShadows ?? EMPTY_POINT_SHADOWS };
}

function writeShadowSlotClipUniforms(
  cascadeViewUboF32: readonly Float32Array[],
  camera: KernelStandardCameraInput,
  totalSlots: number,
  elapsedSeconds: number | undefined,
): string {
  const hasShadowClip =
    camera.clipShadows !== false &&
    (camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined);
  const cp0 = hasShadowClip ? camera.clippingPlane : undefined;
  const cp1 = hasShadowClip ? camera.clippingPlane1 : undefined;
  const clipSig = hasShadowClip
    ? `${cp0?.join(',') ?? ''}|${cp1?.join(',') ?? ''}|${camera.clipIntersection === true ? 1 : 0}`
    : '';
  const slotCount = Math.min(MAX_SHADOW_SLOTS, totalSlots);
  const shadowElapsed = Number.isFinite(elapsedSeconds) ? (elapsedSeconds as number) : 0;
  for (let s = 0; s < slotCount; s++) {
    const cUbo = cascadeViewUboF32[s];
    if (cUbo === undefined || cUbo.length < 56) continue;
    cUbo[39] = shadowElapsed;
    if (cp0 !== undefined) {
      cUbo[40] = cp0[0];
      cUbo[41] = cp0[1];
      cUbo[42] = cp0[2];
      cUbo[43] = cp0[3];
    } else {
      cUbo.fill(0, 40, 44);
    }
    if (cp1 !== undefined) {
      cUbo[44] = cp1[0];
      cUbo[45] = cp1[1];
      cUbo[46] = cp1[2];
      cUbo[47] = cp1[3];
    } else {
      cUbo.fill(0, 44, 48);
    }
    cUbo[48] = hasShadowClip ? 1.0 : 0.0;
    cUbo[49] = camera.clipIntersection === true ? 1.0 : 0.0;
    cUbo[50] = 0.0;
    cUbo[51] = 0.0;
    // Shadow projections consume the same translated scene rows as the primary view.
    cUbo[52] = camera.preViewTranslation?.[0] ?? 0;
    cUbo[53] = camera.preViewTranslation?.[1] ?? 0;
    cUbo[54] = camera.preViewTranslation?.[2] ?? 0;
    cUbo[55] = 0;
  }
  return clipSig;
}

export function computeStandardShadowSlots(
  scratch: StandardShadowSlotScratch,
  camera: KernelStandardCameraInput,
  lights: readonly KernelStandardLightInput[],
  elapsedSeconds?: number | undefined,
  virtualShadowMap?: KernelStandardFrameInput['virtualShadowMap'],
): StandardShadowSlotPlan {
  // VSM needs a directional light ID, but no cascade slots. Local lights keep their own arrays.
  const virtual = isVirtualShadowMapOptionEnabled(virtualShadowMap);
  const dirIdx = lights.findIndex(isDirectionalShadowCaster);
  const hasAnyPointShadow =
    scratch.host.supportsScene4Bgl &&
    lights.some((l) => l.kind === 'point' && l.castShadow === true && l.intensity > 0);
  const effectiveTileDim = resolveEffectiveShadowTileDim(
    lights,
    scratch.host.shadowMapSize,
    hasAnyPointShadow,
    scratch.host.supportsScene4Bgl,
  );
  const dirCascadeCount = computeCascadeShadowMatrices(
    scratch,
    camera,
    virtual ? undefined : lights[dirIdx],
    hasAnyPointShadow ? Math.min(effectiveTileDim, 512) : effectiveTileDim,
  );
  const spotRes = computeSpotShadowSlots(scratch, camera, lights, dirCascadeCount, dirIdx, virtual);
  if (!scratch.host.supportsScene4Bgl) {
    const totalSlots = Math.min(4, spotRes.nextSlot);
    let spotShadowSlots = spotRes.spotShadowSlots;
    if (spotShadowSlots.length > 0) {
      let needsFilter = false;
      for (let i = 0; i < spotShadowSlots.length; i++) {
        if ((spotShadowSlots[i]?.slot ?? 0) >= 4) {
          needsFilter = true;
          break;
        }
      }
      if (needsFilter) spotShadowSlots = spotShadowSlots.filter((entry) => entry.slot < 4);
    }
    let spotShadows = spotRes.spotShadows;
    if (spotShadows.length > 0) {
      let needsFilter = false;
      for (let i = 0; i < spotShadows.length; i++) {
        if ((spotShadows[i]?.atlasSlot ?? 0) >= 4) {
          needsFilter = true;
          break;
        }
      }
      if (needsFilter) spotShadows = spotShadows.filter((entry) => entry.atlasSlot < 4);
    }
    return {
      dirIdx,
      dirCascadeCount,
      csmSlotCount: Math.min(4, spotRes.dirSlotCount),
      totalSlots,
      atlas: computeShadowAtlasLayout(Math.max(1, totalSlots), false, effectiveTileDim),
      spotShadows,
      pointShadows: EMPTY_POINT_SHADOWS,
      spotShadowSlots,
    };
  }
  const { totalSlots, pointShadows } = computePointShadowSlots(
    scratch,
    camera,
    lights,
    spotRes.nextSlot,
  );
  const atlas = computeShadowAtlasLayout(
    Math.max(1, totalSlots),
    pointShadows.length > 0,
    effectiveTileDim,
  );
  const clipSig = writeShadowSlotClipUniforms(
    scratch.cascadeViewUboF32,
    camera,
    totalSlots,
    elapsedSeconds,
  );
  return {
    dirIdx,
    dirCascadeCount,
    csmSlotCount: spotRes.dirSlotCount,
    totalSlots,
    atlas,
    spotShadows: spotRes.spotShadows,
    pointShadows,
    spotShadowSlots: spotRes.spotShadowSlots,
    clipSig,
  };
}
