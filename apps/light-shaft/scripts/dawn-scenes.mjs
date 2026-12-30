import assert from 'node:assert/strict';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { World } from '@forgeax/engine/ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine/geometry';
import * as render from '@forgeax/engine/render';
import { defaultAssetDecoderContributions } from '@forgeax/engine/runtime';
import {
  ChildOf, Children, Mobility, Name, Transform, WaterBodyInstance,
  sceneEntity, worldResolveSceneEntity,
} from '@forgeax/engine/scene';
import { RenderQueue } from '@forgeax/engine/types';
import { waterAssetDecoderContributions } from '@forgeax/engine/water';
import { alpineEnvironment } from '../assets/shared/alpine-lighting.ts';
import { assetGuid, guidText, SCENE_KEYS } from '../assets/shared/asset-refs.ts';
import { atriumEnvironment } from '../assets/shared/atrium-lighting.ts';
import { unit } from '../assets/shared/mesh.ts';
import { alpineExposure, primarySun } from '../assets/shared/scene-defaults.ts';

const packs = ['alpine-terrain', 'alpine-pine', 'atrium-architecture', 'atrium-floor', 'atrium-tree'];

import { resolveRenderQualityBudgets } from '@forgeax/engine/render-kernel';

export const HIGH_QUALITY_GROUPS = Object.freeze({
  resolution: 'high',
  shadows: 'high',
  ambientOcclusion: 'high',
  reflections: 'high',
  globalIllumination: 'high',
  volumetrics: 'high',
  textures: 'high',
  shading: 'high',
});

export const DEFAULT_MAIN_TAA_LIGHT_SHAFTS_PROFILE = Object.freeze({
  enabled: true,
  downSampleFactor: 2,
  blurPasses: 3,
  numSamples: 12,
  firstPassDistance: 0.1,
});

export function createMainTaaProfile(options = {}) {
  const {
    base = render.DEFAULT_STANDARD_PROFILE,
    renderPath = 'deferred',
    renderScale = 1,
    lightShafts = {},
  } = options;
  const clampedScale = Number(Math.min(1, Math.max(0.5, renderScale)).toFixed(4));
  const quality = resolveRenderQualityBudgets(
    HIGH_QUALITY_GROUPS,
    clampedScale < 0.999 ? { resolutionScale: clampedScale } : undefined,
  );
  const merged = { ...DEFAULT_MAIN_TAA_LIGHT_SHAFTS_PROFILE, ...lightShafts };
  const cleanLightShafts = {
    enabled: merged.enabled,
    downSampleFactor: merged.downSampleFactor,
    blurPasses: merged.blurPasses,
    numSamples: merged.numSamples,
    firstPassDistance: merged.firstPassDistance,
  };
  return {
    ...render.DEFAULT_STANDARD_PROFILE,
    ...base,
    renderPath,
    quality,
    atmosphere: { ...(base.atmosphere ?? {}), aerialPerspectiveQuality: 'fast' },
    ambientOcclusion: {
      ...render.DEFAULT_STANDARD_PROFILE.ambientOcclusion,
      ...(base.ambientOcclusion ?? {}),
      enabled: false,
    },
    lightShafts: cleanLightShafts,
  };
}

export const S2_LIVE_EDIT_SPEC = Object.freeze({
  stationaryWarmupFrames: 150,
  initialBloom: Object.freeze({
    bloomScale: 0.35,
    bloomThreshold: 0.8,
    bloomMaxBrightness: 16,
    bloomTint: [0.98, 0.90, 0.43],
  }),
  hotBloomTintEdit: Object.freeze({
    bloomScale: 1.15,
    bloomThreshold: 0.45,
    bloomTint: [0.15, 0.88, 1.0],
  }),
  hotDepthRangeEdit: Object.freeze({
    occlusionDepthRange: 30,
  }),
  occlusionDarkEndpoint: 0.04,
  occlusionBrightEndpoint: 0.78,
  occlusionReleaseCheckFrames: Object.freeze([1, 4, 8, 12, 20, 36, 60]),
});

