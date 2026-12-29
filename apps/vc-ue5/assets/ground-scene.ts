import { cameraPoseToTransform } from '@forgeax-assets/ue-volumetric-clouds/demo/camera';
import {
  WALL_BASE_FX,
  WALL_BASE_YAW_RAD,
  WALL_RIGHT_FX,
  evaluateFigure8OrbitPose,
} from './camera-controller.ts';
import { Name, Transform } from '@forgeax/engine/scene';
import {
  Camera,
  DirectionalLight,
  PlanarReflection,
  PointLight,
  SpotLight,
  RectAreaLight,
  Fog,
  LensEffects,
  Skylight,
  Atmosphere,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
  AmbientOcclusion,
  ScreenSpaceReflection,
  ANTIALIAS_TSR,
  CAMERA_EXPOSURE_MODE_AUTO,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '@forgeax/engine/render';
import { quat } from '@forgeax/engine/math';
import { cloudDemoLens, cloudDemoSky } from '@forgeax-assets/ue-volumetric-clouds/demo/scene';
import type { SceneAsset } from '@forgeax/engine/types';
import { WaterBodyInstance, WaterZoneInstance, WaterTerrainProvider } from '@forgeax/engine/water';
import {
  SLW_LAKE_BOUNDS,
  BEACON_TOWER_POS,
  GLASS_MONOLITH_POS,
  POINT_LIGHT_POS,
  RECT_LIGHT_POS,
  REFERENCE_VERTICAL_FOV,
  SECONDARY_SUN_DIRECTION,
  SILHOUETTE_SPIRE_POS,
  SPOT_LIGHT_DIRECTION,
  SPOT_LIGHT_POS,
  TRANSLUCENT_TOWER_POS,
} from './terrain.ts';
export const GROUND_SCENE_KEY = 'scene/ground-reference';
export const GROUND_SCENE_COMPONENTS = [
  Name,
  Transform,
  Camera,
  DirectionalLight,
  PlanarReflection,
  PointLight,
  SpotLight,
  RectAreaLight,
  Fog,
  LensEffects,
  Skylight,
  Atmosphere,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
  AmbientOcclusion,
  ScreenSpaceReflection,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  WaterTerrainProvider,
  WaterZoneInstance,
  WaterBodyInstance,
] as const;
export const GROUND_ENTITY_KEYS = [
  'camera',
  'ground',
  'wallMain',
  'wallPillarL',
  'wallPillarR',
  'wallCoping',
  'wallPlinth',
  'mountainRange',
  'waterZone',
  'waterLake',
  'lakeBed',
  'conifers',
  'rocks',
  'glassTower',
  'glassMonolith',
  'silhouetteSpire',
  'beaconTower',
  'spotLight',
  'pointLight',
  'rectLight',
  'valleyFog',
  'sun',
  'sun2',
  'skylight',
  'atmosphere',
  'cloud',
] as const;

/**
 * Wall quaternion rotating local +X (thickness) along `WALL_FORWARD_FX` and
 * local +Z (width) along `WALL_RIGHT_FX` around +Y.
 */
const WALL_QUAT = (() => {
  // For rotation around +Y by angle a:
  //   local +X -> (cos a, 0, -sin a), local +Z -> (sin a, 0, cos a).
  // Setting a = -WALL_BASE_YAW_RAD maps local +X -> (cos yaw, 0, sin yaw) = WALL_FORWARD_FX
  // and local +Z -> (-sin yaw, 0, cos yaw) = WALL_RIGHT_FX!
  const q = quat.fromAxisAngle(quat.create(), [0, 1, 0], -WALL_BASE_YAW_RAD);
  return [q[0], q[1], q[2], q[3]] as const;
})();

function wallPartPos(rightMeters: number, yMeters: number): readonly [number, number, number] {
  return [
    WALL_BASE_FX[0] + WALL_RIGHT_FX[0] * rightMeters,
    WALL_BASE_FX[1] + yMeters,
    WALL_BASE_FX[2] + WALL_RIGHT_FX[2] * rightMeters,
  ];
}

const UPWARD_RECT_QUAT = (() => {
  const q = quat.fromAxisAngle(quat.create(), [1, 0, 0], -Math.PI / 2);
  return [q[0], q[1], q[2], q[3]] as const;
})();

export interface GroundSceneReferences {
  readonly ground: string;
  readonly groundMaterial: string;
  readonly cubeMesh: string;
  readonly wallBodyMaterial: string;
  readonly wallTrimMaterial: string;
  readonly mountainRange: string;
  readonly mountainMaterial: string;
  readonly lakeBed: string;
  readonly conifers: string;
  readonly rocks: string;
  readonly conifersMaterial: string;
  readonly rocksMaterial: string;
  readonly lakeBedMaterial: string;
  readonly waterZone: string;
  readonly waterLake: string;
  readonly glassTower: string;
  readonly glassMonolith: string;
  readonly glassTowerMaterial: string;
  readonly silhouetteSpire: string;
  readonly beaconTower: string;
  readonly spireMaterial: string;
}

/** The formal preview and the running Demo instantiate this same authored Scene. */
export function groundReferenceScene(refs: GroundSceneReferences) {
  const { sun, skylight, atmosphere, cloud } = cloudDemoSky();
  return {
    kind: 'scene',
    entities: {
      camera: {
        components: {
          Name: { value: 'Simulation Blank ground camera' },
          Transform: cameraPoseToTransform(evaluateFigure8OrbitPose(Math.PI)),
          PlanarReflection: {
            normal: [0, 1, 0],
            distance: -SLW_LAKE_BOUNDS.surfaceY,
            resolutionScale: 0.5,
            prefilterRoughness: 0.008,
            distortion: 3,
            captureExtraFovDegrees: 6,
            generateMipmaps: false,
          },
          ...cloudDemoLens({
            fov: REFERENCE_VERTICAL_FOV,
            antialias: ANTIALIAS_TSR,
            exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
          }),
        },
      },
      ground: {
        components: {
          Name: { value: 'SimBlank_Floor' },
          Transform: { pos: [WALL_BASE_FX[0], -0.005, WALL_BASE_FX[2]] },
          MeshFilter: { assetHandle: refs.ground },
          MeshRenderer: { materials: [refs.groundMaterial] },
          ShadowParticipation: { cast: false, receive: true },
        },
      },
      // 12m wide x 1m thick x 7.5m tall solid test wall (`setup_scene.py:L157-L196`)
      wallMain: {
        components: {
          Name: { value: 'CloudDemoWall_Main' },
          Transform: { pos: wallPartPos(0, 3.75), quat: WALL_QUAT, scale: [1.0, 7.5, 12.0] },
          MeshFilter: { assetHandle: refs.cubeMesh },
          MeshRenderer: { materials: [refs.wallBodyMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      wallPillarL: {
        components: {
          Name: { value: 'CloudDemoWall_PillarL' },
          Transform: { pos: wallPartPos(-6.0, 3.95), quat: WALL_QUAT, scale: [1.4, 7.9, 1.0] },
          MeshFilter: { assetHandle: refs.cubeMesh },
          MeshRenderer: { materials: [refs.wallTrimMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      wallPillarR: {
        components: {
          Name: { value: 'CloudDemoWall_PillarR' },
          Transform: { pos: wallPartPos(6.0, 3.95), quat: WALL_QUAT, scale: [1.4, 7.9, 1.0] },
          MeshFilter: { assetHandle: refs.cubeMesh },
          MeshRenderer: { materials: [refs.wallTrimMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      wallCoping: {
        components: {
          Name: { value: 'CloudDemoWall_Coping' },
          Transform: { pos: wallPartPos(0, 7.7), quat: WALL_QUAT, scale: [1.35, 0.45, 13.4] },
          MeshFilter: { assetHandle: refs.cubeMesh },
          MeshRenderer: { materials: [refs.wallTrimMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      wallPlinth: {
        components: {
          Name: { value: 'CloudDemoWall_Plinth' },
          Transform: { pos: wallPartPos(0, 0.25), quat: WALL_QUAT, scale: [1.6, 0.5, 13.6] },
          MeshFilter: { assetHandle: refs.cubeMesh },
          MeshRenderer: { materials: [refs.wallTrimMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      mountainRange: {
        components: {
          Name: { value: 'Distant alpine mountain peaks' },
          Transform: {},
          MeshFilter: { assetHandle: refs.mountainRange },
          MeshRenderer: { materials: [refs.mountainMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      waterZone: {
        components: {
          Name: { value: 'SingleLayerWater lake zone' },
          Transform: {},
          WaterZoneInstance: { zone: refs.waterZone },
        },
      },
      waterLake: {
        components: {
          Name: { value: 'SingleLayerWater verification lake' },
          Transform: {},
          WaterBodyInstance: { body: refs.waterLake },
        },
      },
      lakeBed: {
        components: {
          Name: { value: 'Lake bed and sloping shoreline' },
          WaterTerrainProvider: {},
          Transform: {},
          MeshFilter: { assetHandle: refs.lakeBed },
          MeshRenderer: { materials: [refs.lakeBedMaterial] },
          ShadowParticipation: { cast: false, receive: true },
        },
      },
      conifers: {
        components: {
          Name: { value: 'Pine stands' },
          Transform: {},
          MeshFilter: { assetHandle: refs.conifers },
          MeshRenderer: { materials: [refs.conifersMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      rocks: {
        components: {
          Name: { value: 'Shoreline boulders and submerged stones' },
          Transform: {},
          MeshFilter: { assetHandle: refs.rocks },
          MeshRenderer: { materials: [refs.rocksMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      glassTower: {
        components: {
          Name: { value: 'Cloud-piercing forward-lit translucent glass tower' },
          Transform: { pos: TRANSLUCENT_TOWER_POS },
          MeshFilter: { assetHandle: refs.glassTower },
          MeshRenderer: { materials: [refs.glassTowerMaterial] },
          ShadowParticipation: { cast: false, receive: true },
        },
      },
      glassMonolith: {
        components: {
          Name: { value: 'Near translucent glass monolith' },
          Transform: { pos: GLASS_MONOLITH_POS },
          MeshFilter: { assetHandle: refs.glassMonolith },
          MeshRenderer: { materials: [refs.glassTowerMaterial] },
          ShadowParticipation: { cast: false, receive: true },
        },
      },
      silhouetteSpire: {
        components: {
          Name: { value: 'Foreground silhouette obelisk spire' },
          Transform: { pos: SILHOUETTE_SPIRE_POS },
          MeshFilter: { assetHandle: refs.silhouetteSpire },
          MeshRenderer: { materials: [refs.spireMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      beaconTower: {
        components: {
          Name: { value: 'Local-lights cloud-base beacon tower' },
          Transform: { pos: BEACON_TOWER_POS },
          MeshFilter: { assetHandle: refs.beaconTower },
          MeshRenderer: { materials: [refs.spireMaterial] },
          ShadowParticipation: { cast: true, receive: true },
        },
      },
      spotLight: {
        components: {
          Name: { value: 'Cloud-base spotlight with shadowBias' },
          Transform: { pos: SPOT_LIGHT_POS },
          SpotLight: {
            direction: SPOT_LIGHT_DIRECTION,
            color: [1.0, 0.92, 0.78],
            intensity: 8_000_000,
            range: 2500,
            innerConeDeg: 18,
            outerConeDeg: 48,
            castShadow: true,
            depthBias: 0.002,
            volumetricScatteringIntensity: 1.0,
          },
        },
      },
      pointLight: {
        components: {
          Name: { value: 'Cloud-base warm point light' },
          Transform: { pos: POINT_LIGHT_POS },
          PointLight: {
            color: [1.0, 0.65, 0.25],
            intensity: 4_500_000,
            range: 2200,
            volumetricScatteringIntensity: 1.0,
          },
        },
      },
      rectLight: {
        components: {
          Name: { value: 'Cloud-base upward rectangular area light' },
          Transform: { pos: RECT_LIGHT_POS, quat: UPWARD_RECT_QUAT },
          RectAreaLight: {
            color: [0.35, 0.82, 1.0],
            intensity: 4_000_000,
            width: 80,
            height: 40,
            range: 2200,
            volumetricScatteringIntensity: 1.0,
          },
        },
      },
      valleyFog: {
        components: {
          Name: { value: 'Valley Froxel volumetric fog anchor' },
          Transform: {},
        },
      },
      sun,
      sun2: {
        components: {
          Name: { value: 'Secondary atmospheric light (Light 1, disabled)' },
          DirectionalLight: {
            atmosphereSunLight: false,
            atmosphereSunLightIndex: 1,
            direction: SECONDARY_SUN_DIRECTION,
            color: [0.72, 0.82, 1.0],
            intensity: 0,
            castShadow: false,
            depthBias: 0.00001,
            shadowIntensity: 1.0,
          },
        },
      },
      skylight,
      atmosphere,
      cloud,
    },
  } satisfies SceneAsset;
}
