import { World } from '@forgeax/engine-ecs';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { extractWorldViewToKernel } from '../../bridge/view-extract';
import { Camera } from '../../components/camera';
import { CameraView, ClippingPlanes, DepthOfField } from '../../components/index';
import { setActiveCamera } from '../../systems/active-camera';

describe('extractWorldViewToKernel ActiveCamera { entity, viewEntity } contract', () => {
  it('uses entity for Camera/Transform/viewHistoryKey/historyVersion and borrows companion effects from viewEntity', () => {
    const world = new World();
    registerPropagateTransforms(world);

    const gameCam = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([1, 2, 3]) } },
        {
          component: Camera,
          data: { fov: 1.0, near: 0.5, far: 250, exposure: 1.2, historyVersion: 0 },
        },
        { component: CameraView, data: { viewport: new Float32Array([0, 0, 1, 1]) } },
        {
          component: ClippingPlanes,
          data: {
            count: 1,
            planes: new Float32Array([
              0, 1, 0, -2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            ]),
          },
        },
        { component: DepthOfField, data: { focusDistance: 12, fStop: 2.8 } },
      )
      .unwrap();

    const observerCam = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-14, 3, 6]) } },
        {
          component: Camera,
          data: { fov: 0.72, near: 0.12, far: 6000, exposure: 0.88, historyVersion: 3 },
        },
      )
      .unwrap();

    world.update(0).unwrap();

    setActiveCamera(world, observerCam, gameCam);
    const extracted = extractWorldViewToKernel(world, { width: 1280, height: 720 });
    expect(extracted.camera.viewHistoryKey).toBe(`camera:${Number(observerCam)}`);
    expect(extracted.camera.historyVersion).toBe(3);
    expect(extracted.camera.position[0]).toBeCloseTo(-14);
    expect(extracted.camera.position[1]).toBeCloseTo(3);
    expect(extracted.camera.position[2]).toBeCloseTo(6);
    expect(extracted.camera.near).toBeCloseTo(0.12);
    expect(extracted.camera.far).toBeCloseTo(6000);
    expect(extracted.camera.exposure).toBeCloseTo(0.88);
    // Perspective projection[5] = 1 / tan(fov / 2); must match observer's fov (0.72), not game's (1.0).
    expect(extracted.camera.proj?.[5]).toBeCloseTo(1 / Math.tan(0.72 / 2), 4);
    // Companion effects borrowed from viewEntity (gameCam).
    expect(extracted.camera.clippingPlanes?.length).toBe(1);
    expect(extracted.camera.depthOfField?.focusDistance).toBeCloseTo(12);

    // Subsequent observation camera cut bumps observerCam.historyVersion without mutating gameCam.
    world.set(observerCam, Camera, { historyVersion: 4 }).unwrap();
    const afterCut = extractWorldViewToKernel(world, { width: 1280, height: 720 });
    expect(afterCut.camera.viewHistoryKey).toBe(`camera:${Number(observerCam)}`);
    expect(afterCut.camera.historyVersion).toBe(4);
    expect(world.get(gameCam, Camera).unwrap().historyVersion).toBe(0);

    // Releasing back to gameCam switches viewHistoryKey and restores gameCam's Camera parameters.
    setActiveCamera(world, gameCam);
    const restored = extractWorldViewToKernel(world, { width: 1280, height: 720 });
    expect(restored.camera.viewHistoryKey).toBe(`camera:${Number(gameCam)}`);
    expect(restored.camera.historyVersion).toBe(0);
    expect(restored.camera.proj?.[5]).toBeCloseTo(1 / Math.tan(1.0 / 2), 4);
  });
});
