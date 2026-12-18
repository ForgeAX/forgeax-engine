// Wave 1A P0 Ocean Island GPU regression suite on Dawn Metal, water case (terrain and cloud cases
// stay in packages/render/src/kernel/__tests__/wave1a-ocean-island-parity.dawn.test.ts):
//   Water SLW: flat TypeScript water material family composition (`buildWaterMaterialFamily`),
//   capillary normal map slope (no 32x attenuation), WaterZone LOD density & farExtent,
//   and shoreline foam/bathymetry quality.

import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import {
  propagateTransforms,
  Transform,
  WaterBodyInstance,
  WaterExclusionVolume,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type {
  MaterialAsset,
  TerrainAsset,
  TextureAsset,
  WaterBodyAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { buildWaterMaterialFamily } from '../../index';
import { buildDefaultWaterNormalRgba } from '../water-surface-sync';
import { createWaterKernelHost } from './water-host.fixture';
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

describe('Wave 1A P0 Ocean Island parity gates (Dawn Metal GPU)', () => {
  it('Water: composes flat buildWaterMaterialFamily ocean material and generates full-amplitude fallback capillary normals', async () => {
    // 1. Verify fallback capillary normal map does not suffer from missing /(2*step) 32x attenuation.
    const normalBytes = buildDefaultWaterNormalRgba(64);
    let sumSqXy = 0;
    for (let i = 0; i < 64 * 64; i++) {
      const nx = ((normalBytes[i * 4] ?? 0) / 255) * 2 - 1;
      const ny = ((normalBytes[i * 4 + 1] ?? 0) / 255) * 2 - 1;
      sumSqXy += nx * nx + ny * ny;
    }
    const rmsXy = Math.sqrt(sumSqXy / (64 * 64));
    expect(rmsXy).toBeGreaterThan(0.35);

    // 2. Render ocean using flat TypeScript-composed buildWaterMaterialFamily (`ocean` output)
    //    and verify changing absorptionPerM visibly changes shallow water color on GPU.
    const renderWithRootAbsorption = async (
      absorptionPerM: readonly [number, number, number],
    ): Promise<readonly [number, number, number]> => {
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
        const family = buildWaterMaterialFamily(pkgId, 'material/water', {
          absorptionPerM: [...absorptionPerM],
          scatteringPerM: [0.01, 0.01, 0.01],
          foamAmount: 0.0,
          surfaceCrestFoamAmount: 0.0,
        });
        const oceanRaw = family.outputs['material/water/ocean'];
        if (oceanRaw === undefined) {
          throw new Error('Missing generated water material family ocean output');
        }

        // Publish the flat TypeScript-composed ocean MaterialAsset through Pack publication.
        publishRuntimeAssets(assets, [
          {
            guid: family.guids.ocean,
            asset: {
              kind: 'material',
              passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
              parameters: oceanRaw.parameters,
              values: oceanRaw.values,
            } as unknown as MaterialAsset,
          },
        ]);
        (await assets.load(family.guids.ocean, 'material')).unwrap();

        // Island terrain: shallow shelf (-0.8 m) with a bright white seabed so absorption dominates color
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

        const zoneAsset: WaterZoneAsset = {
          kind: 'water-zone',
          extentM: { spanXM: 512, spanZM: 512 },
          tileSizeM: 16,
          tessellationFactor: 8,
          lodScale: 1,
          waterInfo: {
            resolution: { widthPx: 256, heightPx: 256 },
            format: 'rgba16f',
            blurRadius: 0,
            localTessellation: true,
          },
          farExtentM: { spanXM: 16384, spanZM: 16384 },
        };
        const zoneHandle = assets.create(zoneAsset as never).unwrap();

        const mkPt = (inputKey: number, x: number, z: number) => ({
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
          depthM: 0.8,
          velocityMPerSec: 0,
          audioIntensity: 0,
        });
        const oceanAsset: WaterBodyAsset = {
          kind: 'water-body',
          type: 'ocean',
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0.25,
          spline: {
            closed: true,
            points: [mkPt(0, -32, -32), mkPt(1, 32, -32), mkPt(2, 32, 32), mkPt(3, -32, 32)],
            interpolationVersion: 'water-spline/2',
          },
          surfaceMaterialGuid: family.guids.ocean,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-32, -32],
            [32, -32],
            [32, 32],
            [-32, 32],
          ],
          oceanExtentM: [64, 64],
          oceanCenterM: [0, 0],
          fixedWaterDepthM: 0.8,
        };
        const bodyHandle = assets.create(oceanAsset as never).unwrap();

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

    // High red absorption (cyan/blue water) vs high blue absorption (amber/red water)
    const cyanRgb = await renderWithRootAbsorption([3.0, 0.05, 0.05]);
    const amberRgb = await renderWithRootAbsorption([0.05, 0.05, 3.0]);
    // Flat family composition carries absorptionPerM into ocean: cyan has B >> R and amber has R >> B.
    expect(cyanRgb[2] - cyanRgb[0]).toBeGreaterThan(25);
    expect(amberRgb[0] - amberRgb[2]).toBeGreaterThan(25);
  }, 60_000);

  it('Water: discards SLW fragments inside 3D OBB WaterExclusionVolume on Metal GPU', async () => {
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
      const family = buildWaterMaterialFamily(pkgId, 'material/water', {
        absorptionPerM: [3.5, 0.05, 0.05],
        scatteringPerM: [0.01, 0.01, 0.01],
        foamAmount: 0.0,
        surfaceCrestFoamAmount: 0.0,
      });
      const rootRaw = family.outputs['material/water/root'];
      if (!rootRaw) throw new Error('Missing root water material');
      publishRuntimeAssets(assets, [
        {
          guid: family.guids.root,
          asset: {
            kind: 'material',
            passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
            parameters: rootRaw.parameters,
            values: rootRaw.values,
          } as unknown as MaterialAsset,
        },
      ]);
      (await assets.load(family.guids.root, 'material')).unwrap();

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

      const mkPt = (inputKey: number, x: number, z: number) => ({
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
        depthM: 1.0,
        velocityMPerSec: 0,
        audioIntensity: 0,
      });
      const bodyHandle = assets
        .create({
          kind: 'water-body',
          type: 'ocean',
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0.02,
          spline: {
            closed: true,
            points: [mkPt(0, -32, -32), mkPt(1, 32, -32), mkPt(2, 32, 32), mkPt(3, -32, 32)],
            interpolationVersion: 'water-spline/2',
          },
          surfaceMaterialGuid: family.guids.root,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-32, -32],
            [32, -32],
            [32, 32],
            [-32, 32],
          ],
          oceanExtentM: [64, 64],
          oceanCenterM: [0, 0],
          fixedWaterDepthM: 1.0,
        } as WaterBodyAsset as never)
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
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      // Dry-dock OBB covering the entire left half (x in [-24, -0.5])
      world
        .spawn(
          { component: Transform, data: { pos: [-12.25, 0, 0] } },
          {
            component: WaterExclusionVolume,
            data: {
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
      // Left half (inside exclusion OBB) discards SLW -> neutral white sand (|B - R| < 12)
      expect(Math.abs(leftBlue / count - leftRed / count)).toBeLessThan(12);
      // Right half (outside exclusion OBB) renders cyan SLW -> strong red absorption (B - R > 25)
      expect(rightBlue / count - rightRed / count).toBeGreaterThan(25);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
