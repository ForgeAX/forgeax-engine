// Rotation-invariant, texel/page-snapped Cascaded Shadow Map (CSM) fitting and Spot/Point
// shadow projection helpers for Reverse-Z WebGPU [1, 0] depth (near -> 1.0, far -> 0.0).
// Mirrors pre-deletion `9f09ae2490~1:packages/render/src/{render-system-extract,shadow-frustum,capture/cube-views}.ts`
// PSSM splits, bounding-sphere slice fitting, 16-page texel snapping, 5-plane directional culling,
// and retained cascade hysteresis so camera motion produces zero shadow shimmer.

import type {
  KernelStandardCameraLike as KernelStandardCameraInput,
  KernelStandardLightLike as KernelStandardLightInput,
} from './camera-light-types.js';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
} from './math.js';

const DIRECTIONAL_SHADOW_PAGES = 16;

/** WebGPU cubemap face basis `[+X, -X, +Y, -Y, +Z, -Z]` matching `9f09ae2490~1:capture/cube-views.ts`. */
export const POINT_SHADOW_CUBE_FACES: readonly {
  readonly direction: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}[] = [
  { direction: [1, 0, 0], up: [0, 1, 0] },
  { direction: [-1, 0, 0], up: [0, 1, 0] },
  { direction: [0, 1, 0], up: [0, 0, -1] },
  { direction: [0, -1, 0], up: [0, 0, 1] },
  { direction: [0, 0, 1], up: [0, 1, 0] },
  { direction: [0, 0, -1], up: [0, 1, 0] },
];

export interface CsmSliceSphere {
  cx: number;
  cy: number;
  cz: number;
  radius: number;
}

export interface CsmRetainedState {
  validCount: number;
  lightDirX: number;
  lightDirY: number;
  lightDirZ: number;
  tileDim: number;
  readonly matrices: readonly Float32Array[];
  readonly worldUnitsPerTexel: Float32Array;
  readonly lightDepthSpan: Float32Array;
}

export function createCsmRetainedState(): CsmRetainedState {
  return {
    validCount: 0,
    lightDirX: 0,
    lightDirY: 0,
    lightDirZ: 0,
    tileDim: 0,
    matrices: [
      new Float32Array(16),
      new Float32Array(16),
      new Float32Array(16),
      new Float32Array(16),
    ],
    worldUnitsPerTexel: new Float32Array(4),
    lightDepthSpan: new Float32Array(4),
  };
}

export function computePssmSplits(
  near: number,
  far: number,
  lambda: number,
  cascadeCount: number,
  outSplits: Float32Array,
): void {
  const n = Math.max(1e-5, near);
  const f = Math.max(n * 1.01, far);
  const lam = Math.max(0, Math.min(1, lambda));
  const count = Math.max(1, Math.min(4, cascadeCount | 0));
  for (let i = 0; i < count; i++) {
    const frac = (i + 1) / count;
    const logSplit = n * (f / n) ** frac;
    const uniSplit = n + frac * (f - n);
    outSplits[i] = lam * logSplit + (1 - lam) * uniSplit;
  }
  for (let i = count; i < 4; i++) {
    outSplits[i] = f;
  }
}

const ORIGIN3: readonly [number, number, number] = Object.freeze([0, 0, 0]);
const UP_Y: readonly [number, number, number] = Object.freeze([0, 1, 0]);
const UP_Z: readonly [number, number, number] = Object.freeze([0, 0, 1]);

