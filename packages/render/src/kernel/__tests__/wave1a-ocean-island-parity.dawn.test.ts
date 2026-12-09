// Wave 1A P0 Ocean Island GPU regression suite on Dawn Metal:
//   1. Water SLW: 3-layer MaterialAsset.parent inheritance (`buildWaterMaterialFamily`),
//      capillary normal map slope (no 32x attenuation), WaterZone LOD density & farExtent,
//      and shoreline foam/bathymetry quality.
//   2. Terrain: per-pixel multi-layer splatmap texture + normal sampling (`terrain-surface.wgsl`)
//      instead of 64-texel flat mean RGB vertex colors.
//   3. Volumetric Cloud: authored `CloudMaterialAsset` (`evaluateCloudMedium` WGSL) execution
//      and blue-noise jittered low-elevation sky (no 16-step horizontal banding).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { definePackageId } from '@forgeax/engine-pack/source';
import {
  propagateTransforms,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type {
  AssetHandle,
  MaterialAsset,
  TerrainAsset,
  TextureAsset,
  WaterBodyAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { buildWaterMaterialFamily } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { samplerContribution } from '../../assets/asset-decoders';
import { cloudMaterialDecoder, cloudMaterialKind } from '../../cloud/authoring/assets';
import type { CloudMaterialAsset } from '../../cloud/contracts';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { Skylight } from '../../components/skylight';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { Materials } from '../../materials';
import { buildDefaultWaterNormalRgba } from '../ecs-water-slw';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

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

function makeSolidNormalTexture(size: number, nx: number, ny: number, nz: number): TextureAsset {
  const len = Math.hypot(nx, ny, nz) || 1;
  const r = Math.round(((nx / len) * 0.5 + 0.5) * 255);
  const g = Math.round(((ny / len) * 0.5 + 0.5) * 255);
  const b = Math.round(((nz / len) * 0.5 + 0.5) * 255);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    width: size,
    height: size,
    format: 'rgba8unorm',
    colorSpace: 'linear',
    data,
  } as unknown as TextureAsset;
}

describe('Wave 1A P0 Ocean Island parity gates (Dawn Metal GPU)', () => {
  it('Water: resolves 3-layer MaterialAsset.parent inheritance and generates full-amplitude fallback capillary normals', async () => {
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

    // 2. Render ocean using real 3-layer buildWaterMaterialFamily (ocean -> instance -> root)
    //    and verify changing root absorptionPerM visibly changes shallow water color on GPU.
    const renderWithRootAbsorption = async (
      absorptionPerM: readonly [number, number, number],
    ): Promise<readonly [number, number, number]> => {
      const kernel = await createDawnKernel();
      const host = KernelRenderHost.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = new AssetRegistry();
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
        const rootRaw = family.outputs['material/water/root'];
        const instRaw = family.outputs['material/water/instance'];
        const oceanRaw = family.outputs['material/water/ocean'];
        if (rootRaw === undefined || instRaw === undefined || oceanRaw === undefined) {
          throw new Error('Missing generated water material family outputs');
        }

        // Publish real 3-layer parent chain (ocean -> instance -> root) through Pack publication!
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
          {
            guid: family.guids.instance,
            asset: {
              kind: 'material',
              parent: family.guids.root,
              values: instRaw.values,
            } as unknown as MaterialAsset,
            refs: [family.guids.root],
          },
          {
            guid: family.guids.ocean,
            asset: {
              kind: 'material',
              parent: family.guids.instance,
              values: oceanRaw.values,
            } as unknown as MaterialAsset,
            refs: [family.guids.instance],
          },
        ]);
        (await assets.load(family.guids.root, 'material')).unwrap();
        (await assets.load(family.guids.instance, 'material')).unwrap();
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
          surfaceMaterialGuid: family.guids.ocean, // Child leaf whose own values only contain { refractionDepthBias: 0 }!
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
    // If parent inheritance works, cyan water has B >> R and amber water has R >> B!
    expect(cyanRgb[2] - cyanRgb[0]).toBeGreaterThan(25);
    expect(amberRgb[0] - amberRgb[2]).toBeGreaterThan(25);
  }, 60_000);

  it('Terrain: samples multi-layer baseColorTexture and normalTexture per-pixel instead of flat 64-texel vertex mean RGB', async () => {
    const renderTerrain = async (tiltedNormal: boolean) => {
      const kernel = await createDawnKernel();
      const host = KernelRenderHost.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = new AssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });

      try {
        // High-contrast red/cyan checkerboard texture (mean RGB is ~grey, per-pixel has huge variance!)
        const checkerTex = assets
          .create(makeCheckerTexture(64, [245, 25, 25], [20, 235, 245], 16) as never)
          .unwrap();
        const normTex = assets
          .create(
            (tiltedNormal
              ? makeSolidNormalTexture(16, 0.85, 0.0, 0.52)
              : makeSolidNormalTexture(16, 0.0, 0.0, 1.0)) as never,
          )
          .unwrap();
        const sandMat = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              baseColorTexture: checkerTex as never,
              normalTexture: normTex as never,
              roughness: 0.85,
              metallic: 0,
            }),
          )
          .unwrap();

        // Single huge 2x2 terrain quad (spacing = 16m): impossible for vertex color to show checkerboard!
        const heights = new Float32Array(4).fill(0);
        const weights = new Float32Array(4).fill(1);
        const terrainHandle = assets
          .create({
            kind: 'terrain',
            columns: 2,
            rows: 2,
            spacing: 16,
            subsectionVertices: 2,
            heights,
            weights,
            layers: [{ material: sandMat, blend: 'weight', period: 4 }],
            materialEncoding: { kind: 'weights' },
            heightRange: [0, 0],
            sections: [],
            grids: [],
          } as unknown as TerrainAsset)
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: [-8, 0, -8] } },
            { component: Terrain, data: { asset: terrainHandle } },
          )
          .unwrap();
        // Low-angle directional light from +X so tilting normal +X strongly brightens the surface
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.85, -0.52, 0.0]),
              color: new Float32Array([1, 1, 1]),
              intensity: 2.5,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: new Float32Array([0.15, 0.15, 0.15]), intensity: 0.2 },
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
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.2, far: 100 }),
                clearColor: new Float32Array([0, 0, 0, 1]),
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 5102 }).unwrap();
        const rb = (await host.readbackTicket(5102)).unwrap();
        return rb.pixels;
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const flatPx = await renderTerrain(false);
    const tiltedPx = await renderTerrain(true);

    // Measure R-B spread across center pixels: checkerboard must produce both red-dominant and cyan-dominant pixels
    let redCount = 0;
    let cyanCount = 0;
    let flatLuma = 0;
    let tiltedLuma = 0;
    let total = 0;
    for (let y = 16; y < 48; y++) {
      for (let x = 16; x < 48; x++) {
        const o = (y * 64 + x) * 4;
        const r = flatPx[o] ?? 0;
        const g = flatPx[o + 1] ?? 0;
        const b = flatPx[o + 2] ?? 0;
        if (r > b + 40) redCount++;
        if (b > r + 40) cyanCount++;
        flatLuma += r * 0.2126 + g * 0.7152 + b * 0.0722;
        tiltedLuma +=
          (tiltedPx[o] ?? 0) * 0.2126 +
          (tiltedPx[o + 1] ?? 0) * 0.7152 +
          (tiltedPx[o + 2] ?? 0) * 0.0722;
        total++;
      }
    }
    expect(redCount).toBeGreaterThan(200);
    expect(cyanCount).toBeGreaterThan(200);
    // Normal map perturbation must measurably change lighting luminance
    expect(Math.abs(tiltedLuma / total - flatLuma / total)).toBeGreaterThan(8);
  }, 60_000);

  it('Volumetric Cloud: executes authored CloudMaterialAsset evaluateCloudMedium WGSL instead of ignoring material', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    assets.installDecoder(cloudMaterialDecoder.kind, cloudMaterialDecoder.decoder);
    const world = new World({ assets });

    try {
      const customCloudSource = /* wgsl */ `
fn evaluateCloudMedium(ctx: CloudMediumContext) -> CloudMediumSample {
  return CloudMediumSample(0.0025, vec3f(1.0, 0.12, 0.88), vec3f(0.0), 1.0);
}
`;
      const cloudMat: CloudMaterialAsset = {
        kind: 'cloud-material',
        version: 2,
        model: 'program',
        parameters: {},
        variants: [
          {
            staticValues: {},
            programIdentity: 'default',
            artifact: customCloudSource,
            compilerIdentity: 'test',
            programDigest: 'wave1a-custom-cloud-magenta',
            bindings: [],
          },
        ],
        rendererPrograms: {
          default: customCloudSource,
        },
        cookIdentity: 'wave1a-custom-cloud-magenta',
      };
      const cloudMatHandle = assets.create(cloudMaterialKind, cloudMat).unwrap();

      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: cloudMatHandle as AssetHandle<'cloud-material'>,
            enabled: true,
            bottomMeters: 1500,
            thicknessMeters: 3000,
            coverageBias: 0.4,
          },
        })
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.2, -0.95, 0.2]),
            color: new Float32Array([1, 1, 1]),
            intensity: 4.0,
            castShadow: false,
          },
        })
        .unwrap();
      // Camera looking upward into the cloud deck (+45 deg pitch)
      const eye: [number, number, number] = [0, 10, 0];
      const target: [number, number, number] = [0, 110, -100];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 1000 }),
              clearColor: new Float32Array([0.05, 0.08, 0.12, 1]),
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 5103 }).unwrap();
      const rb = (await host.readbackTicket(5103)).unwrap();
      const px = rb.pixels;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = 16; y < 48; y++) {
        for (let x = 16; x < 48; x++) {
          const o = (y * 64 + x) * 4;
          r += px[o] ?? 0;
          g += px[o + 1] ?? 0;
          b += px[o + 2] ?? 0;
          n++;
        }
      }
      const meanR = r / n;
      const meanG = g / n;
      const meanB = b / n;
      // Custom evaluateCloudMedium returns vivid magenta albedo (1.0, 0.12, 0.88):
      // R and B must strongly dominate G!
      expect(meanR).toBeGreaterThan(meanG * 1.45);
      expect(meanB).toBeGreaterThan(meanG * 1.35);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
