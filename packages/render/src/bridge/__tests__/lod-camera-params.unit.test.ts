import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { CAMERA_PROJECTION_ORTHOGRAPHIC, Camera } from '../../components/camera';
import { CameraView } from '../../components/index';
import { extractLodCameraParams } from '../view-extract';

it('keeps camera selection and live projection edits when extracting LOD scalars', () => {
  const world = new World();
  const camera = world
    .spawn(
      { component: Camera, data: { fov: 1.25 } },
      { component: CameraView, data: { enabled: false } },
      { component: Transform, data: { pos: new Float32Array([4, 5, 6]) } },
    )
    .unwrap();
  expect(extractLodCameraParams(world)).toBeUndefined();
  expect(extractLodCameraParams(world, camera)).toMatchObject({
    projection: 'perspective',
    posX: 4,
    posY: 5,
    posZ: 6,
    fov: 1.25,
  });
  world.set(camera, CameraView, { enabled: true }).unwrap();
  world
    .set(camera, Camera, { projection: CAMERA_PROJECTION_ORTHOGRAPHIC, top: -4, bottom: 3, fov: 0 })
    .unwrap();
  expect(extractLodCameraParams(world)).toMatchObject({
    projection: 'orthographic',
    orthoHeight: 7,
    fov: Math.PI / 3,
  });
});

it('keeps an offscreen fallback and prefers a display camera without a CameraView', () => {
  const world = new World();
  const target = world.allocSharedRef('RenderTarget', {});
  const first = world.spawn({ component: Camera, data: { target, fov: 1 } }).unwrap();
  expect(extractLodCameraParams(world)?.fov).toBe(1);
  world.spawn({ component: Camera, data: { fov: 1.5 } }).unwrap();
  expect(extractLodCameraParams(world)?.fov).toBe(1.5);
  expect(extractLodCameraParams(world, first)?.fov).toBe(1);
});
