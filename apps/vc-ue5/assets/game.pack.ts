import { createBoxGeometry } from '@forgeax/engine/geometry';
import { Materials } from '@forgeax/engine/render';
import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { cloudDemoConfig } from '@forgeax-assets/ue-volumetric-clouds/demo/scene';
import { GROUND_SCENE_COMPONENTS, GROUND_SCENE_KEY, groundReferenceScene } from './ground-scene.ts';
import { cloudThumbnails } from './previews.ts';
import { sceneViews } from './terrain.ts';
import { terrainRefs } from './terrain.pack.ts';

const packageId = definePackageId('019a50a5-0000-7000-8000-000000000001');

const guidStr = (key: string): string => AssetGuid.format(AssetGuid.derive(packageId, key));

const KEYS = {
  floorMaterial: 'material/simblank-floor',
  cubeMesh: 'mesh/unit-cube',
  wallBodyMaterial: 'material/wall-body',
  wallTrimMaterial: 'material/wall-trim',
} as const;

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId,
  sceneComponents: GROUND_SCENE_COMPONENTS,
  build: () =>
    ok({
      [KEYS.floorMaterial]: Materials.standard({
        surfaceModule: 'vc_ue5::proc_grid',
        parameters: [
          { name: 'cellMeters', type: 'f32' },
          { name: 'lineMeters', type: 'f32' },
          { name: 'checkerOne', type: 'f32' },
          { name: 'checkerTwo', type: 'f32' },
          { name: 'lineColor', type: 'f32' },
          { name: 'roughOne', type: 'f32' },
          { name: 'roughTwo', type: 'f32' },
          { name: 'roughLine', type: 'f32' },
        ],
        values: {
          cellMeters: 1,
          lineMeters: 0.018,
          checkerOne: 0.18,
          checkerTwo: 0.23,
          lineColor: 0.34,
          roughOne: 0.5,
          roughTwo: 0.65,
          roughLine: 0.3,
        },
      }),
      [KEYS.cubeMesh]: createBoxGeometry(1, 1, 1).unwrap(),
      // `setup_scene.py:L145-L146`:
      //   M_CloudDemoWall_Body: LinearColor(0.28, 0.30, 0.33), Roughness=0.78
      //   M_CloudDemoWall_Trim: LinearColor(0.12, 0.14, 0.17), Roughness=0.65
      [KEYS.wallBodyMaterial]: Materials.standard({
        baseColor: [0.28, 0.3, 0.33, 1.0],
        roughness: 0.78,
        metallic: 0.0,
      }),
      [KEYS.wallTrimMaterial]: Materials.standard({
        baseColor: [0.12, 0.14, 0.17, 1.0],
        roughness: 0.65,
        metallic: 0.0,
      }),
      [GROUND_SCENE_KEY]: groundReferenceScene({
        ground: terrainRefs.ground.$asset,
        groundMaterial: guidStr(KEYS.floorMaterial),
        cubeMesh: guidStr(KEYS.cubeMesh),
        wallBodyMaterial: guidStr(KEYS.wallBodyMaterial),
        wallTrimMaterial: guidStr(KEYS.wallTrimMaterial),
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
      }),
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './build.ts', export: 'build' },
      },
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './game.ts', export: 'engine' },
        config: cloudDemoConfig(AssetGuid.format(AssetGuid.derive(packageId, GROUND_SCENE_KEY))),
      },
      'plugin/frontend': {
        kind: 'plugin',
        module: { specifier: './ui/hud.ts', export: 'frontend' },
        config: {
          hud: { $asset: '019a50a5-0000-7000-8000-000000000003' },
          thumbnails: cloudThumbnails(),
          viewpoints: {
            wall: '墙体',
            ...Object.fromEntries(Object.entries(sceneViews).map(([id, view]) => [id, view.label])),
          },
        },
      },
    }),
});
