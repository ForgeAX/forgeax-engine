import { World } from '@forgeax/engine-ecs';
import { resolvePostProcessScalabilityBudgets } from '@forgeax/engine-render-kernel';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { extractWorldViewToKernel } from '../../bridge/view-extract';
import { Camera } from '../../components/camera';
import {
  CameraView,
  ClippingPlanes,
  DepthOfField,
  LOCAL_EXPOSURE_INHERIT,
  LocalExposure,
} from '../../components/index';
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
        { component: LocalExposure, data: { highlightContrastScale: LOCAL_EXPOSURE_INHERIT } },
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
    const options = {
      width: 1280,
      height: 720,
      postProcessQuality: resolvePostProcessScalabilityBudgets('high'),
    };
    const extracted = extractWorldViewToKernel(world, options);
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
    expect(extracted.camera.localExposure).toMatchObject({
      highlightContrastScale: 0.8,
      shadowContrastScale: 1,
    });
    const explicit = extractWorldViewToKernel(world, { ...options, cameraEntity: observerCam });
    expect(explicit.camera.localExposure).toBeUndefined();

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

it('resolves contrast per field and re-evaluates only inherited values on quality changes', () => {
  const world = new World();
  const cameraEntity = world
    .spawn({ component: Transform, data: {} }, { component: Camera, data: { exposure: 0.75 } })
    .unwrap();
  const high = resolvePostProcessScalabilityBudgets('high');
  const low = resolvePostProcessScalabilityBudgets('low');
  const mobile = resolvePostProcessScalabilityBudgets('epic', 'epic', 'ios');
  const camera = (postProcessQuality?: typeof high) =>
    extractWorldViewToKernel(world, { width: 960, height: 540, cameraEntity, postProcessQuality })
      .camera;
  expect(camera(high).localExposure).toBeUndefined();
  world.addComponent(cameraEntity, { component: LocalExposure, data: {} }).unwrap();
  expect(camera(high).localExposure).toBeUndefined();
  const inherited = {
    highlightContrastScale: LOCAL_EXPOSURE_INHERIT,
    shadowContrastScale: LOCAL_EXPOSURE_INHERIT,
  };
  world.set(cameraEntity, LocalExposure, { ...inherited, middleGreyBias: 0.25 }).unwrap();
  expect(camera().localExposure).toBeUndefined();
  expect(camera(mobile).localExposure).toBeUndefined();
  const view = camera(high);
  expect(view.exposure).toBe(0.75);
  expect(view.localExposure).toMatchObject({
    highlightContrastScale: 0.8,
    shadowContrastScale: 0.8,
    detailStrength: 1,
    middleGreyBias: 0.25,
    blurTier: 2,
  });
  expect(camera(low).localExposure).toBeUndefined();
  expect(world.get(cameraEntity, LocalExposure).unwrap()).toMatchObject(inherited);

  world.set(cameraEntity, LocalExposure, { highlightContrastScale: 0.5 }).unwrap();
  expect(camera(high).localExposure).toMatchObject({
    highlightContrastScale: 0.5,
    shadowContrastScale: 0.8,
  });
  expect(camera(low).localExposure).toMatchObject({
    highlightContrastScale: 0.5,
    shadowContrastScale: 1,
    blurTier: 0,
  });
  world.set(cameraEntity, LocalExposure, { ...inherited, shadowContrastScale: 1 }).unwrap();
  expect(camera(high).localExposure).toMatchObject({
    highlightContrastScale: 0.8,
    shadowContrastScale: 1,
  });
  expect(camera(mobile).localExposure).toBeUndefined();
  world.set(cameraEntity, LocalExposure, { shadowContrastScale: 0.5 }).unwrap();
  expect(camera(high).localExposure).toMatchObject({
    highlightContrastScale: 0.8,
    shadowContrastScale: 0.5,
  });
  expect(camera(mobile).localExposure).toMatchObject({
    highlightContrastScale: 1,
    shadowContrastScale: 0.5,
    blurTier: 3,
  });
  world.set(cameraEntity, LocalExposure, { ...inherited, detailStrength: 1.25 }).unwrap();
  expect(camera(high).localExposure).toMatchObject({
    highlightContrastScale: 0.8,
    shadowContrastScale: 0.8,
    detailStrength: 1.25,
  });
  world
    .set(cameraEntity, LocalExposure, {
      highlightContrastScale: 1,
      shadowContrastScale: 1,
      detailStrength: 1,
    })
    .unwrap();
  expect(camera(high).localExposure).toBeUndefined();
  world.set(cameraEntity, LocalExposure, inherited).unwrap();
  world.set(cameraEntity, Camera, { postProcessing: false }).unwrap();
  expect(camera(high).localExposure).toBeUndefined();
});

it('keeps local exposure neutral until requested and removes it on post disable', () => {
  const world = new World();
  const cameraEntity = world
    .spawn(
      { component: Transform, data: {} },
      { component: Camera, data: { exposure: 0.75 } },
      { component: LocalExposure, data: {} },
    )
    .unwrap();
  const camera = () =>
    extractWorldViewToKernel(world, { width: 960, height: 540, cameraEntity }).camera;
  expect(camera().localExposure).toBeUndefined();
  world
    .set(cameraEntity, LocalExposure, { highlightContrastScale: 0.8, shadowContrastScale: 0.8 })
    .unwrap();
  const view = camera();
  expect(view.exposure).toBeCloseTo(0.75);
  expect(view.localExposure?.highlightContrastScale).toBeCloseTo(0.8);
  expect(view.localExposure?.blurredLuminanceBlend).toBeCloseTo(0.6);
  expect(view.localExposure?.blurredLuminanceKernelSizePercent).toBe(50);
  expect(view.localExposure?.detailStrength).toBe(1);
  world.set(cameraEntity, Camera, { postProcessing: false }).unwrap();
  expect(camera().localExposure).toBeUndefined();
});