export const S3_CONFIGS = Object.freeze([
  {
    id: 's3-1-native-taa',
    label: 'Native TAA (renderScale=1.0)',
    antialias: render.ANTIALIAS_TAA,
    antialiasName: 'taa',
    renderScale: 1.0,
    isTemporal: true,
    expectHistoryReadOnly: true,
  },
  {
    id: 's3-2-temporal-upscaler-075',
    label: 'Temporal Upscaler (renderScale=0.75)',
    antialias: render.ANTIALIAS_TEMPORAL_UPSCALER,
    antialiasName: 'temporal-upscaler',
    renderScale: 0.75,
    isTemporal: true,
    expectHistoryReadOnly: true,
  },
  {
    id: 's3-3a-none-075',
    label: 'None AA (renderScale=0.75)',
    antialias: render.ANTIALIAS_NONE,
    antialiasName: 'none',
    renderScale: 0.75,
    isTemporal: false,
    expectHistoryReadOnly: false,
  },
  {
    id: 's3-3b-fxaa-075',
    label: 'FXAA (renderScale=0.75)',
    antialias: render.ANTIALIAS_FXAA,
    antialiasName: 'fxaa',
    renderScale: 0.75,
    isTemporal: false,
    expectHistoryReadOnly: false,
  },
]);

export const S4_MANUAL_EXPOSURES = Object.freeze([0.25, 1.0, 4.0]);

export async function buildScenes(report = {}) {
  const assets = new AssetRegistry();
  const installedKinds = new Set();
  for (const { kind, decoder } of [
    ...defaultAssetDecoderContributions,
    ...waterAssetDecoderContributions,
  ]) {
    if (installedKinds.has(kind)) continue;
    installedKinds.add(kind);
    assets.installDecoder(kind, decoder);
  }
  const world = new World({ assets });
  const { default: scenes } = await import('../assets/scene.pack.ts');
  // definePack retains field descriptions. ECS needs the original component tokens.
  const tokens = { ...render, Name, Transform, Mobility };
  const components = scenes.sceneComponents.map(({ name }) => tokens[name]);
  for (const component of [
    ...components,
    render.SceneInstance,
    render.VolumetricFog,
    render.DepthOfField,
    WaterBodyInstance,
    ChildOf,
    Children,
  ]) {
    world.components.register(component).unwrap();
  }

  // In-memory assets use registry handles in place of the cooked GUID references.
  const handles = new Map();
  function handle(ref) {
    const guid = typeof ref === 'string' ? ref : guidText(ref);
    assert.ok(handles.has(guid), 'Unresolved asset ' + guid);
    return handles.get(guid);
  }
  for (const name of packs) {
    const { default: pack } = await import('../assets/packs/' + name + '.pack.ts');
    const entries = Object.entries((await pack.build()).unwrap());
    report[name] = entries.length;
    for (const kind of ['texture', 'material', 'mesh']) {
      for (const [key, asset] of entries) {
        if (asset.kind !== kind) continue;
        if (kind === 'material') {
          for (const [field, ref] of Object.entries(asset.values)) {
            if (field.endsWith('Texture') && typeof ref === 'string') asset.values[field] = handle(ref);
          }
        }
        if (kind === 'mesh') {
          for (const slot of asset.materialSlots) {
            if (slot.defaultMaterial !== undefined) slot.defaultMaterial = handle(slot.defaultMaterial);
          }
        }
        const created = assets.create(asset);
        if (!created.ok) throw new Error(name + '/' + key + ': ' + JSON.stringify(created.error));
        handles.set(guidText(assetGuid(pack.packageId, key)), created.value);
      }
    }
  }
  const built = (await scenes.build()).unwrap();
  function instantiate(name) {
    const scene = structuredClone(built[SCENE_KEYS[name]]);
    for (const { components: entityComponents } of Object.values(scene.entities)) {
      const filter = entityComponents.MeshFilter;
      if (filter) filter.assetHandle = handle(filter.assetHandle);
    }
    const created = assets.create(scene);
    if (!created.ok) throw new Error(SCENE_KEYS[name] + ': ' + JSON.stringify(created.error));
    const source = created.value;
    const root = assets.instantiate(source, world).unwrap();
    // Registry-created scenes are anonymous, even when the pack has a key.
    const resolve = entityName => worldResolveSceneEntity(world, root, sceneEntity('', entityName)).unwrap();
    const sun = resolve('SunLight');
    const camera = resolve('MainCamera');
    const atmosphere = resolve('Atmosphere');
    const fog = resolve('HeightFog');
    const skylight = resolve('Skylight');
    const volume = name === 'alpine' ? resolve('ValleyVolumetricFog') : fog;
    report[SCENE_KEYS[name]] = Object.keys(scene.entities).length;
    return {
      name,
      root,
      sun,
      camera,
      atmosphere,
      fog,
      skylight,
      volume,
      atmosphereData: structuredClone(world.get(atmosphere, render.Atmosphere).unwrap()),
      fogData: structuredClone(world.get(fog, render.Fog).unwrap()),
    };
  }
  return { world, assets, instantiate };
}

