import { model } from '@forgeax/engine-modeling/edit';
import type { ModelingError } from '@forgeax/engine-modeling';
import { proceduralMaterials, studioEnvironment } from '@forgeax/engine-modeling/bake';
import { AssetGuid, definePackageId, definePack } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  TONEMAP_ACES_FILMIC,
  MeshFilter,
  MeshRenderer,
  Skylight,
  type SurfaceMaterialOptions,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { ok, type Asset, type Result, type SceneAsset } from '@forgeax/engine-types';
import { cabinet, specimens } from './station.ts';

export const packageId = definePackageId('01900000-0000-7000-8000-00000000b107');
const ref = (key: string) => AssetGuid.format(AssetGuid.derive(packageId, key));

export function orchidStation(
  blooms: number,
  specialized = true,
  customSurfaces = true,
): Result<Record<string, Asset>, ModelingError> {
  const m = model();
  try {
    cabinet(m);
    specimens(m, blooms);
    m.uv.project({ mode: 'box', scale: 1.3 });
    const textures: Record<string, Asset> = {};
    const cloth = proceduralMaterials.wovenCloth({
      ground: [0.84, 0.64, 0.36],
      stripe: [0.025, 0.21, 0.19],
      placement: { tile: 0.37 },
      texture: (key, texture) => {
        textures[`texture/${key}`] = texture;
        return ref(`texture/${key}`);
      },
    });
    if (!cloth.ok) return cloth;
    const environment = studioEnvironment({ width: 128 });
    if (!environment.ok) return environment;
    const surfaces = {
      enamel: {
        shadingModel: 'clear-coat',
        baseColor: '#126969',
        roughness: 0.31,
        metallic: 0.34,
        clearcoatRoughness: 0.1,
      },
      brass: {
        shadingModel: 'default-lit',
        baseColor: [0.651, 0.352, 0.1, 1],
        roughness: 0.29,
        metallic: 0.77,
      },
      earth: { shadingModel: 'default-lit', baseColor: '#332e32', roughness: 0.88 },
      display: { shadingModel: 'unlit', baseColor: '#7cf5d0' },
      canvas: cloth.value,
      leaf: {
        shadingModel: 'two-sided-foliage',
        baseColor: '#428653',
        roughness: 0.55,
        diffuseTransmission: 0.68,
        diffuseTransmissionColor: [0.32, 0.74, 0.12],
      },
      petal: {
        shadingModel: 'subsurface',
        baseColor: [0.753, 0.153, 0.266, 1],
        subsurfaceColor: '#ff96a6',
        subsurfaceOpacity: 0.62,
        roughness: 0.45,
      },
      pollen: {
        shadingModel: 'subsurface-profile',
        profile: ref('subsurface-profile/bud'),
        baseColor: '#ffba40',
        scatterMask: 0.82,
        roughness: 0.52,
      },
    } satisfies Record<string, SurfaceMaterialOptions>;
    // Reference mode retains dye, weave, roughness, metalness and face visibility.
    const finishes = Object.fromEntries(
      Object.entries(surfaces).map(([name, surface]) => {
        const ordinary = {
          shadingModel: 'default-lit' as const,
          baseColor: surface.baseColor,
          ...('metallic' in surface ? { metallic: surface.metallic } : {}),
          ...('roughness' in surface ? { roughness: surface.roughness } : {}),
          ...('baseColorTexture' in surface ? { baseColorTexture: surface.baseColorTexture } : {}),
          ...('normalTexture' in surface ? { normalTexture: surface.normalTexture } : {}),
          ...(surface.shadingModel === 'two-sided-foliage'
            ? { renderState: { cullMode: 'none' as const } }
            : {}),
        };
        return [name, Materials.surface(specialized ? surface : ordinary)];
      }),
    );
    if (specialized && customSurfaces) {
      finishes.petal = Materials.surface({
        shadingModel: 'subsurface',
        surfaceModule: 'orchid_station::petal',
        subsurfaceColor: surfaces.petal.subsurfaceColor,
        subsurfaceOpacity: surfaces.petal.subsurfaceOpacity,
        colorSpace: 'linear',
        parameters: [
          { name: 'ground', type: 'color' },
          { name: 'pigment', type: 'color' },
          { name: 'roughness', type: 'f32' },
          { name: 'spotsPerMeter', type: 'f32' },
        ],
        values: {
          ground: surfaces.petal.baseColor,
          pigment: [0.19, 0.008, 0.065, 1],
          roughness: surfaces.petal.roughness,
          spotsPerMeter: 24,
        },
      });
      finishes.brass = Materials.surface({
        shadingModel: 'default-lit',
        surfaceModule: 'orchid_station::brass',
        colorSpace: 'linear',
        parameters: [
          { name: 'bare', type: 'color' },
          { name: 'verdigris', type: 'color' },
          { name: 'metallic', type: 'f32' },
          { name: 'roughness', type: 'f32' },
          { name: 'patinaScale', type: 'f32' },
        ],
        values: {
          bare: surfaces.brass.baseColor,
          verdigris: [0.029, 0.26, 0.19, 1],
          metallic: surfaces.brass.metallic,
          roughness: surfaces.brass.roughness,
          patinaScale: 13,
        },
      });
    }
    const products = m.finish({
      key: 'orchid-station',
      packageId,
      materials: finishes,
      normals: { mode: 'autoSmooth', angle: 48 },
    });
    if (!products.ok) return products;
    const scene: SceneAsset = {
      kind: 'scene',
      entities: {
        camera: {
          components: {
            Camera: {
              ...perspective({ fov: 0.56, aspect: 10 / 7, near: 0.03, far: 30 }),
              tonemap: TONEMAP_ACES_FILMIC,
              clearColor: [0.063, 0.093, 0.1, 1],
            },
            Transform: { pos: [0.08, 2.15, 5.25], quat: [-Math.sin(0.105), 0, 0, Math.cos(0.105)] },
          },
        },
        sun: {
          components: {
            DirectionalLight: {
              direction: [-0.48, -0.82, -0.74],
              intensity: 3.1,
              color: [1, 0.92, 0.79],
            },
          },
        },
        fill: {
          components: {
            DirectionalLight: {
              direction: [0.65, -0.4, 0.52],
              intensity: 1.7,
              color: [0.72, 0.85, 1],
            },
          },
        },
        studio: { components: { Skylight: { equirect: ref('equirect/studio'), intensity: 0.55 } } },
        station: {
          components: {
            Transform: {},
            MeshFilter: { assetHandle: ref('mesh/orchid-station') },
            MeshRenderer: {},
          },
        },
      },
    };
    return ok({
      ...products.value,
      'scene/station': scene,
      ...textures,
      'equirect/studio': environment.value,
      'subsurface-profile/bud': {
        kind: 'subsurface-profile',
        surfaceAlbedo: [0.86, 0.56, 0.18],
        meanFreePathMm: [2.1, 1.13, 0.42],
      },
    } satisfies Record<string, Asset>);
  } finally {
    m.dispose();
  }
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  sceneComponents: [Transform, Camera, DirectionalLight, MeshFilter, MeshRenderer, Skylight],
  parameters: [
    { name: 'blooms', type: 'i32', minimum: 1, maximum: 4, default: 3 },
    { name: 'customSurfaces', type: 'i32', minimum: 0, maximum: 1, default: 1 },
    { name: 'specialized', type: 'i32', minimum: 0, maximum: 1, default: 1 },
  ],
  build: ({ values }) =>
    orchidStation(values.blooms as number, values.specialized === 1, values.customSurfaces === 1),
});
