// PR #4077: Frustum-cull and skip validated local volumetric fog sets outside the current view.

import { type Mat4, mat4 } from '@forgeax/engine-math';
import { isTemporalAntialias } from '../components/camera';
import type { CameraSnapshot } from '../render-contract';
import type { ExtractedVolumetricFog } from '../render-system-extract';
import type { VolumeBounds } from './component';

function computeViewMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  const inv = mat4.invert(out, camera.world);
  return inv ?? mat4.identity(out);
}

function computeProjectionMatrix(camera: CameraSnapshot, out: Float32Array): Float32Array {
  const near = Math.max(camera.near, 1e-4);
  const far = Math.max(camera.far, near + 1e-4);
  out.fill(0);
  if (camera.projection === 'orthographic') {
    const rl = 1 / (camera.orthoRight - camera.orthoLeft);
    const tb = 1 / (camera.orthoTop - camera.orthoBottom);
    const nf = 1 / (far - near);
    out[0] = 2 * rl;
    out[5] = 2 * tb;
    out[10] = nf;
    out[12] = -(camera.orthoRight + camera.orthoLeft) * rl;
    out[13] = -(camera.orthoTop + camera.orthoBottom) * tb;
    out[14] = far * nf;
    out[15] = 1;
    return out;
  }
  const f = 1 / Math.tan(camera.fov * 0.5);
  const nf = 1 / (far - near);
  out[0] = f / Math.max(camera.aspect, 1e-5);
  out[5] = f;
  out[10] = near * nf;
  out[11] = -1;
  out[14] = far * near * nf;
  return out;
}

function boundsOutsidePlane(
  bounds: VolumeBounds,
  nx: number,
  ny: number,
  nz: number,
  d: number,
): boolean {
  const px = nx >= 0 ? bounds.max[0] : bounds.min[0];
  const py = ny >= 0 ? bounds.max[1] : bounds.min[1];
  const pz = nz >= 0 ? bounds.max[2] : bounds.min[2];
  const support = nx * px + ny * py + nz * pz + d;
  const margin =
    1e-5 * (Math.abs(nx * px) + Math.abs(ny * py) + Math.abs(nz * pz) + Math.abs(d) + 1);
  return support < -margin;
}

export function volumeBoundsVisible(
  bounds: VolumeBounds,
  cameraPos: ArrayLike<number>,
  projection: Float32Array,
  view: Float32Array,
  padX: number,
  padY: number,
): boolean {
  const m = (arr: Float32Array, i: number) => arr[i] ?? 0;
  if (
    !bounds.min.every(Number.isFinite) ||
    !bounds.max.every(Number.isFinite) ||
    bounds.max.some((value, axis) => value <= (bounds.min[axis] ?? value)) ||
    (bounds.min.every((value, axis) => value <= (cameraPos[axis] ?? value)) &&
      bounds.max.every((value, axis) => value >= (cameraPos[axis] ?? value)))
  )
    return true;
  for (let row = 0; row < 2; row++) {
    const pad = row === 0 ? padX : padY;
    for (const sign of [-1, 1]) {
      if (
        boundsOutsidePlane(
          bounds,
          m(projection, 3) * pad + sign * m(projection, row),
          m(projection, 7) * pad + sign * m(projection, row + 4),
          m(projection, 11) * pad + sign * m(projection, row + 8),
          m(projection, 15) * pad + sign * m(projection, row + 12),
        )
      )
        return false;
    }
  }
  return !boundsOutsidePlane(bounds, -m(view, 2), -m(view, 6), -m(view, 10), -m(view, 14));
}

/** A view gate after full source validation, before density residency/upload. */
export function volumetricFogForView(
  fog: ExtractedVolumetricFog | undefined,
  camera: CameraSnapshot,
  width: number,
  height: number,
): ExtractedVolumetricFog | undefined {
  if (fog?.status !== 'available') return fog;
  if (
    isTemporalAntialias(camera.antialias) &&
    (camera.dynamicResolution !== undefined ||
      camera.target !== undefined ||
      camera.view !== undefined)
  )
    return fog;
  const sources = [fog, ...(fog.additional ?? [])];
  if (
    sources.some((source) => source.status !== 'available' || source.fog === undefined) ||
    !(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))
  )
    return fog;
  const view = computeViewMatrix(camera, mat4.create());
  const projection = mat4.multiply(
    mat4.create(),
    computeProjectionMatrix(camera, mat4.create()),
    view,
  );
  if (!projection.every(Number.isFinite) || !view.every(Number.isFinite)) return fog;
  const padX = 1 + 4 / width;
  const padY = 1 + 4 / height;
  return sources.some(
    (source) =>
      source.fog === undefined ||
      volumeBoundsVisible(source.fog.bounds, camera.position, projection, view, padX, padY),
  )
    ? fog
    : undefined;
}