/**
 * Configures S1 canonical light-shaft baseline on `alpine` or `atrium`
 * (`Atmosphere` + `HeightFog` + Main `TAA` + `Occlusion(darkness=0.05, range=1000)` +
 *  `Bloom(scale=0.35, threshold=0.8)` on Alpine; corridor pillars + AutoExposure on Atrium).
 */
export function configureS1Baseline(world, active, options = {}) {
  const isAlpine = active.name === 'alpine';
  const baseline = primarySun(isAlpine);
  const {
    antialias = render.ANTIALIAS_TAA,
    exposureMode = isAlpine ? 'manual' : 'auto',
    manualExposure = isAlpine ? alpineExposure : 1.0,
    historyVersion,
  } = options;

  world.set(active.sun, render.DirectionalLight, {
    direction: unit(baseline.direction),
    intensity: baseline.intensity,
    lightShaftOcclusion: true,
    occlusionMaskDarkness: 0.05,
    occlusionDepthRange: isAlpine ? 1000 : 58,
    lightShaftBloom: true,
    bloomScale: isAlpine ? 0.35 : 0.55,
    bloomThreshold: isAlpine ? 0.8 : 0.49,
    bloomMaxBrightness: isAlpine ? 16 : 5.5,
    bloomTint: [...baseline.shafts.bloomTint],
    lightShaftOverrideDirection: [0, 0, 0],
  }).unwrap();

  world.set(active.camera, render.Camera, {
    antialias,
    exposureMode:
      exposureMode === 'auto'
        ? render.CAMERA_EXPOSURE_MODE_AUTO
        : render.CAMERA_EXPOSURE_MODE_MANUAL,
    exposure: manualExposure,
    ...(historyVersion !== undefined ? { historyVersion } : {}),
  }).unwrap();
}

/**
 * Applies one of the S3 configurations (`Native TAA`, `Temporal Upscaler 0.75`, `none 0.75`, `fxaa 0.75`)
 * to both `Camera` and `Renderer` profile.
 */
export function applyS3Config(world, active, renderer, config, historyVersion) {
  configureS1Baseline(world, active, {
    antialias: config.antialias,
    exposureMode: 'manual',
    manualExposure: active.name === 'alpine' ? alpineExposure : 0.85,
    historyVersion,
  });
  const profile = createMainTaaProfile({
    base: renderer.inspect().profile,
    renderPath: 'deferred',
    renderScale: config.renderScale,
  });
  renderer.setProfile(profile).unwrap();
  return profile;
}

/**
 * Configures S4 exposure & scene radiance state for View.PreExposure invariance checks.
 * When `radianceScale` != 1, scales all scene light sources (`SunLight` + `Skylight`)
 * reciprocally so `L_linear * exposure` stays invariant while `View.PreExposure` shifts.
 */
export function applyS4ExposureState(world, active, options = {}) {
  const isAlpine = active.name === 'alpine';
  const baseline = primarySun(isAlpine);
  const env = isAlpine ? alpineEnvironment : atriumEnvironment;
  const {
    mode = 'manual',
    manualExposure = 1.0,
    radianceScale = 1.0,
    antialias = render.ANTIALIAS_TAA,
    historyVersion,
  } = options;

  world.set(active.sun, render.DirectionalLight, {
    direction: unit(baseline.direction),
    intensity: baseline.intensity * radianceScale,
    lightShaftOcclusion: true,
    occlusionMaskDarkness: 0.05,
    occlusionDepthRange: isAlpine ? 1000 : 58,
    lightShaftBloom: true,
    bloomScale: 0.42,
    bloomThreshold: 0.65,
    bloomMaxBrightness: 16,
    bloomTint: [1.0, 0.92, 0.62],
    lightShaftOverrideDirection: [0, 0, 0],
  }).unwrap();

  world.set(active.skylight, render.Skylight, {
    intensity: env.skylightIntensity * radianceScale,
  }).unwrap();

  world.set(active.camera, render.Camera, {
    antialias,
    exposureMode:
      mode === 'auto'
        ? render.CAMERA_EXPOSURE_MODE_AUTO
        : render.CAMERA_EXPOSURE_MODE_MANUAL,
    exposure: manualExposure,
    compensationEv: isAlpine ? -0.3 : atriumEnvironment.cameraBloom.compensationEv,
    minBrightness: atriumEnvironment.cameraBloom.minBrightness,
    maxBrightness: atriumEnvironment.cameraBloom.maxBrightness,
    rates: atriumEnvironment.cameraBloom.rates,
    ...(historyVersion !== undefined ? { historyVersion } : {}),
  }).unwrap();
}

