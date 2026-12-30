import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Real Chromium browser cross-backend verification (WebGPU + WebGL2) for:
//   1. `GpuTextures.bakePbr` full height-first procedural PBR DAG including GPU Toksvig co-mipmaps (verifying
//      zero WebGL2 same-texture mip feedback loops via scratch-copy publish).
//   2. Class 1 runtime `surfaceWgsl` built-in `proc*` WGSL atoms (`procMacroVariation`,
//      `procWorldWetness`, `procUpwardLayerMask`).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Materials,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../assets/asset-decoders';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  TONEMAP_LINEAR,
} from '../components/index';
import { GpuTextures } from '../gpu-textures';
import { KernelRenderHost } from '../kernel/kernel-render-host';

const SIZE = 64;

function regionStats(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += pixels[i] ?? 0;
      g += pixels[i + 1] ?? 0;
      b += pixels[i + 2] ?? 0;
      n++;
    }
  }
  const meanR = r / Math.max(1, n);
  const meanG = g / Math.max(1, n);
  const meanB = b / Math.max(1, n);
  let varSum = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const lum =
        0.2126 * (pixels[i] ?? 0) + 0.7152 * (pixels[i + 1] ?? 0) + 0.0722 * (pixels[i + 2] ?? 0);
      const meanLum = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;
      varSum += (lum - meanLum) * (lum - meanLum);
    }
  }
  return { meanR, meanG, meanB, stdLum: Math.sqrt(varSum / Math.max(1, n)) };
}

