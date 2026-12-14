// Wave 1A P0 Ocean Island GPU regression suite on Dawn Metal (its water case lives in
// packages/water/src/render/__tests__/wave1a-ocean-island-parity.dawn.test.ts):
//   1. Terrain: per-pixel multi-layer splatmap texture + normal sampling (`terrain-surface.wgsl`)
//      instead of 64-texel flat mean RGB vertex colors.
//   2. Volumetric Cloud: authored `CloudMaterialAsset` (`evaluateCloudMedium` WGSL) execution
//      and blue-noise jittered low-elevation sky (no 16-step horizontal banding).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type { AssetHandle, TerrainAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../../assets/asset-decoders';
import { cloudMaterialDecoder, cloudMaterialKind } from '../../cloud/authoring/assets';
import type { CloudMaterialAsset } from '../../cloud/contracts';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { Skylight } from '../../components/skylight';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { Materials } from '../../materials';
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