/**
 * Builds the S5 multi-directional-light Bloom rig:
 * - Light 0 (`active.sun`): primary warm-gold backlight facing camera (`w > 0`)
 * - Lights 1..3: 3 distinct visible backlight directional lights (`w > 0`)
 * - Light 4: 5th visible foreground directional light (`w > 0`, overflow past `MAX_LIGHT_SHAFT_BLOOM_LIGHTS = 4`)
 * - Light 5: behind-camera directional light (`w <= 1e-6`, must be backface-culled)
 */
export function spawnS5MultiLightRig(world, active) {
  world.set(active.sun, render.DirectionalLight, {
    direction: unit([-0.108, -0.199, 0.974]),
    color: [1.0, 0.95, 0.85],
    intensity: 8.5,
    lightShaftOcclusion: true,
    occlusionMaskDarkness: 0.08,
    occlusionDepthRange: 1000,
    lightShaftBloom: true,
    bloomScale: 0.28,
    bloomThreshold: 0.55,
    bloomMaxBrightness: 16,
    bloomTint: [1.0, 0.85, 0.45],
    lightShaftOverrideDirection: [0, 0, 0],
  }).unwrap();

  const extraSpecs = [
    {
      name: 'ShaftBloomLight1_Cyan',
      direction: unit([0.095, -0.215, 0.972]),
      color: [0.85, 0.96, 1.0],
      intensity: 4.2,
      bloomScale: 0.26,
      bloomTint: [0.35, 0.85, 1.0],
    },
    {
      name: 'ShaftBloomLight2_Rose',
      direction: unit([-0.175, -0.265, 0.948]),
      color: [1.0, 0.88, 0.92],
      intensity: 3.8,
      bloomScale: 0.24,
      bloomTint: [1.0, 0.45, 0.65],
    },
    {
      name: 'ShaftBloomLight3_Emerald',
      direction: unit([0.155, -0.165, 0.974]),
      color: [0.88, 1.0, 0.90],
      intensity: 3.5,
      bloomScale: 0.24,
      bloomTint: [0.45, 1.0, 0.60],
    },
    {
      name: 'ShaftBloomLight4_Overflow5th',
      direction: unit([0.01, -0.245, 0.969]),
      color: [0.96, 0.86, 1.0],
      intensity: 3.2,
      bloomScale: 0.30,
      bloomTint: [0.90, 0.35, 1.0],
    },
    {
      name: 'ShaftBloomLight5_BehindCamera',
      // Camera looks toward -Z; light traveling toward -Z puts the sun disc at +Z behind the camera (w < 0).
      direction: unit([0.04, -0.15, -0.988]),
      color: [1.0, 0.5, 0.5],
      intensity: 5.0,
      bloomScale: 0.50,
      bloomTint: [1.0, 0.2, 0.2],
    },
  ];

  const spawned = extraSpecs.map(spec =>
    world.spawn(
      { component: Name, data: { value: spec.name } },
      {
        component: render.DirectionalLight,
        data: {
          direction: spec.direction,
          color: spec.color,
          intensity: spec.intensity,
          castShadow: false,
          lightShaftOcclusion: false,
          occlusionMaskDarkness: 0.5,
          occlusionDepthRange: 1000,
          lightShaftBloom: true,
          bloomScale: spec.bloomScale,
          bloomThreshold: 0.55,
          bloomMaxBrightness: 16,
          bloomTint: spec.bloomTint,
          lightShaftOverrideDirection: [0, 0, 0],
        },
      },
    ).unwrap(),
  );

  return {
    spawned,
    totalSubmittedLights: 1 + spawned.length,
    foregroundVisibleLights: 5,
    behindCameraLights: 1,
    expectedActiveBloomLights: 4,
    cleanup() {
      for (const entity of spawned) {
        world.despawn(entity).unwrap();
      }
    },
  };
}

function makeWaterOceanAsset(baseHeightM = 0.42) {
  const mkPt = (inputKey, x, z) => ({
    inputKey,
    interpolationMode: 'linear',
    rotationQuat: [0, 0, 0, 1],
    positionM: [x, 0, z],
    arriveTangentM: [0, 0, 0],
    leaveTangentM: [0, 0, 0],
    up: [0, 1, 0],
    rollAngle: 0,
    angleUnit: 'degrees',
    widthM: 8,
    depthM: 2.5,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [mkPt(0, -16, -16), mkPt(1, 16, -16), mkPt(2, 16, 16), mkPt(3, -16, 16)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM,
    overlapPriority: 0,
    maxWaveHeightM: 0.12,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-16, -16],
      [16, -16],
      [16, 16],
      [-16, 16],
    ],
    oceanExtentM: [32, 32],
    oceanCenterM: [0, 0],
  };
}

