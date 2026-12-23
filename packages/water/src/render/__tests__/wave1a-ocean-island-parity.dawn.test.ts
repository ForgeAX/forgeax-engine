// Wave 1A P0 Ocean Island GPU regression suite on Dawn Metal, water case:
//   Water SLW: Stage-2 water material family composition (`createWaterMaterialFamilyClosure`),
//   capillary normal map slope, WaterZone LOD density & farExtent, and OBB WaterExclusionVolume.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type { TerrainAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  createWaterMaterialAsset,
  createWaterMaterialFamilyClosure,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterZoneInstance,
} from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

async function createDawnKernel() {
  return createOwnedHeadlessKernel();
}

function makeCheckerTexture(
  size: number,
  colorA: readonly [number, number, number],
  colorB: readonly [number, number, number],
  cellPx = 8,
): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pick = ((Math.floor(x / cellPx) + Math.floor(y / cellPx)) & 1) === 0;
      const c = pick ? colorA : colorB;
      const o = (y * size + x) * 4;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    width: size,
    height: size,
    format: 'rgba8unorm',
    colorSpace: 'srgb',
    data,
  } as unknown as TextureAsset;
}

function mkPt(inputKey: number, x: number, z: number, depthM = 0.8) {
  return {
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM,
    velocityMPerSec: 0,
    audioIntensity: 0,
  };
}

