import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import {
  ANTIALIAS_TAA,
  Atmosphere,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  BLOOM_QUALITY_LOW,
  Camera,
  CAMERA_EXPOSURE_MODE_AUTO_UE,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Fog,
  FogModeValue,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine/render';
import { Mobility, MobilityKindValue, Name, Transform } from '@forgeax/engine/scene';
import { ok, type AssetGuid, type SceneAsset, type SceneEntity } from '@forgeax/engine/types';
import { alpineEnvironment } from './shared/alpine-lighting.ts';
import { alpineRidgePines, pineModelHeight } from './shared/alpine-field.ts';
import { ALPINE_REFS, ATRIUM_REFS, guidText, PACKAGE_IDS, SCENE_KEYS } from './shared/asset-refs.ts';
import { atriumEnvironment } from './shared/atrium-lighting.ts';
import { unit, type V } from './shared/mesh.ts';
import { alpineExposure, cameras, primarySun } from './shared/scene-defaults.ts';

function environment(alpine: boolean): Record<string, SceneEntity> {
  const { position: pos, target, fovDeg } = alpine ? cameras.A1 : cameras.B1;
  const rotation = quat.fromLookAt(quat.create(), pos, target, [0, 1, 0]);
  const sun = primarySun(alpine);
  const env = alpine ? alpineEnvironment : atriumEnvironment;
  return {
    MainCamera: {
      components: {
        Name: { value: 'MainCamera' },
        Transform: { pos, quat: Array.from(rotation) },
        Camera: {
          ...perspective({
            fov: (fovDeg * Math.PI) / 180,
            aspect: 16 / 9,
            near: alpine ? 0.5 : 0.1,
            far: alpine ? 12000 : 4000,
          }),
          tonemap: TONEMAP_ACES_FILMIC,
          exposure: alpine ? alpineExposure : 1,
          antialias: ANTIALIAS_TAA,
          bloom: alpine ? BLOOM_DISABLED : BLOOM_ENABLED,
          ...(!alpine && {
            bloomQuality: BLOOM_QUALITY_LOW,
            bloomThreshold: atriumEnvironment.cameraBloom.bloomThreshold,
            bloomIntensity: atriumEnvironment.cameraBloom.bloomIntensity,
            exposureMode: CAMERA_EXPOSURE_MODE_AUTO_UE,
            compensationEv: atriumEnvironment.cameraBloom.compensationEv,
            rangeEv: atriumEnvironment.cameraBloom.rangeEv,
            rates: atriumEnvironment.cameraBloom.rates,
          }),
        },
      },
    },
    SunLight: {
      components: {
        Name: { value: 'SunLight' },
        DirectionalLight: {
          direction: unit(sun.direction),
          color: env.sunColor,
          intensity: sun.intensity,
          castShadow: true,
          shadowFilter: DirectionalShadowFilterValue.pcfVogel,
          mapSize: 1024,
          shadowDistance: env.shadowDistance,
          cascadeCount: env.cascadeCount,
          ...sun.shafts,
          lightShaftOverrideDirection: [0, 0, 0],
        },
      },
    },
    Atmosphere: {
      components: {
        Name: { value: 'Atmosphere' },
        Atmosphere: {
          mieScattering: env.atmosphere.mieScattering,
          mieAnisotropy: env.atmosphere.mieAnisotropy,
          sunAngularRadius: env.atmosphere.sunAngularRadius,
          backgroundOnly: false,
        },
      },
    },
    Skylight: {
      components: { Name: { value: 'Skylight' }, Skylight: { intensity: env.skylightIntensity } },
    },
    HeightFog: {
      components: {
        Name: { value: 'HeightFog' },
        Fog: {
          mode: FogModeValue.exp,
          color: env.fog.color,
          density: env.fog.density,
          heightFalloff: env.fog.heightFalloff,
          maxOpacity: env.fog.maxOpacity,
          skyOpacity: env.fog.skyOpacity,
          sunScatter: env.fog.sunScatter,
        },
      },
    },
  };
}

function model(
  name: string,
  ref: AssetGuid,
  pos: V = [0, 0, 0],
  s = 1,
  yaw = 0,
): SceneEntity {
  return {
    components: {
      Name: { value: name },
      Transform: { pos, scale: [s, s, s], quat: Array.from(quat.eulerY(yaw)) },
      Mobility: { kind: MobilityKindValue.static },
      MeshFilter: { assetHandle: guidText(ref) },
      MeshRenderer: { materials: [] },
    },
  };
}

function alpine(): SceneAsset {
  const entities = environment(true);
  entities.ValleyVolumetricFog = {
    components: {
      Name: { value: 'ValleyVolumetricFog' },
      Transform: {
        pos: alpineEnvironment.valleyVolume.pos,
        scale: alpineEnvironment.valleyVolume.scale,
      },
      Mobility: { kind: MobilityKindValue.static },
    },
  };
  for (const part of ['ridge', 'peaks', 'range', 'skirt'] as const)
    entities[part] = model(part, ALPINE_REFS[part]);
  alpineRidgePines.forEach(({ x, y, z, height, variant, yaw }, i) => {
    const name = 'RidgePine' + (i + 1);
    entities[name] = model(name, ALPINE_REFS.pines[variant], [x, y, z], height / pineModelHeight, yaw);
  });
  return { kind: 'scene', entities };
}

function atrium(): SceneAsset {
  const entities = environment(false);
  for (const part of ['hall', 'city', 'floor', 'planter', 'stones'] as const)
    entities[part] = model(part, ATRIUM_REFS[part]);
  entities.AncientTree = model('AncientTree', ATRIUM_REFS.tree, [0, 0.35, 0]);
  entities.FallenLeaves = model('FallenLeaves', ATRIUM_REFS.leaf);
  entities.GardenFlowers = model('GardenFlowers', ATRIUM_REFS.flowers);
  return { kind: 'scene', entities };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.scene,
  name: 'Light Shaft Showcase / Scenes',
  sceneComponents: [
    Name,
    Transform,
    Mobility,
    Camera,
    DirectionalLight,
    Atmosphere,
    Skylight,
    Fog,
    MeshFilter,
    MeshRenderer,
  ],
  build: () => ok({ [SCENE_KEYS.alpine]: alpine(), [SCENE_KEYS.atrium]: atrium() }),
});
