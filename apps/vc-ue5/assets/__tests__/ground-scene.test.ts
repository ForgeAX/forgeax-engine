import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ueCloudRefs } from '@forgeax-assets/ue-volumetric-clouds/references';
import { ANTIALIAS_TSR, CAMERA_EXPOSURE_MODE_AUTO } from '@forgeax/engine/render';
import { cloudDemoSky, cloudDemoLens } from '@forgeax-assets/ue-volumetric-clouds/demo/scene';
import { GROUND_ENTITY_KEYS, groundReferenceScene } from '../ground-scene.ts';
import { terrainRefs } from '../terrain.pack.ts';
import { evaluateFigure8OrbitPose, WALL_BASE_FX } from '../camera-controller.ts';
import { cameraPoseToTransform } from '@forgeax-assets/ue-volumetric-clouds/demo/camera';
import { REFERENCE_VERTICAL_FOV } from '../terrain.ts';
const { entities } = groundReferenceScene({
  ground: terrainRefs.ground.$asset,
  groundMaterial: 'grid',
  cubeMesh: 'cube',
  wallBodyMaterial: 'body',
  wallTrimMaterial: 'trim',
  mountainRange: terrainRefs.mountainRange.$asset,
  mountainMaterial: terrainRefs.mountainMaterial.$asset,
  lakeBed: terrainRefs.lakeBed.$asset,
  conifers: terrainRefs.conifers.$asset,
  rocks: terrainRefs.rocks.$asset,
  conifersMaterial: terrainRefs.conifersMaterial.$asset,
  rocksMaterial: terrainRefs.rocksMaterial.$asset,
  lakeBedMaterial: terrainRefs.lakeBedMaterial.$asset,
  waterZone: terrainRefs.waterZone.$asset,
  waterLake: terrainRefs.waterLake.$asset,
  glassTower: terrainRefs.glassTower.$asset,
  glassMonolith: terrainRefs.glassMonolith.$asset,
  glassTowerMaterial: terrainRefs.glassTowerMaterial.$asset,
  silhouetteSpire: terrainRefs.silhouetteSpire.$asset,
  beaconTower: terrainRefs.beaconTower.$asset,
  spireMaterial: terrainRefs.spireMaterial.$asset,
});
it('uses the CloudDemo lens and sky while preserving the ground and depth fixture', () => {
  assert.deepEqual(Object.keys(entities), GROUND_ENTITY_KEYS);
  assert.deepEqual(
    entities.camera.components.Transform,
    cameraPoseToTransform(evaluateFigure8OrbitPose(Math.PI)),
  );
  assert.deepEqual(
    entities.camera.components.Camera,
    cloudDemoLens({
      fov: REFERENCE_VERTICAL_FOV,
      antialias: ANTIALIAS_TSR,
      exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
    }).Camera,
  );
  assert.deepEqual(entities.ground.components.Transform.pos, [
    WALL_BASE_FX[0],
    -0.005,
    WALL_BASE_FX[2],
  ]);
  assert.deepEqual(entities.wallMain.components.Transform.scale, [1, 7.5, 12]);
  assert.deepEqual(entities.wallMain.components.MeshRenderer.materials, ['body']);
  for (const k of ['wallPillarL', 'wallPillarR', 'wallCoping', 'wallPlinth'] as const)
    assert.deepEqual(entities[k].components.MeshRenderer.materials, ['trim']);
  assert.equal(entities.ground.components.MeshFilter.assetHandle, terrainRefs.ground.$asset);

  const { sun, skylight, atmosphere, cloud } = entities;
  assert.deepEqual({ sun, skylight, atmosphere, cloud }, cloudDemoSky());
});
it('binds the compressed UE instance and blue noise before the first runtime update', () => {
  const { VolumetricCloudLayer: layer, VolumetricCloudRendering: rendering } =
    entities.cloud.components;
  assert.equal(layer.material, ueCloudRefs.material.$asset);
  assert.equal(layer.materialInstance, ueCloudRefs.compressed.$asset);
  assert.equal(rendering.blueNoise, ueCloudRefs.blueNoise.$asset);
  assert.equal(rendering.mode, 0);
  assert.equal(rendering.upsamplingMode, 4);
});

it('restores the 26 scene entities with the lake, lights, glass and spire bound to the terrain pack', () => {
  assert.equal(Object.keys(entities).length, 26);
  assert.deepEqual(entities.lakeBed.components.WaterTerrainProvider, {});
  assert.equal(entities.waterZone.components.WaterZoneInstance.zone, terrainRefs.waterZone.$asset);
  assert.equal(entities.waterLake.components.WaterBodyInstance.body, terrainRefs.waterLake.$asset);
  for (const name of [
    'glassTower',
    'glassMonolith',
    'lakeBed',
    'rocks',
    'conifers',
    'beaconTower',
    'mountainRange',
    'silhouetteSpire',
  ] as const) {
    assert.equal(entities[name].components.MeshFilter.assetHandle, terrainRefs[name].$asset);
  }
  assert.deepEqual(entities.glassTower.components.MeshRenderer.materials, [
    terrainRefs.glassTowerMaterial.$asset,
  ]);
  assert.equal(entities.spotLight.components.SpotLight.castShadow, true);
});
