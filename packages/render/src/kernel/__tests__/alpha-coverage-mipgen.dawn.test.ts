import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../../assets/asset-decoders';
import {
  Camera,
  DirectionalLight,
  GpuTextures,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  TONEMAP_LINEAR,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const VIEW_SIZE = 64;
const TEX_SIZE = 256;
const CUTOFF = 0.42;

/** Builds a 256x256 willow-like thin-strand cutout (2 px green strands every 16 px over transparent black). */
function buildThinStrandRgba(size: number): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const inStrand = x % 16 < 2;
      if (inStrand) {
        data[i] = 85;
        data[i + 1] = 220;
        data[i + 2] = 65;
        data[i + 3] = 255;
      } else {
        // Deliberately un-dilated transparent black to verify alpha-weighted RGB prevents dark halos.
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 0;
      }
    }
  }
  return data;
}

function countGreenFoliagePixels(pixels: Uint8Array, width: number, height: number) {
  let greenCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      if (g > r + 25 && g > b + 20) {
        greenCount++;
        sumR += r;
        sumG += g;
        sumB += b;
      }
    }
  }
  const n = Math.max(1, greenCount);
  return {
    greenCount,
    meanR: sumR / n,
    meanG: sumG / n,
    meanB: sumB / n,
  };
}

describe('GPU alpha-coverage-preserving mipmaps [dawn]', () => {
  it('preserves distant fine-strand coverage and alpha-weighted RGB for both TextureAsset and GpuTextures.bake2D', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      const quad = assets.create(createPlaneGeometry(4.0, 4.0, 1, 1).unwrap()).unwrap();
      const sampler = assets
        .create({
          kind: 'sampler',
          magFilter: 'linear',
          minFilter: 'linear',
          mipmapFilter: 'linear',
          addressModeU: 'repeat',
          addressModeV: 'repeat',
        })
        .unwrap();

      const rgba = buildThinStrandRgba(TEX_SIZE);
      const texPlain = assets
        .create({
          kind: 'texture',
          format: 'rgba8unorm-srgb',
          colorSpace: 'srgb',
          shape: { viewDimension: '2d', extent: { width: TEX_SIZE, height: TEX_SIZE } },
          mips: { kind: 'generate' },
          data: rgba,
        } satisfies TextureAsset)
        .unwrap();
      const texAlphaCov = assets
        .create({
          kind: 'texture',
          format: 'rgba8unorm-srgb',
          colorSpace: 'srgb',
          shape: { viewDimension: '2d', extent: { width: TEX_SIZE, height: TEX_SIZE } },
          mips: { kind: 'generate', alphaCoverageThreshold: CUTOFF },
          data: rgba,
        } satisfies TextureAsset)
        .unwrap();

      // Same thin-strand pattern authored 100% on GPU via GpuTextures.bake2D.
      const strandWgsl = /* wgsl */ `
        let px = floor(uv.x * 256.0);
        let inStrand = (px - floor(px / 16.0) * 16.0) < 2.0;
        let rgb = select(vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(0.12, 0.72, 0.08), inStrand);
        return vec4<f32>(rgb, select(0.0, 1.0, inStrand));
      `;
      const gpuPlain = GpuTextures.bake2D(assets, {
        size: TEX_SIZE,
        format: 'rgba8unorm-srgb',
        sampler,
        wgsl: strandWgsl,
      }).unwrap();
      const gpuAlphaCov = GpuTextures.bake2D(assets, {
        size: TEX_SIZE,
        format: 'rgba8unorm-srgb',
        alphaCoverageThreshold: CUTOFF,
        sampler,
        wgsl: strandWgsl,
      }).unwrap();

      const makeCutoutMat = (texture: typeof texPlain | typeof gpuPlain.texture) =>
        assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              roughness: 0.85,
              baseColorTexture: { texture, sampler },
              alphaMode: 'opaque',
              alphaCutoff: CUTOFF,
              staticSwitches: { alphaClipping: true },
              renderState: { cullMode: 'none' },
            }),
          )
          .unwrap();

      const matTexPlain = makeCutoutMat(texPlain);
      const matTexCov = makeCutoutMat(texAlphaCov);
      const matGpuPlain = makeCutoutMat(gpuPlain.texture);
      const matGpuCov = makeCutoutMat(gpuAlphaCov.texture);

      // Camera at z = 12 renders the 4x4 plane across ~18x18 px (sampling mip 3-4 of the 256x256 card).
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 12] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              clearColor: [0.92, 0.06, 0.06, 1],
              tonemap: TONEMAP_LINEAR,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 3.0 },
        })
        .unwrap();
      world.spawn({ component: Skylight, data: { color: [1, 1, 1], intensity: 0.6 } }).unwrap();

      const quadEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [matTexPlain] } },
        )
        .unwrap();
      propagateTransforms(world).unwrap();

      let ticket = 9200;
      const renderMat = async (mat: typeof matTexPlain) => {
        world.set(quadEntity, MeshRenderer, { materials: [mat] }).unwrap();
        // Warmup frame triggers texture upload / GPU bake + mipgen; readback second frame.
        const t1 = ++ticket;
        host
          .renderWorld(world, { width: VIEW_SIZE, height: VIEW_SIZE, readbackTicketId: t1 })
          .unwrap();
        await host.readbackTicket(t1);
        const t2 = ++ticket;
        host
          .renderWorld(world, { width: VIEW_SIZE, height: VIEW_SIZE, readbackTicketId: t2 })
          .unwrap();
        const shot = (await host.readbackTicket(t2)).unwrap();
        return countGreenFoliagePixels(shot.pixels, VIEW_SIZE, VIEW_SIZE);
      };

      const texPlainStats = await renderMat(matTexPlain);
      const texCovStats = await renderMat(matTexCov);
      const gpuPlainStats = await renderMat(matGpuPlain);
      const gpuCovStats = await renderMat(matGpuCov);
      expect(await native.popErrorScope()).toBeNull();
      expect(texPlainStats.greenCount).toBe(0);
      expect(texCovStats.greenCount).toBeGreaterThanOrEqual(16);
      expect(texCovStats.meanG).toBeGreaterThan(texCovStats.meanR * 1.5);
      expect(texCovStats.meanG).toBeGreaterThan(70);

      expect(gpuPlainStats.greenCount).toBe(0);
      expect(gpuCovStats.greenCount).toBeGreaterThanOrEqual(16);
      expect(gpuCovStats.meanG).toBeGreaterThan(gpuCovStats.meanR * 1.5);
      expect(gpuCovStats.meanG).toBeGreaterThan(70);

      gpuPlain.dispose();
      gpuAlphaCov.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
