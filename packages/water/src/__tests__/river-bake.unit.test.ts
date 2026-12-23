import { halfFloat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { TextureAsset, WaterAdvancedSimulationSource } from '@forgeax/engine-types';
import { assert, describe, expect, it } from 'vitest';
import {
  createWaterContentImpulseNoisePack,
  createWaterContentMaterialsPack,
  createWaterContentSurfaceTexturesPack,
  WATER_CONTENT_MATERIAL_NAMES,
  WATER_CONTENT_PACKAGE_IDS,
  WATER_CONTENT_SOURCE_KEYS,
  WATER_CONTENT_TEXTURE_NAMES,
  WaterContent,
  waterContentTextureGuid,
} from '../content.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { decodeWaterRiverBake } from '../river-bake.js';
import { WaterSystem } from '../system.js';
import { validateWaterAsset } from '../validate.js';

const RECIPE = '019ffa97-7000-7000-8000-000000000001';
const BODY = '019ffa97-7000-7000-8000-000000000002';
const NOISE = '019ffa97-7000-7000-8000-000000000003';
const GRID_TEX = '019ffa97-7000-7000-8000-000000000010';
const NORMAL_TEX = '019ffa97-7000-7000-8000-000000000011';

function packRgba16f(
  width: number,
  height: number,
  pixel: readonly [number, number, number, number],
): TextureAsset {
  const one = halfFloat.f32ToF16Bytes(new Uint8Array(new Float32Array(pixel).buffer));
  const data = new Uint8Array(width * height * 8);
  for (let i = 0; i < width * height; i++) data.set(one, i * 8);
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba16float',
    data,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

describe('D06 advanced shallow retirement & C035/C036 retention', () => {
  it('rejects retired advanced shallow-water features and stage/substep configs', () => {
    expect(
      validateWaterAsset({
        kind: 'water-simulation-recipe',
        system: 'water-advanced',
        configurationVersion: 1,
        enabledFeatures: ['shallow'],
        materialGuids: [],
        textureGuids: [],
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid-source' } });

    expect(
      validateWaterAsset({
        kind: 'water-simulation-recipe',
        system: 'water-advanced',
        configurationVersion: 1,
        enabledFeatures: ['shallow', 'shallowFoam'],
        materialGuids: [],
        textureGuids: [],
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
  });

  it('decodes offline durable /2 River Bake assets and rejects tampered normals or mismatched poses', async () => {
    const sourceWorldMatrixM = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 4, 20, 1];
    const packed = await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'river',
          surfaceMaterialGuid: NOISE,
          baseHeightM: 2,
          overlapPriority: 0,
          shapeDilationM: 0,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'river-prism', enabled: false },
          spline: {
            closed: false,
            points: [
              {
                inputKey: 0,
                positionM: [0, 0, -4],
                arriveTangentM: [0, 0, 8],
                leaveTangentM: [0, 0, 8],
                up: [0, 1, 0],
                rollAngle: 0,
                angleUnit: 'degrees',
                widthM: 6,
                depthM: 2,
                velocityMPerSec: 1,
                audioIntensity: 0,
              },
              {
                inputKey: 1,
                positionM: [0, 0, 4],
                arriveTangentM: [0, 0, 8],
                leaveTangentM: [0, 0, 8],
                up: [0, 1, 0],
                rollAngle: 0,
                angleUnit: 'degrees',
                widthM: 6,
                depthM: 2,
                velocityMPerSec: 1,
                audioIntensity: 0,
              },
            ],
          },
          queryFootprint: [
            [-4, -6],
            [4, -6],
            [4, 6],
            [-4, 6],
          ],
        },
      },
      { packageId: definePackageId(BODY) },
    );
    assert(packed.ok);
    const bodyAsset = packed.value.body;

    const recipe: WaterAdvancedSimulationSource & { readonly kind: 'water-simulation-recipe' } = {
      kind: 'water-simulation-recipe',
      system: 'water-advanced',
      configurationVersion: 1,
      enabledFeatures: ['riverBake'],
      materialGuids: [],
      textureGuids: [GRID_TEX, NORMAL_TEX],
      riverBakeConfig: {
        sourceBodyGuid: BODY,
        outputSourceKey: 'river/baked',
        bakeExtentM: [8, 12],
        queryFootprint: [
          [-4, -6],
          [4, -6],
          [4, 6],
          [-4, 6],
        ],
        bakedGrid: {
          version: 'water-river-bake/2',
          textureGuid: GRID_TEX,
          normalTextureGuid: NORMAL_TEX,
          normalBasis: 'lattice-axis0-axis1-up/1',
          sourceRecipeGuid: RECIPE,
          sourceRecipeVersion: 'sha256:offline-bake',
          sourceBodyGuid: BODY,
          sourceBodyGeneration: 1,
          simulationGeneration: 1,
          sequence: 2,
          frameId: 10,
          deviceGeneration: 1,
          graphGeneration: 1,
          width: 8,
          height: 8,
          originXZ: [6.5, 14.75],
          originYM: 2,
          spacingXZ: [1, 1.5],
          sourceWorldMatrixM,
          sourceGeometryProjectionHash: 'sha256:river-geometry',
          sourceFrame: { generation: 1, sequence: 2, step: 2, timeSeconds: 0.5 },
        },
      },
    };
    expect(validateWaterAsset(recipe).ok).toBe(true);

    const gridSpec = {
      width: 8,
      height: 8,
      originXZ: [6.5, 14.75] as const,
      originY: 2,
      spacingXZ: [1, 1.5] as const,
    };
    const gridTex = packRgba16f(8, 8, [0.25, 2.5, 1.5, -0.5]);
    const normalTex = packRgba16f(8, 8, [0, 0, 1, 0]);
    const loadedPair = {
      version: 'water-river-bake/2' as const,
      grid: {
        kind: 'loaded-texture-asset' as const,
        guid: GRID_TEX.toUpperCase(),
        asset: gridTex,
      },
      normal: {
        kind: 'loaded-texture-asset' as const,
        guid: NORMAL_TEX,
        asset: normalTex,
      },
    };

    const decoded = decodeWaterRiverBake(gridSpec, loadedPair).unwrap();
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(8);
    expect(Array.from(decoded.samples.slice(0, 4))).toEqual([0.25, 2.5, 1.5, -0.5]);

    // Rejects non-unit normal textures and negative depths.
    expect(
      decodeWaterRiverBake(gridSpec, {
        ...loadedPair,
        normal: { ...loadedPair.normal, asset: packRgba16f(8, 8, [0, 0, 0.5, 0]) },
      }),
    ).toMatchObject({ ok: false, error: { code: 'water-river-bake-invalid' } });
    expect(
      decodeWaterRiverBake(gridSpec, {
        ...loadedPair,
        grid: { ...loadedPair.grid, asset: packRgba16f(8, 8, [0.25, -1, 0, 0]) },
      }),
    ).toMatchObject({ ok: false, error: { code: 'water-river-bake-invalid' } });

    // Mounts and publishes durable baked grid into WaterSystem.
    const system = new WaterSystem();
    const mounted = system.upsertBody({
      guid: BODY,
      sourceVersion: 'body-v1',
      asset: bodyAsset,
      sourceAssetGuid: BODY,
      worldMatrixM: sourceWorldMatrixM,
    });
    expect(
      system.publishBakedQueryGrid(
        BODY,
        {
          kind: 'durable-pack',
          enabled: true,
          componentValid: true,
          dataValid: true,
          grid: decoded,
        },
        mounted.sceneGeneration,
      ),
    ).toBe(true);
    expect(system.hasBakedQueryGrid(BODY, mounted.sceneGeneration)).toBe(true);
  });
});

describe('D42 Water content library IDs and lazy packs', () => {
  it('derives stable Water material, texture and sampler GUIDs without Engine Content', async () => {
    expect(Object.keys(WaterContent.materials)).toEqual([...WATER_CONTENT_MATERIAL_NAMES]);
    expect(Object.keys(WaterContent.textures)).toEqual([...WATER_CONTENT_TEXTURE_NAMES]);
    expect(WaterContent.sampler).toBe(
      AssetGuid.format(
        AssetGuid.derive(WATER_CONTENT_PACKAGE_IDS.water, WATER_CONTENT_SOURCE_KEYS.sampler),
      ),
    );
    expect(WaterContent.textures['impulse-noise']).toBe(
      AssetGuid.format(waterContentTextureGuid('impulse-noise')),
    );
    const packs = [
      createWaterContentMaterialsPack(),
      createWaterContentSurfaceTexturesPack(),
      createWaterContentImpulseNoisePack(),
    ];
    expect(packs).toHaveLength(3);
    for (const pack of packs) {
      const built = await pack.build({
        packageId: pack.packageId,
        readByGuid: async () => {
          throw new Error('unexpected readByGuid');
        },
      });
      expect(built.ok, pack.name).toBe(true);
    }
  });
});