function extractCameraBasisInto(
  camera: KernelStandardCameraInput,
  scratch: TexelSnappedCsmScratch,
): boolean {
  if (camera.view === undefined || camera.view.length < 16) {
    return false;
  }
  const invViewScratch = scratch.invView;
  kernelMat4Invert(camera.view, invViewScratch);
  const fx = -(invViewScratch[8] ?? 0);
  const fy = -(invViewScratch[9] ?? 0);
  const fz = -(invViewScratch[10] ?? -1);
  const fl = vec3Len(fx, fy, fz);
  if (fl < 1e-5) return false;
  const basis = scratch.cameraBasis;
  if (basis !== undefined) {
    basis[0] = invViewScratch[12] ?? camera.position[0];
    basis[1] = invViewScratch[13] ?? camera.position[1];
    basis[2] = invViewScratch[14] ?? camera.position[2];
    basis[3] = fx / fl;
    basis[4] = fy / fl;
    basis[5] = fz / fl;
  }
  return true;
}

function computeSliceSphere(
  ox: number,
  oy: number,
  oz: number,
  fx: number,
  fy: number,
  fz: number,
  camera: KernelStandardCameraInput,
  near: number,
  far: number,
  out: CsmSliceSphere,
): void {
  if (camera.projection === 'orthographic') {
    const halfW = Math.max(0.1, camera.orthoHalfWidth ?? 10);
    const halfH = Math.max(0.1, camera.orthoHalfHeight ?? 10);
    const depth = 0.5 * (near + far);
    out.cx = ox + fx * depth;
    out.cy = oy + fy * depth;
    out.cz = oz + fz * depth;
    out.radius = vec3Len(halfW, halfH, 0.5 * (far - near));
    return;
  }
  const fov = camera.fov !== undefined && camera.fov > 0.05 ? camera.fov : (60 * Math.PI) / 180;
  const aspect = camera.aspect !== undefined && camera.aspect > 0.05 ? camera.aspect : 16 / 9;
  const tanY = Math.tan(fov * 0.5);
  const tanX = tanY * aspect;
  const slope = tanX * tanX + tanY * tanY;
  const depth = Math.min(far, 0.5 * (near + far) * (1 + slope));
  const dz = far - depth;
  out.cx = ox + fx * depth;
  out.cy = oy + fy * depth;
  out.cz = oz + fz * depth;
  out.radius = Math.sqrt(dz * dz + far * far * slope);
}

function readMat(m: Float32Array, index: number, fallback = 0): number {
  return m[index] ?? fallback;
}

function resolveCascadeSlotLayerMask(
  light: KernelStandardLightInput,
  cascadeIdx: number,
  defaultMask: number,
): number {
  return (light.shadowCascadeLayerMasks?.[cascadeIdx] ?? defaultMask) >>> 0;
}

function linearRowsMatch(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 12; i++) {
    if (Math.abs(readMat(a, i) - readMat(b, i)) > 1e-5) {
      return false;
    }
  }
  return true;
}

