import { type Mat4, mat4 } from '@forgeax/engine-math';
import { CameraError, validateCameraPerspectiveFov } from './components/camera';
import type { CameraSnapshot } from './render-contract';

/** Tangent bounds of an asymmetric perspective frustum (OpenXR `XrFovf` convention). */
export interface AsymmetricFovTangents {
  readonly tanLeft: number;
  readonly tanRight: number;
  readonly tanUp: number;
  readonly tanDown: number;
}

/**
 * Builds a column-major WebGPU/Vulkan `[0, 1]` reverse-Z asymmetric perspective
 * projection matrix from tangent bounds (`tanLeft < tanRight`, `tanDown < tanUp`,
 * right-handed view space with `-Z` forward, `near -> 1`, `far -> 0`).
 * Supports `far === Number.POSITIVE_INFINITY` for infinite reverse-Z.
 */
export function asymmetricPerspectiveReverseZ(
  out: Mat4,
  fov: AsymmetricFovTangents,
  near: number,
  far: number,
): Mat4 {
  const { tanLeft, tanRight, tanUp, tanDown } = fov;
  if (
    !Number.isFinite(tanLeft) ||
    !Number.isFinite(tanRight) ||
    !(tanRight > tanLeft) ||
    !Number.isFinite(tanUp) ||
    !Number.isFinite(tanDown) ||
    !(tanUp > tanDown)
  ) {
    throw new CameraError(
      'camera-projection-invalid',
      'asymmetricFov',
      `${tanLeft},${tanRight},${tanDown},${tanUp}`,
      'finite tangents with tanRight > tanLeft and tanUp > tanDown',
      'supply valid OpenXR frustum tangents (tan(angleLeft/Right/Down/Up))',
    );
  }
  if (!Number.isFinite(near) || !(near > 0) || !(far > near)) {
    throw new CameraError(
      'camera-projection-invalid',
      'near/far',
      `${near}/${far}`,
      'finite near > 0 and far > near (or +Infinity)',
      'set Camera.near > 0 and Camera.far > Camera.near',
    );
  }

  const w = tanRight - tanLeft;
  const h = tanUp - tanDown;
  const isInfiniteFar = !Number.isFinite(far) && far > 0;

  out.fill(0);
  out[0] = 2 / w;
  out[5] = 2 / h;
  out[8] = (tanRight + tanLeft) / w;
  out[9] = (tanUp + tanDown) / h;
  out[10] = isInfiniteFar ? 0 : near / (far - near);
  out[11] = -1;
  out[14] = isInfiniteFar ? near : (near * far) / (far - near);
  return out;
}

/**
 * The camera's own lens projection (reverse-Z). Every culling, temporal, debug
 * and View UBO consumer derives from here, so a stereo eye's off-axis term or
 * OpenXR asymmetric frustum is never lost by a local re-derivation. Auxiliary
 * capture overrides stay in `computeProjectionMatrix`.
 */
export function cameraLensProjection(
  camera: Pick<
    CameraSnapshot,
    | 'projection'
    | 'asymmetricFov'
    | 'fov'
    | 'aspect'
    | 'near'
    | 'far'
    | 'orthoLeft'
    | 'orthoRight'
    | 'orthoTop'
    | 'orthoBottom'
    | 'projectionOffset'
  >,
  out: Mat4,
): Mat4 {
  if (camera.projection === 'orthographic') {
    mat4.orthographicReverseZ(
      out,
      camera.orthoLeft,
      camera.orthoRight,
      camera.orthoTop,
      camera.orthoBottom,
      camera.near,
      camera.far,
    );
  } else if (camera.projection === 'asymmetric-fov') {
    const tangents: AsymmetricFovTangents = camera.asymmetricFov ?? {
      tanLeft: camera.orthoLeft,
      tanRight: camera.orthoRight,
      tanUp: camera.orthoTop,
      tanDown: camera.orthoBottom,
    };
    asymmetricPerspectiveReverseZ(out, tangents, camera.near, camera.far);
  } else {
    mat4.perspectiveReverseZ(
      out,
      validateCameraPerspectiveFov(camera.fov),
      camera.aspect,
      camera.near,
      camera.far,
    );
  }
  const offset = camera.projectionOffset;
  const x = offset?.[0] ?? 0;
  const y = offset?.[1] ?? 0;
  // Clip translation preserves depth and works for both lens families.
  for (let column = 0; column < 16; column += 4) {
    const w = out[column + 3] ?? 0;
    out[column] = (out[column] ?? 0) + x * w;
    out[column + 1] = (out[column + 1] ?? 0) + y * w;
  }
  return out;
}

/** Apply a screen-UV sample offset in clip space; the input may alias out. */
export function jitterCameraProjection(
  out: Mat4,
  projection: Mat4,
  jitterUv: readonly [number, number] | undefined,
): Mat4 {
  if (jitterUv === undefined) {
    out.set(projection);
    return out;
  }
  // Clip translation changes only x/y. Preserve the f32 shift used by the
  // matrix path, and read each column before writing so out may alias input.
  const x = Math.fround(jitterUv[0] * 2);
  const y = Math.fround(jitterUv[1] * -2);
  for (let column = 0; column < 16; column += 4) {
    const w = projection[column + 3] ?? 0;
    out[column] = (projection[column] ?? 0) + x * w;
    out[column + 1] = (projection[column + 1] ?? 0) + y * w;
    out[column + 2] = projection[column + 2] ?? 0;
    out[column + 3] = w;
  }
  return out;
}
