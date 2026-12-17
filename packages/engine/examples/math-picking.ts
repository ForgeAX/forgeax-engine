import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { type box3, type Mat4, mat4, ray, type Vec3, vec2, vec3 } from '@forgeax/engine/math';
import { pickVertex, pickVertexOnEntity, type VertexHit } from '@forgeax/engine/runtime/picking';
import { GlobalTransform, propagateTransforms } from '@forgeax/engine/scene';

export function readPoseAndProject(
  world: World,
  entity: EntityHandle,
  cameraEntity: EntityHandle,
  viewMat: Mat4,
  projMat: Mat4,
  entityAabb: box3.Box3Like,
  eye: Vec3,
  target: Vec3,
  up: Vec3,
  mouseX: number,
  mouseY: number,
  vpW: number,
  vpH: number,
) {
  // Read world-space pose from GlobalTransform.world (column-major Float32Array)
  const worldMat = world.get(entity, GlobalTransform).unwrap().world;
  const pos = mat4.getTranslation(vec3.create(), worldMat);
  const fwd = mat4.getForward(vec3.create(), worldMat);
  const localUp = mat4.getUp(vec3.create(), worldMat);

  // Out-parameter idiom: allocate once and reuse across frames
  const tmp = vec3.create();
  vec3.scale(tmp, fwd, 5);
  vec3.add(pos, pos, tmp);

  // Screen -> world ray & AABB intersection
  const pickRay = ray.screenToRay(
    ray.create(new Float32Array(6)),
    mouseX,
    mouseY,
    vpW,
    vpH,
    viewMat,
    projMat,
  );
  const aabbHit = ray.rayAabbIntersects(pickRay, entityAabb);

  // World -> screen pixel projection (y-down from top-left)
  const vp = mat4.computeViewProj(mat4.create(), eye, target, up, Math.PI / 3, vpW / vpH, 0.1, 100);
  const screenOut = vec2.create();
  const projected = ray.worldToScreen(screenOut, pos, vp, vpW, vpH);

  // Vertex picking (requires propagateTransforms for the current frame)
  propagateTransforms(world);
  const singleHit: VertexHit | undefined = pickVertexOnEntity(
    world,
    cameraEntity,
    mouseX,
    mouseY,
    vpW,
    vpH,
    entity,
  );
  const topHits: VertexHit[] = pickVertex(world, cameraEntity, mouseX, mouseY, vpW, vpH, {
    limit: 5,
  });

  return { pos, localUp, aabbHit, projected, screenOut, singleHit, topHits };
}