/**
 * Spawns S6-4 Water (WaterBodyInstance SLW + dielectric transmissive water slab)
 * and alpha-blended transparent glass panes inside the scene, returning a `cleanup()` callback.
 */
export function spawnS6WaterAndTransparentObjects(world, assets) {
  const waterBodyHandle = assets.create(makeWaterOceanAsset(0.42)).unwrap();
  const waterPlaneMesh = assets.create(createPlaneGeometry(14, 14, 8, 8).unwrap()).unwrap();
  const glassPaneMesh = assets.create(createBoxGeometry(3.4, 3.2, 0.08).unwrap()).unwrap();

  const transmissiveWaterMat = assets.create(
    render.Materials.standard({
      baseColor: [0.08, 0.34, 0.46, 1],
      metallic: 0,
      roughness: 0.04,
      transmission: 0.84,
      ior: 1.333,
      thickness: 1.2,
      attenuationColor: [0.16, 0.62, 0.74],
      attenuationDistance: 3.0,
    }),
  ).unwrap();

  const transparentGlassMat = assets.create(
    render.Materials.unlit([0.74, 0.90, 1.0, 0.36], {
      queue: RenderQueue.Transparent,
      renderState: {
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
        depthWriteEnabled: false,
        cullMode: 'none',
      },
    }),
  ).unwrap();

  const entities = [
    world.spawn(
      { component: Name, data: { value: 'S6WaterBodySLW' } },
      { component: Transform, data: { pos: [0, 0, 2] } },
      { component: WaterBodyInstance, data: { body: waterBodyHandle } },
    ).unwrap(),
    world.spawn(
      { component: Name, data: { value: 'S6TransmissiveWaterBasin' } },
      {
        component: Transform,
        data: {
          pos: [0, 0.45, 5.2],
          quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
        },
      },
      { component: render.MeshFilter, data: { assetHandle: waterPlaneMesh } },
      { component: render.MeshRenderer, data: { materials: [transmissiveWaterMat] } },
    ).unwrap(),
    world.spawn(
      { component: Name, data: { value: 'S6TransparentGlassLeft' } },
      { component: Transform, data: { pos: [-1.9, 2.4, 6.4] } },
      { component: render.MeshFilter, data: { assetHandle: glassPaneMesh } },
      { component: render.MeshRenderer, data: { materials: [transparentGlassMat] } },
    ).unwrap(),
    world.spawn(
      { component: Name, data: { value: 'S6TransparentGlassRight' } },
      { component: Transform, data: { pos: [1.9, 2.4, 7.6] } },
      { component: render.MeshFilter, data: { assetHandle: glassPaneMesh } },
      { component: render.MeshRenderer, data: { materials: [transparentGlassMat] } },
    ).unwrap(),
  ];

  return {
    entities,
    cleanup() {
      for (const entity of entities) {
        world.despawn(entity).unwrap();
      }
    },
  };
}

/**
 * Spawns a deterministic Froxel VolumetricFog entity bound to `active.sun`
 * (used in S6-3 `AnalyticFog` + `VolumetricFog` without `Atmosphere`).
 */
export function spawnVolumetricFogVolume(world, active) {
  const isAlpine = active.name === 'alpine';
  const entity = world.spawn(
    { component: Name, data: { value: 'S6FroxelVolumetricFog' } },
    {
      component: render.VolumetricFog,
      data: {
        light: active.sun,
        sampling: render.VolumetricFogSamplingValue.uniform,
        boundsMin: isAlpine ? [0, 12.5, -50] : [-10, 0, -12],
        boundsMax: isAlpine ? [220, 77.5, 130] : [10, 14, 14],
        extinction: isAlpine ? [0.00032, 0.00032, 0.00032] : [0.0045, 0.0045, 0.0045],
        albedo: isAlpine ? [0.55, 0.65, 0.78] : [0.92, 0.95, 1],
        emission: [0, 0, 0],
        anisotropy: isAlpine ? 0.62 : 0.55,
        maxDistance: isAlpine ? 600 : 60,
      },
    },
  ).unwrap();
  return {
    entity,
    cleanup() {
      world.despawn(entity).unwrap();
    },
  };
}
