import { type Mat4, mat4 } from '@forgeax/engine-math';
import { cameraLensProjection } from './camera-projection';
import type { CameraSnapshot } from './render-contract';

export function computeViewMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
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

export function computeViewProjectionMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  const projection = computeProjectionMatrix(camera, mat4.create());
  const view = computeViewMatrix(camera, mat4.create());
  return mat4.multiply(out, projection, view);
}

/** The view-space distance from the view axis to a near-plane corner, in metres. */
export function cameraNearPlaneCornerDistanceM(camera: CameraSnapshot): number {
  const inverse = computeProjectionMatrix(camera, mat4.create());
  mat4.invert(inverse, inverse);
  const x =
    (inverse[0] as number) +
    (inverse[4] as number) +
    (inverse[8] as number) +
    (inverse[12] as number);
  const y =
    (inverse[1] as number) +
    (inverse[5] as number) +
    (inverse[9] as number) +
    (inverse[13] as number);
  const w =
    (inverse[3] as number) +
    (inverse[7] as number) +
    (inverse[11] as number) +
    (inverse[15] as number);
  return Math.hypot(x / w, y / w);
}
