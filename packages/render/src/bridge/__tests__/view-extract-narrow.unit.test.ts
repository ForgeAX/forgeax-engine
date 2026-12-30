import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Disabled, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { ok } from '@forgeax/engine-render-kernel';
import { ChildOf, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import {
  ANTIALIAS_MSAA_FXAA,
  BLOOM_ENABLED,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  orthographic,
  perspective,
  TONEMAP_ACES_FILMIC,
} from '../../components/camera';
import {
  Atmosphere,
  CameraView,
  ClippingPlanes,
  DepthOfField,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Fog,
  FogModeValue,
  LensEffects,
  LensFlare,
  LocalExposure,
  MotionBlur,
  PointLight,
  PointLightShadow,
  RectAreaLight,
  SpotLight,
} from '../../components/index';
import { setActiveCamera } from '../../systems/active-camera';
import { EcsAutowireSync } from '../feature-syncers';
import { extractWorldViewToKernel } from '../view-extract';

describe('view-extract narrow ECS reads', () => {
  it('extracts active camera fast path, Disabled fallback, CameraView disabled, and companion viewEntity effects', () => {
    const world = new World();
    const cam = world
      .spawn(
        { component: Transform, data: { pos: [1, 2, 3] } },
        {
          component: Camera,
          data: {
            ...perspective({
              fov: 1.1,
              aspect: 1.5,
              near: 0.2,
              far: 400,
            }),
            exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
            bloom: BLOOM_ENABLED,
            bloomThreshold: 0.75,
            bloomIntensity: 0.8,
            bloomRadius: 0.4,
            bloomSmoothWidth: 0.05,
            tonemap: TONEMAP_ACES_FILMIC,
            antialias: ANTIALIAS_MSAA_FXAA,
            temperature: 5200,
            tint: 0.1,
            clearColor: new Float32Array([0.1, 0.2, 0.3, 1]),
          },
        },
        { component: CameraView, data: { enabled: true } },
      )
      .unwrap();
    const viewEnt = world
      .spawn(
        { component: Transform, data: { pos: [9, 9, 9] } },
        { component: Camera, data: perspective({ fov: 0.9, aspect: 2, near: 0.1, far: 500 }) },
        { component: CameraView, data: { enabled: true } },
        {
          component: MotionBlur,
          data: { shutterAngle: 180, maxRadiusPixels: 12, sampleCount: 8, targetFps: 60 },
        },
        {
          component: DepthOfField,
          data: { focusDistance: 10, fStop: 2.8, sensorHeight: 0.024, maxRadiusPixels: 8 },
        },
        {
          component: LocalExposure,
          data: { highlightContrastScale: 0.8, shadowContrastScale: 1.2, detailStrength: 1.0 },
        },
        { component: LensEffects, data: { vignetteIntensity: 0.4 } },
        { component: LensFlare, data: { intensity: 0.5 } },
        {
          component: ClippingPlanes,
          data: { planes: new Float32Array([0, 1, 0, -1, ...new Array(20).fill(0)]), count: 1 },
        },
      )
      .unwrap();
    setActiveCamera(world, cam, viewEnt);
    propagateTransforms(world);

    const extracted = extractWorldViewToKernel(world, {
      width: 640,
      height: 360,
      contactShadows: true,
    });
    expect(extracted.camera.position).toEqual([1, 2, 3]);
    expect(extracted.camera.fov).toBeCloseTo(1.1);
    expect(extracted.camera.near).toBeCloseTo(0.2);
    expect(extracted.camera.far).toBeCloseTo(400);
    expect(extracted.camera.exposure).toBe(1);
    expect(extracted.camera.autoExposure?.mode).toBe('auto');
    expect(extracted.camera.bloom?.enabled).toBe(true);
    expect(extracted.camera.whitePoint).toBeUndefined();
    expect(extracted.camera.tonemap).toBe('aces');
    expect(extracted.camera.sampleCount).toBe(4);
    expect(extracted.camera.fxaa).toBe(true);
    expect(extracted.camera.contactShadows).toBe(true);
    expect(extracted.camera.outputEffects).toEqual({
      temperature: 5200,
      tint: expect.closeTo(0.1, 5),
    });
    expect(extracted.camera.motionBlur?.maxRadiusPixels).toBe(12);
    expect(extracted.camera.depthOfField?.maxRadiusPixels).toBe(8);
    expect(extracted.camera.localExposure?.highlightContrastScale).toBeCloseTo(0.8, 5);
    expect(
      (extracted.camera as { readonly lensEffects?: { readonly vignetteIntensity?: number } })
        .lensEffects?.vignetteIntensity,
    ).toBeCloseTo(0.4, 5);
    expect(extracted.camera.lensFlare?.intensity).toBeCloseTo(0.5, 5);
    expect(extracted.camera.clippingPlane).toEqual([0, 1, 0, -1]);
    expect(extracted.camera.clearColor[0]).toBeCloseTo(0.1, 5);
    expect(extracted.camera.viewHistoryKey).toBe(`camera:${Number(cam)}`);

    // Disabling the explicitly active camera yields the fallback kernel camera (does not jump to viewEnt),
    // and re-enabling restores the active camera immediately.
    world.addComponent(cam, { component: Disabled, data: {} }).unwrap();
    const afterDisable = extractWorldViewToKernel(world, { width: 640, height: 360 });
    expect(afterDisable.camera.viewHistoryKey).toBeUndefined();
    world.removeComponent(cam, Disabled).unwrap();
    const afterEnable = extractWorldViewToKernel(world, { width: 640, height: 360 });
    expect(afterEnable.camera.viewHistoryKey).toBe(`camera:${Number(cam)}`);
  });

  it('handles orthographic projection, autoAspect=false, offscreen fallback, and disabled CameraView', () => {
    const world = new World();
    const target = world.allocSharedRef('RenderTarget', {});
    const offscreen = world
      .spawn({
        component: Camera,
        data: { ...perspective({ fov: 1.0, aspect: 1.2, near: 0.1, far: 100 }), target },
      })
      .unwrap();
    const ortho = world
      .spawn({
        component: Camera,
        data: orthographic({ left: -5, right: 5, bottom: -3, top: 3, near: 0.5, far: 250 }),
      })
      .unwrap();
    world.addComponent(ortho, { component: CameraView, data: { enabled: false } }).unwrap();
    const onlyOffscreen = extractWorldViewToKernel(world, { width: 800, height: 400 });
    expect(onlyOffscreen.camera.viewHistoryKey).toBe(`camera:${Number(offscreen)}`);

    world.set(ortho, CameraView, { enabled: true }).unwrap();
    world.set(ortho, Camera, { aspect: 2.5, autoAspect: false }).unwrap();
    const orthoView = extractWorldViewToKernel(world, { width: 800, height: 400 });
    expect(orthoView.camera.viewHistoryKey).toBe(`camera:${Number(ortho)}`);
    expect(orthoView.camera.projection).toBe('orthographic');
    expect(orthoView.camera.orthoHalfWidth).toBeCloseTo(5);
    expect(orthoView.camera.orthoHalfHeight).toBeCloseTo(3);
    expect(orthoView.camera.aspect).toBeCloseTo(2.5);
  });

  it('extracts hierarchical lights, temperature, shafts, shadows, rect area light, and fog accurately', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    world.spawn({
      component: Camera,
      data: perspective({ fov: 1, aspect: 1, near: 0.1, far: 200 }),
    });
    const parent = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0, 0, 0],
          color: [1, 1, 1],
          useTemperature: true,
          temperature: 5000,
          intensity: 4,
          castShadow: true,
          cascadeCount: 3,
          lightShaftOcclusion: true,
          lightShaftBloom: true,
          bloomScale: 0.7,
        },
      })
      .unwrap();
    const point = world
      .spawn(
        { component: Transform, data: { pos: [2, 3, 4] } },
        { component: ChildOf, data: { parent } },
        {
          component: PointLight,
          data: { color: [1, 0.5, 0.25], intensity: 6, range: 20, sourceRadius: 0.3 },
        },
        {
          component: PointLightShadow,
          data: { nearPlane: 0.2, farPlane: 20, depthBias: 0.05, shadowBiasMode: 1 },
        },
      )
      .unwrap();
    const spot = world
      .spawn(
        { component: Transform, data: { pos: [0, 5, 0] } },
        {
          component: SpotLight,
          data: {
            direction: [0, -1, 0],
            color: [0.8, 0.9, 1],
            intensity: 5,
            range: 30,
            innerConeDeg: 15,
            outerConeDeg: 45,
            castShadow: true,
            castVolumetricShadow: true,
          },
        },
      )
      .unwrap();
    world.spawn(
      { component: Transform, data: { pos: [0, 2, -3] } },
      {
        component: RectAreaLight,
        data: { width: 4, height: 2, intensity: 3, range: 12, castShadow: true },
      },
    );
    world.spawn({
      component: Fog,
      data: {
        mode: FogModeValue.exp2,
        color: [0.2, 0.3, 0.4],
        density: 0.015,
        heightFalloff: 0.05,
        near: 5,
        far: 120,
      },
    });
    propagateTransforms(world);

    const view = extractWorldViewToKernel(world, {
      width: 320,
      height: 180,
      defaultDirectionalShadowFilter: 'pcfMobile3',
    });
    const dir = view.lights.find((l) => l.kind === 'directional');
    const pt = view.lights.find((l) => l.kind === 'point');
    const sp = view.lights.find((l) => l.kind === 'spot');
    const rect = view.lights.find((l) => l.kind === 'rect');

    expect(dir?.shadowFilter).toBe(DirectionalShadowFilterValue.pcfMobile3);
    expect(dir?.lightShaftOcclusion).toBe(true);
    expect(dir?.lightShaftBloom).toBe(true);
    expect(dir?.bloomScale).toBeCloseTo(0.7, 5);
    expect(dir?.color[0]).toBeGreaterThan(0);
    expect(pt?.position).toEqual([12, 3, 4]);
    expect(pt?.castShadow).toBe(true);
    expect(pt?.shadowBiasMode).toBe('constant');
    expect(pt?.shadowBias).toBeCloseTo(0.05, 5);
    expect(pt?.sourceRadius).toBeCloseTo(0.3, 5);
    expect(sp?.volumetricShadowEntity).toBe(Number(spot));
    expect(sp?.castShadow).toBe(true);
    expect(rect?.kind).toBe('rect');
    expect(rect?.rectRange).toBe(12);
    expect(view.fog?.mode).toBe('exp2');
    expect(view.fog?.density).toBeCloseTo(0.015, 5);
    expect(view.fog?.color[1]).toBeCloseTo(0.3, 5);

    // Ensure lightEntities aligns with ranked light order.
    const ptIndex = view.lights.findIndex((l) => l.kind === 'point');
    const sunIndex = view.lights.findIndex((l) => l.kind === 'directional');
    expect(view.lightEntities?.[ptIndex]).toBe(Number(point));
    expect(view.lightEntities?.[sunIndex]).toBe(Number(sun));

    // Dynamic mutation is observed immediately without caching.
    const fogEnt = view.fog?.sourceEntity;
    if (fogEnt !== undefined) {
      world.set(fogEnt as never, Fog, { density: 0.05 }).unwrap();
    }
    const updated = extractWorldViewToKernel(world, { width: 320, height: 180 });
    expect(updated.fog?.density).toBeCloseTo(0.05, 5);
  });

  it('tracks live parent-hierarchy edits, reparenting, multi-camera selection, and RectAreaLight error semantics', () => {
    const world = new World();
    const camA = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: Camera, data: perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    const camB = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: Camera, data: perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }) },
      )
      .unwrap();
    setActiveCamera(world, camA);

    const parentA = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
    const parentB = world.spawn({ component: Transform, data: { pos: [0, 20, 0] } }).unwrap();
    world.addComponent(camB, { component: ChildOf, data: { parent: parentA } }).unwrap();

    // Multi-camera explicit cameraEntity picks camB and evaluates parentA live without propagateTransforms.
    const v1 = extractWorldViewToKernel(world, { width: 100, height: 100, cameraEntity: camB });
    expect(v1.camera.viewHistoryKey).toBe(`camera:${Number(camB)}`);
    expect(v1.camera.position).toEqual([11, 0, 0]);

    // Move parentA in place; must reflect immediately.
    world.set(parentA, Transform, { pos: [30, 0, 0] }).unwrap();
    const v2 = extractWorldViewToKernel(world, { width: 100, height: 100, cameraEntity: camB });
    expect(v2.camera.position).toEqual([31, 0, 0]);

    // Reparent camB -> parentB, then detach ChildOf.
    world.set(camB, ChildOf, { parent: parentB }).unwrap();
    const v3 = extractWorldViewToKernel(world, { width: 100, height: 100, cameraEntity: camB });
    expect(v3.camera.position).toEqual([1, 20, 0]);

    world.removeComponent(camB, ChildOf).unwrap();
    const v4 = extractWorldViewToKernel(world, { width: 100, height: 100, cameraEntity: camB });
    expect(v4.camera.position).toEqual([1, 0, 0]);

    // Invalid RectAreaLight color and range must route errors and omit invalid lights.
    world.spawn({
      component: RectAreaLight,
      data: { color: [-1, 1, 1], width: 2, height: 2, range: 5, intensity: 1 },
    });
    world.spawn({
      component: RectAreaLight,
      data: { color: [1, 1, 1], width: 2, height: 2, range: 0, intensity: 1 },
    });
    world.spawn({
      component: RectAreaLight,
      data: { color: [1, 1, 1], width: 2, height: 2, range: 5, intensity: 2 },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const vErr = extractWorldViewToKernel(world, { width: 100, height: 100 });
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('KernelRenderHost.rect-area-light');
      expect(String(errorSpy.mock.calls[1]?.[0])).toContain('KernelRenderHost.rect-area-light');
      expect(vErr.lights.filter((l) => l.kind === 'rect')).toHaveLength(1);

      // Disabling explicit cameraEntity must fall back to fallback kernel camera (not camA).
      world.addComponent(camB, { component: Disabled, data: {} }).unwrap();
      const vDis = extractWorldViewToKernel(world, { width: 100, height: 100, cameraEntity: camB });
      expect(vDis.camera.viewHistoryKey).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('preserves multi-level parent chains, in-place view inversion, and >16 ranked lightEntities', () => {
    const world = new World();
    const grand = world.spawn({ component: Transform, data: { pos: [100, 0, 0] } }).unwrap();
    const parent = world
      .spawn(
        { component: Transform, data: { pos: [0, 10, 0] } },
        { component: ChildOf, data: { parent: grand } },
      )
      .unwrap();
    const cam = world
      .spawn(
        {
          component: Transform,
          data: { pos: [1, 2, 3], quat: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
        },
        { component: ChildOf, data: { parent } },
        { component: Camera, data: perspective({ fov: 1, aspect: 1.6, near: 0.2, far: 200 }) },
      )
      .unwrap();
    setActiveCamera(world, cam);

    const rootLight = world
      .spawn(
        { component: Transform, data: { pos: [5, 0, 0] } },
        { component: PointLight, data: { color: [1, 1, 1], intensity: 2, range: 10 } },
      )
      .unwrap();
    const pointEntities: number[] = [Number(rootLight)];
    for (let i = 0; i < 18; i++) {
      const ent = world
        .spawn(
          { component: Transform, data: { pos: [101 + i * 2, 12, 3] } },
          { component: PointLight, data: { color: [1, 1, 1], intensity: 2, range: 15 } },
        )
        .unwrap();
      pointEntities.push(Number(ent));
    }

    const view = extractWorldViewToKernel(world, { width: 320, height: 200 });
    expect(view.camera.position).toEqual([101, 12, 3]);
    expect(view.camera.view).toBeDefined();
    expect(view.camera.proj).toBeDefined();
    // view * [101, 12, 3, 1] must map the camera world origin to [0, 0, 0, 1].
    const v = view.camera.view as Float32Array;
    expect(v[0] * 101 + v[4] * 12 + v[8] * 3 + v[12]).toBeCloseTo(0, 4);
    expect(v[1] * 101 + v[5] * 12 + v[9] * 3 + v[13]).toBeCloseTo(0, 4);
    expect(v[2] * 101 + v[6] * 12 + v[10] * 3 + v[14]).toBeCloseTo(0, 4);
    expect(view.lights.length).toBe(19);
    expect(view.lightEntities?.length).toBe(19);
    expect(new Set(view.lightEntities)).toEqual(new Set(pointEntities));
    // Verify each lightEntity maps back to the matching ranked light position.
    for (let i = 0; i < view.lights.length; i++) {
      const ent = view.lightEntities?.[i];
      expect(ent).toBeDefined();
      const expected = world.get(ent as never, Transform).unwrap().pos;
      expect(view.lights[i]?.position?.[0]).toBeCloseTo(expected[0], 4);
    }

    // Subsequent extraction on a root camera with no ChildOf or clearColor must not retain parent chain state.
    const rootCam = world
      .spawn(
        { component: Transform, data: { pos: [-4, 5, -6] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }),
            postProcessing: false,
          },
        },
      )
      .unwrap();
    const rootView = extractWorldViewToKernel(world, {
      width: 100,
      height: 100,
      cameraEntity: rootCam,
    });
    expect(rootView.camera.position).toEqual([-4, 5, -6]);
    expect(rootView.camera.postProcessing).toBe(false);
  });

  it('preserves infiniteFarPlane projection, atmosphereSunLightIndex, and volumetricScatteringIntensity', () => {
    const world = new World();
    const cam = world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 10] } },
        {
          component: Camera,
          data: perspective({
            fov: 1.2,
            aspect: 1.5,
            near: 0.1,
            far: 50000,
            infiniteFarPlane: true,
          }),
        },
      )
      .unwrap();
    setActiveCamera(world, cam);
    world.spawn({
      component: DirectionalLight,
      data: {
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 10,
        atmosphereSunLight: true,
        atmosphereSunLightIndex: 1,
      },
    });
    world.spawn({
      component: DirectionalLight,
      data: {
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 5,
        atmosphereSunLight: false,
        atmosphereSunLightIndex: 0,
      },
    });
    world.spawn(
      { component: Transform, data: { pos: [1, 2, 3] } },
      {
        component: PointLight,
        data: { color: [1, 1, 1], intensity: 2, range: 10, volumetricScatteringIntensity: 0.25 },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [2, 2, 3] } },
      {
        component: SpotLight,
        data: { color: [1, 1, 1], intensity: 2, range: 10, volumetricScatteringIntensity: 0.5 },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [3, 2, 3] } },
      {
        component: RectAreaLight,
        data: {
          color: [1, 1, 1],
          intensity: 2,
          width: 2,
          height: 2,
          range: 10,
          volumetricScatteringIntensity: 0.75,
        },
      },
    );

    const view = extractWorldViewToKernel(world, { width: 300, height: 200 });
    const proj = view.camera.proj as Float32Array;
    expect(proj[10]).toBe(0);
    expect(proj[14]).toBeCloseTo(0.1, 6);
    const dirs = view.lights.filter((l) => l.kind === 'directional');
    expect(dirs.map((d) => d.atmosphereSunLightIndex)).toEqual([1, -1]);
    expect(view.lights.find((l) => l.kind === 'point')?.volumetricScatteringIntensity).toBeCloseTo(
      0.25,
      6,
    );
    expect(view.lights.find((l) => l.kind === 'spot')?.volumetricScatteringIntensity).toBeCloseTo(
      0.5,
      6,
    );
    expect(view.lights.find((l) => l.kind === 'rect')?.volumetricScatteringIntensity).toBeCloseTo(
      0.75,
      6,
    );
  });

  it('reads every Atmosphere schema field on the narrow path and extracts Fog.startDistance', () => {
    const world = new World();
    world.spawn(
      { component: Transform, data: { pos: [0, 2, 10] } },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 3, aspect: 1.5, near: 0.1, far: 200 }),
      },
    );
    world.spawn({
      component: Fog,
      data: { mode: 0, near: 28, far: 240, startDistance: 25 },
    });
    const view = extractWorldViewToKernel(world, { width: 300, height: 200 });
    expect(view.fog?.mode).toBe('exp');
    expect(view.fog?.near).toBe(28);
    expect(view.fog?.far).toBe(240);
    expect(view.fog?.startDistance).toBe(25);

    world.spawn({
      component: Atmosphere,
      data: {
        skyLuminanceFactor: [0.74, 1.1, 1.62],
        aerialPerspectiveStart: 60,
        heightFogContribution: 0.4,
        skyViewSampleCountMin: 6,
        skyViewSampleCountMax: 40,
        rayMarchSampleCountMin: 3,
        rayMarchSampleCountMax: 24,
        rayMarchDistanceToMaxSamplesMeters: 120_000,
        transmittanceSmallFormat: true,
        aerialPerspectiveDepth: 8,
      },
    });
    const rawRead = world[worldRead];
    const readFields = new Set<string>();
    const spyingRead: typeof rawRead = {
      ...rawRead,
      getFieldValue(entity, comp, field) {
        if (comp === Atmosphere) readFields.add(field);
        return rawRead.getFieldValue(entity, comp, field);
      },
      getArrayLength(entity, comp, field) {
        if (comp === Atmosphere) readFields.add(field);
        return rawRead.getArrayLength(entity, comp, field);
      },
      getArrayElement(entity, comp, field, index) {
        if (comp === Atmosphere) readFields.add(field);
        return rawRead.getArrayElement(entity, comp, field, index);
      },
      copyArray(entity, comp, field, target) {
        if (comp === Atmosphere) readFields.add(field);
        return rawRead.copyArray(entity, comp, field, target);
      },
    };
    const captured: Record<string, unknown>[] = [];
    const sync = new EcsAutowireSync();
    const originalRead = world[worldRead];
    Object.defineProperty(world, worldRead, { value: spyingRead, configurable: true });
    try {
      sync.sync(world, {
        supportsCompute: true,
        enableAtmosphereSky: (opts) => {
          captured.push({ ...(opts as Record<string, unknown>) });
          return ok({
            setParams: (next: Record<string, unknown>) => captured.push({ ...next }),
          } as never);
        },
        enableGtao: () => ok({} as never),
        enableSsr: () => ok({} as never),
        enableVolumetricFog: () =>
          ok({
            featureName: 'vf',
            setMedia: () => false,
            configureExtent: () => false,
            setLightFunctionAtlas: () => {},
          } as never),
        setFeatureEnabled: () => true,
      });
    } finally {
      Object.defineProperty(world, worldRead, { value: originalRead, configurable: true });
    }
    for (const field of Object.keys(Atmosphere.fields)) {
      expect(readFields, `Atmosphere.${field} must be read on narrow path`).toContain(field);
    }
    expect(captured.at(-1)?.skyLuminanceFactor).toEqual([
      Math.fround(0.74),
      Math.fround(1.1),
      Math.fround(1.62),
    ]);
    expect(captured.at(-1)?.aerialPerspectiveStartDepth).toBe(60);
    expect(captured.at(-1)?.heightFogContribution).toBeCloseTo(0.4, 5);
    expect(captured.at(-1)?.transmittanceSmallFormat).toBe(true);
    expect(captured.at(-1)?.fastAerialDepth).toBe(8);
  });
});