async function runProceduralBakeCheck(backend: 'webgpu' | 'webgl2') {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  document.body.append(canvas);
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, backend);
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    width: SIZE,
    height: SIZE,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    world.components.register(Transform).unwrap();
    world.components.register(Camera).unwrap();
    world.components.register(DirectionalLight).unwrap();
    world.components.register(Skylight).unwrap();
    world.components.register(MeshFilter).unwrap();
    world.components.register(MeshRenderer).unwrap();

    const brick = GpuTextures.bakePbr(assets, {
      size: 128,
      slopeBlur: { intensity: 0.35, mode: 'min', noiseScale: 10, seed: 2, samples: 6 },
      normalStrength: 2.8,
      ao: { radius: 8, strength: 1.25 },
      curvature: { radius: 2, strength: 1.4 },
      toksvigMips: true,
      params: { seed: 4 },
      heightWgsl: /* wgsl */ `
        fn fs_height(uv: vec2<f32>) -> vec4<f32> {
          let t = procTileGrid(uv, vec2<f32>(4.0, 6.0), 0.5, vec2<f32>(0.08, 0.10), 0.08, params.seed);
          let g = procFbm2Tile(uv, vec2<f32>(12.0, 12.0), 3u, params.seed + 3.0);
          return vec4<f32>(mix(0.14, 0.62 + t.tilt * 0.14 + g * 0.10, t.mask), t.mask, t.tileId, g);
        }
      `,
      colorizeWgsl: /* wgsl */ `
        fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
          let brickCol = vec3<f32>(0.72, 0.16, 0.07) * (0.8 + h.z * 0.4);
          let wear = smoothstep(0.55, 0.80, curv) * h.y;
          let albedo = mix(vec3<f32>(0.24, 0.23, 0.21), brickCol + vec3<f32>(wear * 0.06), h.y);
          return GpuPbrOut(albedo, ao, mix(0.9, 0.62, h.y), 0.0);
        }
      `,
    }).unwrap();

    const quad = assets.create(createPlaneGeometry(2.6, 2.6, 1, 1).unwrap()).unwrap();
    const mat = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          ...GpuTextures.pbrBindings(brick),
        }),
      )
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 2.2] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
            clearColor: [0.04, 0.04, 0.05, 1],
            tonemap: TONEMAP_LINEAR,
          },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [-0.35, -0.5, -0.78], color: [1, 0.98, 0.95], intensity: 2.8 },
      })
      .unwrap();
    world
      .spawn({ component: Skylight, data: { color: [0.6, 0.65, 0.72], intensity: 0.45 } })
      .unwrap();
    const meshEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: quad } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    propagateTransforms(world);

    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8101 }).unwrap();
    await host.readbackTicket(8101);
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8102 }).unwrap();
    const shot = (await host.readbackTicket(8102)).unwrap();
    const stats = regionStats(shot.pixels, SIZE, 12, 12, SIZE - 12, SIZE - 12);
    expect(stats.meanR).toBeGreaterThan(stats.meanB * 1.5);
    expect(stats.stdLum).toBeGreaterThan(5);

    // Also verify Class 1+2 hybrid surfaceWgsl (surfaceSampleNormalWS + proc* auto-injection) on the same backend.
    const procMat = assets
      .create(
        Materials.standard({
          parameters: [{ name: 'normalMap', type: 'texture' }],
          values: { normalMap: brick.normal },
          surfaceWgsl: /* wgsl */ `
            fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
              var s = default_surface_data(input);
              let wp = surfaceAbsolutePositionWS(input);
              let nRgb = textureSample(normalMap, normalMap_sampler, input.uv0).rgb;
              let macroVar = procMacroVariation(wp, 1.5, 0.7);
              let wet = procWorldWetness(wp, -0.4, 0.8, vec3<f32>(0.15, 0.48, 0.72) * macroVar.x, 0.75);
              s.baseColor = wet.rgb;
              s.normalWS = surfaceSampleNormalWS(input, nRgb, 1.0);
              s.roughness = wet.a;
              return s;
            }
          `,
        }),
      )
      .unwrap();
    world.set(meshEntity, MeshRenderer, { materials: [procMat] }).unwrap();
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8103 }).unwrap();
    await host.readbackTicket(8103);
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8104 }).unwrap();
    const procShot = (await host.readbackTicket(8104)).unwrap();
    const procStats = regionStats(procShot.pixels, SIZE, 12, 12, SIZE - 12, SIZE - 12);
    expect(procStats.meanB).toBeGreaterThan(procStats.meanR * 1.5);

    // Verify GPU alpha-coverage-preserving mipmaps on both GpuTextures.bake2D and TextureAsset
    // across WebGPU and WebGL2 (distant 2 px green strands survive mip 3-4 without feedback loops).
    const cutoff = 0.42;
    const strandTexSize = 128;
    const linearSampler = assets
      .create({
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      })
      .unwrap();
    const gpuStrand = GpuTextures.bake2D(assets, {
      size: strandTexSize,
      format: 'rgba8unorm-srgb',
      alphaCoverageThreshold: cutoff,
      sampler: linearSampler,
      wgsl: /* wgsl */ `
        let px = floor(uv.x * 128.0);
        let hit = (px - floor(px / 16.0) * 16.0) < 2.0;
        let rgb = select(vec3<f32>(0.0), vec3<f32>(0.1, 0.78, 0.08), hit);
        return vec4<f32>(rgb, select(0.0, 1.0, hit));
      `,
    }).unwrap();
    const rawStrand = new Uint8Array(strandTexSize * strandTexSize * 4);
    for (let y = 0; y < strandTexSize; y++) {
      for (let x = 0; x < strandTexSize; x++) {
        const idx = (y * strandTexSize + x) * 4;
        if (x % 16 < 2) {
          rawStrand[idx] = 85;
          rawStrand[idx + 1] = 225;
          rawStrand[idx + 2] = 65;
          rawStrand[idx + 3] = 255;
        }
      }
    }
    const cpuStrandTex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        shape: { viewDimension: '2d', extent: { width: strandTexSize, height: strandTexSize } },
        mips: { kind: 'generate', alphaCoverageThreshold: cutoff },
        data: rawStrand,
      } satisfies TextureAsset)
      .unwrap();

    const makeStrandMat = (texture: typeof gpuStrand.texture | typeof cpuStrandTex) =>
      assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.85,
            baseColorTexture: { texture, sampler: linearSampler },
            alphaMode: 'opaque',
            alphaCutoff: cutoff,
            staticSwitches: { alphaClipping: true },
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();
    const gpuStrandMat = makeStrandMat(gpuStrand.texture);
    const cpuStrandMat = makeStrandMat(cpuStrandTex);

    // Pull the quad back so the 2.6x2.6 plane covers ~18x18 px on the 64x64 target (sampling mip 2-3).
    world.set(meshEntity, Transform, { pos: [0, 0, -5.6] }).unwrap();
    propagateTransforms(world);

    const countGreen = (pixels: Uint8Array) => {
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (
          (pixels[i + 1] ?? 0) > (pixels[i] ?? 0) + 25 &&
          (pixels[i + 1] ?? 0) > (pixels[i + 2] ?? 0) + 20
        ) {
          count++;
        }
      }
      return count;
    };

    world.set(meshEntity, MeshRenderer, { materials: [gpuStrandMat] }).unwrap();
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8105 }).unwrap();
    await host.readbackTicket(8105);
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8106 }).unwrap();
    const gpuStrandShot = (await host.readbackTicket(8106)).unwrap();
    expect(countGreen(gpuStrandShot.pixels)).toBeGreaterThanOrEqual(12);

    world.set(meshEntity, MeshRenderer, { materials: [cpuStrandMat] }).unwrap();
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8107 }).unwrap();
    await host.readbackTicket(8107);
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8108 }).unwrap();
    const cpuStrandShot = (await host.readbackTicket(8108)).unwrap();
    expect(countGreen(cpuStrandShot.pixels)).toBeGreaterThanOrEqual(12);

    gpuStrand.dispose();
    brick.dispose();
  } finally {
    host.dispose();
    kernel.dispose();
    canvas.remove();
  }
}

describe('GPU procedural material atoms cross-backend [browser]', () => {
  it('renders GpuTextures.bakePbr + Toksvig mips + surfaceWgsl proc* on WebGPU', async () => {
    await runProceduralBakeCheck('webgpu');
  }, 60_000);

  it('renders GpuTextures.bakePbr + Toksvig mips + surfaceWgsl proc* on WebGL2', async () => {
    await runProceduralBakeCheck('webgl2');
  }, 60_000);
});