function vec3Len(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

function copyMat4Into(dst: Float32Array, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[i] = src[i] as number;
}

function retainedCascadeCovers(
  prevVp: Float32Array,
  candVp: Float32Array,
  sphere: CsmSliceSphere,
  tileDim: number,
  casterReach: number,
): boolean {
  if (!linearRowsMatch(prevVp, candVp)) {
    return false;
  }
  const sx = vec3Len(readMat(prevVp, 0), readMat(prevVp, 4), readMat(prevVp, 8));
  const sy = vec3Len(readMat(prevVp, 1), readMat(prevVp, 5), readMat(prevVp, 9));
  const sz = vec3Len(readMat(prevVp, 2), readMat(prevVp, 6), readMat(prevVp, 10));
  const cx =
    readMat(prevVp, 0) * sphere.cx +
    readMat(prevVp, 4) * sphere.cy +
    readMat(prevVp, 8) * sphere.cz +
    readMat(prevVp, 12);
  const cy =
    readMat(prevVp, 1) * sphere.cx +
    readMat(prevVp, 5) * sphere.cy +
    readMat(prevVp, 9) * sphere.cz +
    readMat(prevVp, 13);
  const cz =
    readMat(prevVp, 2) * sphere.cx +
    readMat(prevVp, 6) * sphere.cy +
    readMat(prevVp, 10) * sphere.cz +
    readMat(prevVp, 14);
  const guard = 1 - 6 / Math.max(tileDim, 16);
  const rx = sphere.radius * sx;
  const ry = sphere.radius * sy;
  const rz = sphere.radius * sz;
  const reachZ = casterReach * sz;
  // Reverse-Z ortho: near (upstream +casterReach) -> 1.0, far (downstream) -> 0.0.
  return (
    Math.abs(cx) + rx <= guard &&
    Math.abs(cy) + ry <= guard &&
    cz - rz >= 0.002 &&
    cz + rz + reachZ <= 0.998
  );
}

function fitSnappedCascadeMatrix(
  c: number,
  lv: Float32Array,
  dx: number,
  dy: number,
  dz: number,
  mapSize: number,
  pageTexels: number,
  usableTexels: number,
  sameLight: boolean,
  retained: CsmRetainedState,
  scratch: TexelSnappedCsmScratch,
  vpOut: Float32Array,
  cullVpOut: Float32Array,
  camPos: [number, number, number],
): void {
  const sp = scratch.sliceSphere;
  const lx = readMat(lv, 0, 1) * sp.cx + readMat(lv, 4) * sp.cy + readMat(lv, 8) * sp.cz;
  const ly = readMat(lv, 1) * sp.cx + readMat(lv, 5, 1) * sp.cy + readMat(lv, 9) * sp.cz;
  const lz = readMat(lv, 2) * sp.cx + readMat(lv, 6) * sp.cy + readMat(lv, 10, 1) * sp.cz;

  const texel = (2 * sp.radius) / usableTexels;
  const page = pageTexels * texel;
  const snappedX = Math.round(lx / page) * page;
  const snappedY = Math.round(ly / page) * page;
  const snappedZ = Math.round(lz / page) * page;
  const half = sp.radius + page;
  const casterReach = 2 * scratch.fullSphere.radius;
  const minZ = snappedZ - half;
  const nearZ = snappedZ + half + casterReach;

  // Reverse-Z WebGPU [1, 0] ortho: z_view = +nearZ -> ndc_z = 1.0, z_view = +minZ -> ndc_z = 0.0.
  kernelMat4OrthoReverseZ(
    snappedX - half,
    snappedX + half,
    snappedY - half,
    snappedY + half,
    -nearZ,
    -minZ,
    scratch.ortho,
  );
  kernelMat4Multiply(scratch.ortho, lv, scratch.candidateVp);

  const retMat = retained.matrices[c] as Float32Array;
  const useRetained =
    sameLight && retainedCascadeCovers(retMat, scratch.candidateVp, sp, mapSize, casterReach);
  if (useRetained) {
    vpOut.set(retMat, 0);
  } else {
    vpOut.set(scratch.candidateVp, 0);
    retMat.set(scratch.candidateVp, 0);
    retained.worldUnitsPerTexel[c] = (2 * half) / mapSize;
    retained.lightDepthSpan[c] = Math.max(1e-5, nearZ - minZ);
  }

  // Five-plane directional shadow cull matrix: shares exact L/R/T/B/Far planes with vpOut
  // while extending the Reverse-Z near plane far upstream so distant blockers are never culled
  // (the caster vertex shader clamps z > 1.0 onto the Reverse-Z near plane via pancaking).
  const upstreamPad = Math.max(1e5, 1000 * scratch.fullSphere.radius);
  if (useRetained) {
    // Recompute light-view bounds from retained Reverse-Z matrix (m10 = 1/dSpan, m14 = farV/dSpan).
    const sx = vec3Len(readMat(vpOut, 0), readMat(vpOut, 4), readMat(vpOut, 8));
    const sy = vec3Len(readMat(vpOut, 1), readMat(vpOut, 5), readMat(vpOut, 9));
    const sz = vec3Len(readMat(vpOut, 2), readMat(vpOut, 6), readMat(vpOut, 10));
    const hW = sx > 1e-6 ? 1 / sx : half;
    const hH = sy > 1e-6 ? 1 / sy : half;
    const cX = -readMat(vpOut, 12) * hW;
    const cY = -readMat(vpOut, 13) * hH;
    const dSpan = sz > 1e-6 ? 1 / sz : Math.max(1e-5, nearZ - minZ);
    const farV = readMat(vpOut, 14) * dSpan; // = -minZ
    const nearV = farV - dSpan; // = -nearZ
    kernelMat4OrthoReverseZ(
      cX - hW,
      cX + hW,
      cY - hH,
      cY + hH,
      nearV - upstreamPad,
      farV,
      scratch.ortho,
    );
  } else {
    kernelMat4OrthoReverseZ(
      snappedX - half,
      snappedX + half,
      snappedY - half,
      snappedY + half,
      -(nearZ + upstreamPad),
      -minZ,
      scratch.ortho,
    );
  }
  kernelMat4Multiply(scratch.ortho, lv, cullVpOut);

  camPos[0] = sp.cx - dx * (half + casterReach);
  camPos[1] = sp.cy - dy * (half + casterReach);
  camPos[2] = sp.cz - dz * (half + casterReach);
}

function isSameRetainedLight(
  retained: CsmRetainedState,
  cascadeCount: number,
  mapSize: number,
  dx: number,
  dy: number,
  dz: number,
): boolean {
  return (
    retained.validCount === cascadeCount &&
    retained.tileDim === mapSize &&
    Math.abs(retained.lightDirX - dx) < 1e-5 &&
    Math.abs(retained.lightDirY - dy) < 1e-5 &&
    Math.abs(retained.lightDirZ - dz) < 1e-5
  );
}

export interface TexelSnappedCsmScratch {
  readonly invView: Float32Array;
  readonly lightView: Float32Array;
  readonly ortho: Float32Array;
  readonly candidateVp: Float32Array;
  readonly splits: Float32Array;
  readonly sliceSphere: CsmSliceSphere;
  readonly fullSphere: CsmSliceSphere;
  readonly cameraBasis?: Float64Array;
  readonly lightTarget?: [number, number, number];
}

export function createTexelSnappedCsmScratch(): TexelSnappedCsmScratch {
  return {
    invView: new Float32Array(16),
    lightView: new Float32Array(16),
    ortho: new Float32Array(16),
    candidateVp: new Float32Array(16),
    splits: new Float32Array(4),
    sliceSphere: { cx: 0, cy: 0, cz: 0, radius: 1 },
    fullSphere: { cx: 0, cy: 0, cz: 0, radius: 1 },
    cameraBasis: new Float64Array(6),
    lightTarget: [0, 0, 0],
  };
}

/**
 * Computes texel/page-snapped cascade shadow VP matrices in Reverse-Z WebGPU `[1, 0]` depth.
 * Returns `true` when camera-fitted texel-snapped cascades were written, or `false` if the
 * caller should fall back to target-centered orthographic cascades (no camera view matrix).
 */
function resolveCameraBasis(
  camera: KernelStandardCameraInput,
  scratch: TexelSnappedCsmScratch,
): Float64Array | null {
  if (!extractCameraBasisInto(camera, scratch)) return null;
  const basis = scratch.cameraBasis;
  if (basis !== undefined) return basis;
  const inv = scratch.invView;
  let fx = -(inv[8] ?? 0);
  let fy = -(inv[9] ?? 0);
  let fz = -(inv[10] ?? -1);
  const fl = vec3Len(fx, fy, fz);
  fx /= fl;
  fy /= fl;
  fz /= fl;
  return new Float64Array([
    inv[12] ?? camera.position[0],
    inv[13] ?? camera.position[1],
    inv[14] ?? camera.position[2],
    fx,
    fy,
    fz,
  ]);
}

function updateCascadeLightView(
  dx: number,
  dy: number,
  dz: number,
  scratch: TexelSnappedCsmScratch,
): Float32Array {
  const up = Math.abs(dy) > 0.95 ? UP_Z : UP_Y;
  const target = scratch.lightTarget;
  if (target !== undefined) {
    target[0] = dx;
    target[1] = dy;
    target[2] = dz;
    kernelMat4LookAt(ORIGIN3, target, up, scratch.lightView);
  } else {
    kernelMat4LookAt(ORIGIN3, [dx, dy, dz], up, scratch.lightView);
  }
  return scratch.lightView;
}

export function computeTexelSnappedCascades(
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput,
  dx: number,
  dy: number,
  dz: number,
  tileDim: number,
  cascadeCount: number,
  cascadeVps: readonly Float32Array[],
  cascadeCullVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  cascadeLayerMasks: Uint32Array,
  cascadeViewUboF32: readonly Float32Array[],
  retained: CsmRetainedState,
  scratch: TexelSnappedCsmScratch,
): boolean {
  const basis = resolveCameraBasis(camera, scratch);
  if (basis === null) return false;
  const ox = basis[0] as number;
  const oy = basis[1] as number;
  const oz = basis[2] as number;
  const fx = basis[3] as number;
  const fy = basis[4] as number;
  const fz = basis[5] as number;

  const camNear = Math.max(1e-5, camera.near ?? 0.05);
  const camFar = Math.max(camNear * 1.01, camera.far ?? 1000);
  const sNear = Math.max(camNear, light.shadowNear ?? camNear);
  const sFar = Math.min(Math.max(sNear * 1.01, light.shadowDistance ?? 40), camFar);
  const splitLambda = light.splitLambda ?? 0.5;
  const cascadeBlend = Math.max(0, Math.min(0.5, light.cascadeBlend ?? 0.2));

  computePssmSplits(sNear, sFar, splitLambda, cascadeCount, scratch.splits);
  computeSliceSphere(ox, oy, oz, fx, fy, fz, camera, sNear, sFar, scratch.fullSphere);

  const lv = updateCascadeLightView(dx, dy, dz, scratch);

  const mapSize = Math.max(64, tileDim | 0);
  const pageTexels =
    mapSize >= DIRECTIONAL_SHADOW_PAGES
      ? Math.floor(mapSize / DIRECTIONAL_SHADOW_PAGES)
      : mapSize / DIRECTIONAL_SHADOW_PAGES;
  const usableTexels = Math.max(1, mapSize - 2 * pageTexels);

  const sameLight = isSameRetainedLight(retained, cascadeCount, mapSize, dx, dy, dz);
  const layerMask = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;

  for (let c = 0; c < cascadeCount; c++) {
    cascadeLayerMasks[c] = resolveCascadeSlotLayerMask(light, c, layerMask);
    const vpOut = cascadeVps[c] as Float32Array;
    const cullVpOut = cascadeCullVps[c] as Float32Array;
    if (c === 0 && light.shadowViewProj !== undefined) {
      copyMat4Into(vpOut, light.shadowViewProj);
      cullVpOut.set(vpOut, 0);
    } else {
      const prevSplit = readMat(scratch.splits, c - 1, sNear);
      const cNear = c === 0 ? sNear : Math.max(sNear, prevSplit * (1 - cascadeBlend));
      const cFar = readMat(scratch.splits, c, sFar);
      computeSliceSphere(ox, oy, oz, fx, fy, fz, camera, cNear, cFar, scratch.sliceSphere);
      fitSnappedCascadeMatrix(
        c,
        lv,
        dx,
        dy,
        dz,
        mapSize,
        pageTexels,
        usableTexels,
        sameLight,
        retained,
        scratch,
        vpOut,
        cullVpOut,
        cascadeCamPositions[c] as [number, number, number],
      );
    }

    const cUbo = cascadeViewUboF32[c] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
    cUbo[32] = retained.worldUnitsPerTexel[c] ?? 0;
    cUbo[33] = retained.lightDepthSpan[c] ?? 1;
    cUbo[34] = c === 0 && light.shadowViewProj !== undefined ? 0 : 1;
    cUbo[35] = light.shadowBiasMode === 'constant' ? 1 : 0;
    cUbo[36] = -dx;
    cUbo[37] = -dy;
    cUbo[38] = -dz;
    cUbo[39] = 0;
  }

  retained.validCount = cascadeCount;
  retained.lightDirX = dx;
  retained.lightDirY = dy;
  retained.lightDirZ = dz;
  retained.tileDim = mapSize;
  return true;
}

export function computeFallbackTargetCascades(
  camera: KernelStandardCameraInput,
  light: KernelStandardLightInput,
  dx: number,
  dy: number,
  dz: number,
  cascadeCount: number,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  cascadeLayerMasks: Uint32Array,
  cascadeViewUboF32: readonly Float32Array[],
  orthoScratch: Float32Array,
  viewScratch: Float32Array,
  tileDim?: number,
): void {
  const target = light.shadowTarget ?? [0, 0, 0];
  const baseDist = Math.max(2, light.shadowDistance ?? 24);
  const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const mapSize = Math.max(64, (tileDim ?? light.shadowMapSize ?? 1024) | 0);
  const near = 0.5;
  const far = baseDist * 2.5;
  const depthSpan = Math.max(1e-5, far - near);
  for (let c = 0; c < cascadeCount; c++) {
    cascadeLayerMasks[c] = (light.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const vpOut = cascadeVps[c] as Float32Array;
    const isExplicitVp = c === 0 && light.shadowViewProj !== undefined;
    let worldUnitsPerTexel = 0;
    let lightDepthSpan = 1;
    if (isExplicitVp) {
      copyMat4Into(vpOut, light.shadowViewProj as Float32Array);
    } else {
      const scale = (c + 1) / Math.max(1, cascadeCount);
      const halfExtent = baseDist * 0.5 * scale;
      worldUnitsPerTexel = (2 * halfExtent) / mapSize;
      lightDepthSpan = depthSpan;
      const eye: [number, number, number] = [
        target[0] - dx * baseDist,
        target[1] - dy * baseDist,
        target[2] - dz * baseDist,
      ];
      (cascadeCamPositions[c] as [number, number, number])[0] = eye[0];
      (cascadeCamPositions[c] as [number, number, number])[1] = eye[1];
      (cascadeCamPositions[c] as [number, number, number])[2] = eye[2];
      kernelMat4OrthoReverseZ(
        -halfExtent,
        halfExtent,
        -halfExtent,
        halfExtent,
        near,
        far,
        orthoScratch,
      );
      kernelMat4LookAt(eye, target, up, viewScratch);
      kernelMat4Multiply(orthoScratch, viewScratch, vpOut);
    }
    const cUbo = cascadeViewUboF32[c] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
    cUbo[32] = worldUnitsPerTexel;
    cUbo[33] = lightDepthSpan;
    cUbo[34] = isExplicitVp ? 0 : 1;
    cUbo[35] = light.shadowBiasMode === 'constant' ? 1 : 0;
    cUbo[36] = -dx;
    cUbo[37] = -dy;
    cUbo[38] = -dz;
    cUbo[39] = 0;
  }
}

function writeNormalizedPlane(
  out: Float32Array,
  off: number,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  const len = vec3Len(a, b, c);
  if (len > 1e-12) {
    const inv = 1 / len;
    out[off] = a * inv;
    out[off + 1] = b * inv;
    out[off + 2] = c * inv;
    out[off + 3] = d * inv;
  } else {
    out[off] = 0;
    out[off + 1] = 0;
    out[off + 2] = 0;
    out[off + 3] = 1;
  }
}

/**
 * Extracts normalized frustum planes (`[nx, ny, nz, d]` x 6) from a Reverse-Z WebGPU (`[1, 0]`)
 * shadow view-projection matrix. When `clampNear` is true (directional orthographic cascades),
 * plane 5 (Reverse-Z near `z <= w`) is replaced with `(0, 0, 0, 1)` for 5-plane culling so
 * upstream blockers behind the near plane are admitted for vertex pancaking
 * (`9f09ae2490~1:packages/render/src/shadow-frustum.ts`).
 */
export function extractReverseZShadowFrustumPlanes(
  vp: ArrayLike<number>,
  out24: Float32Array,
  clampNear = false,
): Float32Array {
  const m0 = vp[0] as number;
  const m1 = vp[1] as number;
  const m2 = vp[2] as number;
  const m3 = vp[3] as number;
  const m4 = vp[4] as number;
  const m5 = vp[5] as number;
  const m6 = vp[6] as number;
  const m7 = vp[7] as number;
  const m8 = vp[8] as number;
  const m9 = vp[9] as number;
  const m10 = vp[10] as number;
  const m11 = vp[11] as number;
  const m12 = vp[12] as number;
  const m13 = vp[13] as number;
  const m14 = vp[14] as number;
  const m15 = vp[15] as number;

  writeNormalizedPlane(out24, 0, m3 + m0, m7 + m4, m11 + m8, m15 + m12); // Left
  writeNormalizedPlane(out24, 4, m3 - m0, m7 - m4, m11 - m8, m15 - m12); // Right
  writeNormalizedPlane(out24, 8, m3 + m1, m7 + m5, m11 + m9, m15 + m13); // Bottom
  writeNormalizedPlane(out24, 12, m3 - m1, m7 - m5, m11 - m9, m15 - m13); // Top
  writeNormalizedPlane(out24, 16, m2, m6, m10, m14); // Far (Reverse-Z z >= 0)
  if (clampNear) {
    out24[20] = 0;
    out24[21] = 0;
    out24[22] = 0;
    out24[23] = 1;
  } else {
    writeNormalizedPlane(out24, 20, m3 - m2, m7 - m6, m11 - m10, m15 - m14); // Near (Reverse-Z z <= w)
  }
  return out24;
}

/**
 * Computes a Reverse-Z (`[near, far] -> [1.0, 0.0]`) perspective view-projection matrix for a
 * SpotLight shadow layer into `outVp` without allocating when scratch buffers are provided.
 */
export function computeSpotShadowMatrixReverseZ(
  position: readonly [number, number, number],
  direction: readonly [number, number, number],
  outerConeCos: number,
  near: number,
  far: number,
  outVp: Float32Array,
  viewScratch: Float32Array = new Float32Array(16),
  projScratch: Float32Array = new Float32Array(16),
): Float32Array {
  const len = vec3Len(direction[0], direction[1], direction[2]);
  const dx = len > 1e-6 ? direction[0] / len : 0;
  const dy = len > 1e-6 ? direction[1] / len : -1;
  const dz = len > 1e-6 ? direction[2] / len : 0;
  const safeNear = Math.max(1e-3, near);
  const safeFar = Math.max(safeNear + 0.1, far);
  const clampedCos = Math.max(0.01, Math.min(0.9999, outerConeCos));
  const fovY = Math.max(0.02, Math.min(Math.PI * 0.98, 2 * Math.acos(clampedCos)));
  const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const target: readonly [number, number, number] = [
    position[0] + dx,
    position[1] + dy,
    position[2] + dz,
  ];
  kernelMat4LookAt(position, target, up, viewScratch);
  kernelMat4Perspective(fovY, 1.0, safeNear, safeFar, projScratch);
  return kernelMat4Multiply(projScratch, viewScratch, outVp);
}

/**
 * Computes a UE 5.9-aligned wide-FOV Reverse-Z perspective shadow view-projection matrix for a
 * `RectLight` (`kind: 'rect'`), placing the virtual apex behind the emitter along `-emitNormal`
 * (`emitNormal = normalize(cross(halfHeightAxis, halfWidthAxis))`, matching `ltc-core.wgsl`) so
 * the entire rectangular emitter frustum is covered cleanly without near-plane clipping.
 */
export function computeRectShadowMatrixReverseZ(
  position: readonly [number, number, number],
  halfWidthAxis: readonly [number, number, number],
  halfWidth: number,
  halfHeightAxis: readonly [number, number, number],
  halfHeight: number,
  near: number,
  far: number,
  outVp: Float32Array,
  viewScratch: Float32Array = new Float32Array(16),
  projScratch: Float32Array = new Float32Array(16),
): Float32Array {
  const rx = halfWidthAxis[0];
  const ry = halfWidthAxis[1];
  const rz = halfWidthAxis[2];
  const ux = halfHeightAxis[0];
  const uy = halfHeightAxis[1];
  const uz = halfHeightAxis[2];
  // emitNormal = cross(halfH, halfW) matches `ltc-core.wgsl`: cross(-2*halfW, +2*halfH).
  const nx = uy * rz - uz * ry;
  const ny = uz * rx - ux * rz;
  const nz = ux * ry - uy * rx;
  const nLen = vec3Len(nx, ny, nz);
  const dx = nLen > 1e-6 ? nx / nLen : 0;
  const dy = nLen > 1e-6 ? ny / nLen : -1;
  const dz = nLen > 1e-6 ? nz / nLen : 0;
  const fovY = 2.44346; // ~140 deg wide perspective frustum matching UE 5.9 rect shadow coverage
  const halfExtent = Math.max(0.05, halfWidth, halfHeight);
  const backOffset = Math.max(0.1, halfExtent / Math.tan(fovY * 0.5));
  const origin: readonly [number, number, number] = [
    position[0] - dx * backOffset,
    position[1] - dy * backOffset,
    position[2] - dz * backOffset,
  ];
  const target: readonly [number, number, number] = [
    origin[0] + dx,
    origin[1] + dy,
    origin[2] + dz,
  ];
  const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const safeNear = Math.max(0.05, Math.min(backOffset * 0.8, near + backOffset * 0.5));
  const safeFar = Math.max(safeNear + 0.5, backOffset + far);
  kernelMat4LookAt(origin, target, up, viewScratch);
  kernelMat4Perspective(fovY, 1.0, safeNear, safeFar, projScratch);
  return kernelMat4Multiply(projScratch, viewScratch, outVp);
}

/**
 * Computes the 6 Reverse-Z (`[near, far] -> [1.0, 0.0]`) cube-face shadow view-projection
 * matrices (`[+X, -X, +Y, -Y, +Z, -Z]`) for an omnidirectional PointLight, reflecting clip X to
 * match WebGPU cubemap texel orientation (`9f09ae2490~1:capture/cube-views.ts`).
 */
export function computePointShadowFaceMatricesReverseZ(
  position: readonly [number, number, number],
  near: number,
  far: number,
  outFaceVps: readonly Float32Array[],
  viewScratch = new Float32Array(16),
  projScratch = new Float32Array(16),
): void {
  const safeNear = Math.max(1e-3, near);
  const safeFar = Math.max(safeNear + 0.1, far);
  kernelMat4Perspective(Math.PI * 0.5, 1.0, safeNear, safeFar, projScratch);
  for (let f = 0; f < 6; f++) {
    const face = POINT_SHADOW_CUBE_FACES[f] as (typeof POINT_SHADOW_CUBE_FACES)[number];
    const vpOut = outFaceVps[f] as Float32Array;
    const target: readonly [number, number, number] = [
      position[0] + face.direction[0],
      position[1] + face.direction[1],
      position[2] + face.direction[2],
    ];
    kernelMat4LookAt(position, target, face.up, viewScratch);
    kernelMat4Multiply(projScratch, viewScratch, vpOut);
    // Reflect clip X to match WebGPU cubemap sampling orientation (`packedPointShadowMatrices`).
    for (let col = 0; col < 16; col += 4) {
      vpOut[col] = -(vpOut[col] as number);
    }
  }
}
