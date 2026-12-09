import { createApp } from '@forgeax/engine/app/browser';
import { type Mat4, vec3 } from '@forgeax/engine/math';

export async function runRuntimeDebugDraw(
  canvas: HTMLCanvasElement,
  cameraViewProj: Mat4,
  worldMatrix: Mat4,
) {
  const app = (await createApp(canvas)).unwrap();
  if (app.debugDraw) {
    app.debugDraw.line(vec3.create(0, 0, 0), vec3.create(1, 1, 1), [1, 0, 0, 1]);
    app.debugDraw.sphere(vec3.create(0, 0, 0), 1, [0, 1, 0, 1]);
    app.debugDraw.aabb(vec3.create(-1, -1, -1), vec3.create(1, 1, 1), [0, 0, 1, 1]);
    app.debugDraw.frustum(cameraViewProj, [1, 1, 0, 1]);
    app.debugDraw.arrow(vec3.create(0, 0, 0), vec3.create(0, 2, 0), [1, 1, 1, 1]);
    app.debugDraw.axes(worldMatrix, 1);
  }
  return app;
}
