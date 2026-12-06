import { type Mat4, mat4 } from '@forgeax/engine-math';
import { requireWaterValue } from '@forgeax/engine-water/internal';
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