describe('Wave 1A P0 Ocean Island parity gates (Dawn Metal GPU)', () => {
  it('Water: composes Stage-2 water material family ocean material and renders Beer-Lambert absorption on Metal GPU', async () => {
    const checkPkg = definePackageId('01900000-0000-7000-8000-00000000aaac', 'water-check');
    const checkFamily = createWaterMaterialFamilyClosure(checkPkg);
    expect(checkFamily).toBeDefined();
    expect(createWaterMaterialAsset({ kind: 'ocean' }).surface?.model).toBe('single-layer-water');

    const renderWithRootAbsorption = async (
      absorptionPerM: readonly [number, number, number],
    ): Promise<[number, number, number]> => {
      const kernel = await createDawnKernel();
      const host = createWaterKernelHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });

      try {
        const pkgId = definePackageId(
          '01900000-0000-7000-8000-00000000aaaa',
          'water-parent-parity',
        );
        const oceanMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
        const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
        const oceanMat = toRuntimeSlwMaterialAsset('ocean', {
          absorptionDistanceM: absorptionPerMToDistanceM(absorptionPerM),
          absorptionScale: 1.0,
          scatteringScalePerM: 0.01,
          enableWaves: 0.0,
          enableOceanFoam: 0.0,
          foamOpacity: 0.0,
        });

        const { guidOf } = await publishStage2WaterPack(
          assets,
          pkgId,
          {
            'water/zone': {
              kind: 'water-zone',
              extentM: { spanXM: 128, spanZM: 128 },
              tileSizeM: 16,
              tessellationFactor: 6,
              lodScale: 1,
              waterInfo: {
                resolution: { widthPx: 256, heightPx: 256 },
                format: 'rgba16f',
                blurRadius: 0,
                localTessellation: true,
              },
              farExtentM: { spanXM: 16384, spanZM: 16384 },
            },
            'water/ocean': {
              kind: 'water-body',
              type: 'ocean',
              zoneGuid,
              baseHeightM: 0,
              overlapPriority: 0,
              surfaceMaterialGuid: oceanMatGuid,
              flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'none', enabled: false },
              queryFootprint: [
                [48, 48],
                [52, 48],
                [52, 52],
                [48, 52],
              ],
              spline: {
                closed: true,
                points: [mkPt(0, 48, 48), mkPt(1, 52, 48), mkPt(2, 52, 52), mkPt(3, 48, 52)],
              },
              oceanExtentM: [128, 128],
              fixedWaterDepthM: 0.8,
            },
          },
          [{ guid: oceanMatGuid, asset: oceanMat }],
        );
        const zoneHandle = runtimeAssetReference(assets, guidOf('water/zone'));
        const bodyHandle = runtimeAssetReference(assets, guidOf('water/ocean'));

        const cols = 16;
        const rows = 16;
        const heights = new Float32Array(cols * rows).fill(-0.8);
        const weights = new Float32Array(cols * rows).fill(1);
        const sandTex = assets
          .create(makeCheckerTexture(32, [240, 240, 240], [240, 240, 240], 16) as never)
          .unwrap();
        const sandMat = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              baseColorTexture: sandTex as never,
              roughness: 0.9,
              metallic: 0,
            }),
          )
          .unwrap();
        const terrainHandle = assets
          .create({
            kind: 'terrain',
            columns: cols,
            rows,
            spacing: 4,
            subsectionVertices: cols,
            heights,
            weights,
            layers: [{ material: sandMat, blend: 'weight', period: 4 }],
            materialEncoding: { kind: 'weights' },
            heightRange: [-1, 1],
            sections: [],
            grids: [],
          } as unknown as TerrainAsset)
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: [-30, 0, -30] } },
            { component: Terrain, data: { asset: terrainHandle } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: WaterZoneInstance, data: { zone: zoneHandle } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: WaterBodyInstance, data: { body: bodyHandle } },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.1, -0.95, -0.1]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: new Float32Array([0.4, 0.5, 0.6]), intensity: 0.4 },
          })
          .unwrap();
        const eye: [number, number, number] = [0, 8, 0.1];
        const target: [number, number, number] = [0, 0, 0];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 200 }),
                clearColor: new Float32Array([0.1, 0.1, 0.1, 1]),
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.1 }).unwrap();
        host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.3 }).unwrap();
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            elapsedSeconds: 0.5,
            readbackTicketId: 5101,
          })
          .unwrap();
        const rb = (await host.readbackTicket(5101)).unwrap();
        const px = rb.pixels;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = 20; y < 44; y++) {
          for (let x = 20; x < 44; x++) {
            const o = (y * 64 + x) * 4;
            r += px[o] ?? 0;
            g += px[o + 1] ?? 0;
            b += px[o + 2] ?? 0;
            n++;
          }
        }
        return [r / n, g / n, b / n];
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const cyanRgb = await renderWithRootAbsorption([3.0, 0.05, 0.05]);
    const amberRgb = await renderWithRootAbsorption([0.05, 0.05, 3.0]);
    expect(cyanRgb[2] - cyanRgb[0]).toBeGreaterThan(25);
    expect(amberRgb[0] - amberRgb[2]).toBeGreaterThan(25);
  }, 60_000);

  it('Water: cuts out SLW ocean fragments inside island / 3D OBB WaterExclusionVolume on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = createWaterKernelHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const pkgId = definePackageId('01900000-0000-7000-8000-00000000aaab', 'water-obb-exclusion');
      const oceanMatGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
      const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
      const oceanMat = toRuntimeSlwMaterialAsset('ocean', {
        absorptionDistanceM: absorptionPerMToDistanceM([3.5, 0.05, 0.05]),
        absorptionScale: 1.0,
        scatteringScalePerM: 0.01,
        enableWaves: 0.0,
        enableOceanFoam: 0.0,
        foamOpacity: 0.0,
      });

      //  WaterBody (ocean) island cutout + WaterExclusionVolume covering left half (x in [-24, -0.5])
      const { guidOf } = await publishStage2WaterPack(
        assets,
        pkgId,
        {
          'water/zone': {
            kind: 'water-zone',
            extentM: { spanXM: 128, spanZM: 128 },
            tileSizeM: 16,
            tessellationFactor: 8,
            lodScale: 1,
            waterInfo: {
              resolution: { widthPx: 256, heightPx: 256 },
              format: 'rgba16f',
              blurRadius: 0,
              localTessellation: false,
            },
          },
          'water/ocean': {
            kind: 'water-body',
            type: 'ocean',
            zoneGuid,
            baseHeightM: 0,
            overlapPriority: 0,
            surfaceMaterialGuid: oceanMatGuid,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: { type: 'none', enabled: false },
            queryFootprint: [
              [-24, -24],
              [-0.5, -24],
              [-0.5, 24],
              [-24, 24],
            ],
            spline: {
              closed: true,
              points: [
                mkPt(0, -24, -24, 1.0),
                mkPt(1, -0.5, -24, 1.0),
                mkPt(2, -0.5, 24, 1.0),
                mkPt(3, -24, 24, 1.0),
              ],
            },
            oceanExtentM: [128, 128],
            fixedWaterDepthM: 1.0,
          },
        },
        [{ guid: oceanMatGuid, asset: oceanMat }],
      );
      const zoneHandle = runtimeAssetReference(assets, guidOf('water/zone'));
      const bodyHandle = runtimeAssetReference(assets, guidOf('water/ocean'));

      const cols = 16;
      const rows = 16;
      const sandTex = assets
        .create(makeCheckerTexture(32, [240, 240, 240], [240, 240, 240], 16) as never)
        .unwrap();
      const sandMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            baseColorTexture: sandTex as never,
            roughness: 0.9,
            metallic: 0,
          }),
        )
        .unwrap();
      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns: cols,
          rows,
          spacing: 4,
          subsectionVertices: cols,
          heights: new Float32Array(cols * rows).fill(-1.0),
          weights: new Float32Array(cols * rows).fill(1),
          layers: [{ material: sandMat, blend: 'weight', period: 4 }],
          materialEncoding: { kind: 'weights' },
          heightRange: [-1.5, 1.5],
          sections: [],
          grids: [],
        } as unknown as TerrainAsset)
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [-30, 0, -30] } },
          { component: Terrain, data: { asset: terrainHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [-12.25, 0, 0] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.removeListedBodiesFromExclusion,
              waterBodies: [],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([11.75, 4, 24]),
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.0, -0.98, -0.1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
            castShadow: false,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.5, 0.5, 0.5]), intensity: 0.4 },
        })
        .unwrap();
      const eye: [number, number, number] = [0, 8, 0.1];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 0, -1]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 200 }),
              clearColor: new Float32Array([0.1, 0.1, 0.1, 1]),
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.1 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.3 }).unwrap();
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          elapsedSeconds: 0.5,
          readbackTicketId: 5102,
        })
        .unwrap();
      const pixels = (await host.readbackTicket(5102)).unwrap().pixels;
      let leftRed = 0;
      let leftBlue = 0;
      let rightRed = 0;
      let rightBlue = 0;
      let count = 0;
      for (let y = 22; y < 42; y++) {
        for (let x = 10; x < 24; x++) {
          const offset = (y * 64 + x) * 4;
          leftRed += pixels[offset] ?? 0;
          leftBlue += pixels[offset + 2] ?? 0;
          count++;
        }
        for (let x = 40; x < 54; x++) {
          const offset = (y * 64 + x) * 4;
          rightRed += pixels[offset] ?? 0;
          rightBlue += pixels[offset + 2] ?? 0;
        }
      }
      expect(Math.abs(leftBlue / count - leftRed / count)).toBeLessThan(12);
      expect(rightBlue / count - rightRed / count).toBeGreaterThan(25);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
