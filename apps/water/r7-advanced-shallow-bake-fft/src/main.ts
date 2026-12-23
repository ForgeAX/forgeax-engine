import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { createApp } from '@forgeax/engine/app/browser';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { quat } from '@forgeax/engine/math';
import { AssetGuid } from '@forgeax/engine/pack/guid';
import {
  ANTIALIAS_TAA,
  Camera,
  CameraView,
  DirectionalLight,
  perspective,
  renderFeatureTextureSource,
  ScreenSpaceReflection,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import {
  WATER_OCEAN_FFT_RESOURCE,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine/water';
import { Terrain } from '@forgeax/engine/terrain';
import type { WaterAdvancedSimulationSource } from '@forgeax/engine/types';
import { appWater } from '@forgeax/engine/water/app';
import {
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftConfig,
} from '@forgeax/engine/water/render';
import { WaterSceneReconcile } from '@forgeax/engine/water/scene';
import { createWaterCameraControls } from '../../camera-controls';
import { dressWaterMuseum } from '../../museum-presentation';
import { dressWaterStage, stageRuntimePanel } from '../../presentation';
import { waterStageNavigation } from '../../stage-catalog';
import { WATER_R7_PACKAGE } from './identity';
import './style.css';
import '../../settings-panel.css';

type Recipe = WaterAdvancedSimulationSource & { readonly kind: 'water-simulation-recipe' };

const node = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing ${id}`);
  return value as T;
};
const checked = (id: string) => node<HTMLInputElement>(id).checked;

async function main() {
  const canvas = node<HTMLCanvasElement>('scene');
  const app = (
    await createApp(
      canvas,
      {
        water: appWater,
        ...(runtimeBinding ? { assetRuntimeBinding: runtimeBinding } : {}),
      },
      {
        ...forgeaxBundlerAdapter(),
        importTransport: createRuntimeAssetImportTransport(runtimeBinding),
      },
    )
  ).unwrap();
  const { world, assets } = app;
  if (!assets) throw new Error('Asset registry unavailable');
  configureRuntimeAssetCatalog(assets, runtimeBinding);
  const guid = (key: string) => AssetGuid.format(AssetGuid.derive(WATER_R7_PACKAGE, key));

  const oceanRecipe = (await assets.load(guid('recipe/ocean'), 'water-simulation-recipe')).unwrap();
  const oceanMaterial = (
    await assets.load(guid('material/water/ocean-active'), 'material')
  ).unwrap();
  const zoneAsset = (await assets.load(guid('zone/reach'), 'water-zone')).unwrap();
  const oceanBodyAsset = (await assets.load(guid('body/ocean'), 'water-body')).unwrap();
  const terrainAsset = (await assets.load(guid('terrain/reach/terrain'), 'terrain')).unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: [-56, 0, -28] } },
      { component: Terrain, data: { asset: terrainAsset } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: WaterZoneInstance, data: { zone: zoneAsset } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [32, 0, 0] } },
      { component: WaterBodyInstance, data: { body: oceanBodyAsset } },
    )
    .unwrap();

  let eye: [number, number, number] = [32, 16, 26];
  let target: [number, number, number] = [32, 0, 0];
  const camera = world
    .spawn(
      {
        component: Transform,
        data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]) },
      },
      {
        component: Camera,
        data: {
          ...perspective({
            fov: (50 * Math.PI) / 180,
            aspect: canvas.clientWidth / Math.max(1, canvas.clientHeight),
            near: 0.1,
            far: 400,
          }),
          antialias: ANTIALIAS_TAA,
          tonemap: TONEMAP_ACES_FILMIC,
        },
      },
      { component: CameraView, data: {} },
      { component: ScreenSpaceReflection, data: {} },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      {
        component: DirectionalLight,
        data: {
          direction: [-0.45, -0.7, -0.55],
          color: [1, 0.96, 0.9],
          intensity: 3.2,
          castShadow: true,
        },
      },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: Skylight, data: { intensity: 1 } },
    )
    .unwrap();

  const recipeAsset = assets.read(oceanRecipe).unwrap() as Recipe;
  const patchConfig = recipeAsset.oceanPatchConfig;
  if (!patchConfig || patchConfig.algorithm !== 'ocean-spectrum-fft/2') {
    throw new Error('Expected ocean-spectrum-fft/2 recipe');
  }
  const fftConfig: WaterOceanFftConfig = {
    fftResolution: patchConfig.fftResolution,
    domainLengthM: patchConfig.domainLengthM,
    normalDomainSizeM: patchConfig.normalDomainSizeM,
    gravityMPerSec2: patchConfig.gravityMPerSec2,
    phillipsAmplitude: patchConfig.phillipsAmplitude,
    windAngleDegrees: patchConfig.windAngleDegrees,
    windSpeedMPerSec: patchConfig.windSpeedMPerSec,
    windAlignment: patchConfig.windAlignment,
    timeScale: patchConfig.timeScale,
  };
  let oceanTimeSeconds = 0;
  const oceanRevision = assets.revision(oceanRecipe).unwrap();
  world.insertResource(WATER_OCEAN_FFT_RESOURCE, {
    enabled: true,
    paused: false,
    config: fftConfig,
    timeSeconds: oceanTimeSeconds,
    revision: oceanRevision,
    noiseTextureGuid: patchConfig.noiseTextureGuid,
  });
  assets
    .update(oceanMaterial, {
      values: {
        ...assets.read(oceanMaterial).unwrap().values,
        waterOceanPatchTexture: {
          source: renderFeatureTextureSource(WATER_OCEAN_FFT_KERNEL_FEATURE),
        },
      },
    })
    .unwrap();

  const updateOcean = defineSystem({
    name: 'waterR7OceanPatchUpdate',
    after: [WaterSceneReconcile],
    queries: [],
    fn: () => {
      const dt = world.getResource(Time).delta;
      const enabled = checked('ocean-enabled');
      const paused = checked('ocean-pause');
      if (enabled && !paused) {
        oceanTimeSeconds += dt;
      }
      world.insertResource(WATER_OCEAN_FFT_RESOURCE, {
        enabled,
        paused,
        config: fftConfig,
        timeSeconds: oceanTimeSeconds,
        revision: oceanRevision,
        noiseTextureGuid: patchConfig.noiseTextureGuid,
      });
    },
  });
  world.addSystem(Update, updateOcean).unwrap();

  createWaterCameraControls({
    app,
    canvas,
    readPose: () => ({ eye, target }),
    writePose: (pose) => {
      eye = [...pose.eye];
      target = [...pose.target];
      world
        .set(camera, Transform, {
          pos: eye,
          quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
        })
        .unwrap();
    },
  });
  await dressWaterStage(app, [32, 0, 0], 1, 'laboratory');
  await dressWaterMuseum(app, [32, -4.8, 0], [86, 15, 74]);
  waterStageNavigation('R7');
  stageRuntimePanel(app, node('panel'), 'R7 Ocean FFT');
  app.start().unwrap();
}

void main();
