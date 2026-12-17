import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { halfFloat } from '@forgeax/engine-math';
import { expect, it } from 'vitest';
import { createShaderModuleImmediate, rhi } from '../../../../scripts/test/webgpu-test-harness';
import { GPU_SHADER_STAGE_FRAGMENT } from '../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import { gbufferSource, writePackedNormals } from './standard-gbuffer.fixture';
import type { Texture } from './test-rhi-types.fixture';

/** Matches `struct View` byte size in `packages/shader/src/common.wgsl`. */
const VIEW_UNIFORM_BYTES = 1408;

function writeSsrQualityLanes(
  viewPayload: Float32Array,
  quality?: { readonly quality?: 'low' | 'medium' | 'high'; readonly resolutionScale?: number },
  phase = 0,
  inlineSsr = false,
): void {
  const tier = quality?.quality ?? 'high';
  const multiRay = !inlineSsr && phase > 0 && tier === 'high';
  const steps = tier === 'low' || multiRay ? 8 : 16;
  viewPayload[324] = quality?.resolutionScale ?? 1;
  viewPayload[325] = steps;
  viewPayload[326] = multiRay ? 4 : 1;
  viewPayload[327] = phase;
}

// The trace publishes reflection radiance weighted by 1 / (1 + luminance)
// (Unreal SSRTReflections); compose inverts it after filtering. These probes
// upload weighted radiance directly, so expectations apply the inverse.
const unweightSsr = (rgb: readonly [number, number, number]): number[] => {
  const luminance = Math.max(0, 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]);
  return rgb.map((value) => value / Math.max(1 - luminance, 2 ** -11));
};

async function composePixels(
  width: number,
  normals: number[],
  radiance: number[],
  options: {
    packedScene?: boolean;
    mips?: number[][];
    enabled?: number;
    temporal?: boolean;
    roughnessLimit?: number;
    coverage?: number;
    source?: string;
    height?: number;
  } = {},
) {
  const height = options.height ?? 2;
  const format = options.packedScene ? 'rg11b10ufloat' : 'rgba32float';
  const device = (
    await (
      await rhi.requestAdapter()
    )
      .unwrap()
      .requestDevice(
        options.packedScene ? { requiredFeatures: ['rg11b10ufloat-renderable'] } : undefined,
      )
  ).unwrap();
  const environment = options.packedScene ? 0.25 : 0.1;
  const common = readFileSync(resolve(process.cwd(), 'packages/shader/src/common.wgsl'), 'utf8');
  const compiler = await import(
    /* @vite-ignore */ new URL('../../../shader-compiler/dist/index.mjs', import.meta.url).href
  );
  // Production sources contain execution-plan macros; compile the native
  // publication instead of passing unexpanded directives to a GPU module.
  const compiled = await compiler.compileShader(
    options.source ??
      readFileSync(resolve(process.cwd(), 'packages/shader/src/ssr-compose.wgsl'), 'utf8'),
    {
      id: 'forgeax_ssr::receiver-coverage',
      defines: { PORTABLE_FRAGMENT: false },
      imports: {
        'forgeax_view::common': common,
        'forgeax_pbr::gbuffer': gbufferSource,
      },
    },
  );
  if (!compiled.ok) throw compiled.error;
  const source = compiled.value.wgsl;
  const textures: Texture[] = [];
  const upload = (width: number, height: number, values: number[], mips: number[][] = []) => {
    const texture = device
      .createTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        // Match the production resolved pyramid. rgba16float is filterable
        // without requiring the optional float32-filterable feature.
        format: 'rgba16float',
        mipLevelCount: mips.length + 1,
        textureBindingViewDimension: '2d',
        usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
      })
      .unwrap();
    textures.push(texture);
    for (const [level, data] of [values, ...mips].entries()) {
      const bytes = halfFloat.f32ToF16Bytes(new Uint8Array(new Float32Array(data).buffer));
      device.queue
        .writeTexture(
          { texture, mipLevel: level },
          bytes,
          {
            bytesPerRow: Math.max(1, width >> level) * 8,
            rowsPerImage: Math.max(1, height >> level),
          },
          {
            width: Math.max(1, width >> level),
            height: Math.max(1, height >> level),
            depthOrArrayLayers: 1,
          },
        )
        .unwrap();
    }
    return device.createTextureView(texture, {}).unwrap();
  };
  const repeat = (value: number[]) => Array.from({ length: width * height }, () => value).flat();
  const packed = device
    .createTexture({
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'r32uint',
      usage: GPU_TEXTURE_USAGE_STORAGE_BINDING | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    })
    .unwrap();
  textures.push(packed);
  writePackedNormals(device, packed, width, height, normals);
  const views = [
    upload(width, height, radiance, options.mips),
    upload(width, height, repeat([environment, environment, environment, options.coverage ?? 1])),
    upload(width, height, repeat([1, 1, 1, 1])),
    device.createTextureView(packed, {}).unwrap(),
  ];
  const view = device
    .createBuffer({
      size: VIEW_UNIFORM_BYTES,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    })
    .unwrap();
  const viewData = new Float32Array(VIEW_UNIFORM_BYTES / Float32Array.BYTES_PER_ELEMENT);
  viewData[238] = options.roughnessLimit ?? 1;
  viewData[239] = options.enabled ?? 1;
  writeSsrQualityLanes(viewData, undefined, (options.temporal ?? true) ? 1 : 0);
  device.queue.writeBuffer(view, 0, viewData).unwrap();
  const output = device
    .createTexture({
      size: { width, height, depthOrArrayLayers: 1 },
      format,
      textureBindingViewDimension: '2d',
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
    })
    .unwrap();
  textures.push(output);
  const readback = device
    .createBuffer({
      size: Math.max(512, 256 * height),
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
    })
    .unwrap();
  const sampler = device
    .createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
      mipmapFilter: 'linear',
    })
    .unwrap();
  try {
    const module = createShaderModuleImmediate(device, { code: source }).unwrap();
    const groupLayout = device
      .createBindGroupLayout({
        entries: [
          ...views.map((_, binding) => ({
            binding,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            texture: {
              sampleType:
                binding === 3
                  ? ('uint' as const)
                  : binding === 0
                    ? ('float' as const)
                    : ('unfilterable-float' as const),
              viewDimension: '2d' as const,
            },
          })),
          {
            binding: 4,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            sampler: { type: 'filtering' as const },
          },
          {
            binding: 5,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            buffer: { type: 'uniform' as const },
          },
        ],
      })
      .unwrap();
    const layout = device.createPipelineLayout({ bindGroupLayouts: [groupLayout] }).unwrap();
    const pipeline = device
      .createRenderPipeline({
        layout,
        vertex: { module, entryPoint: 'vs_ssr_compose', buffers: [] },
        fragment: {
          module,
          entryPoint: 'fs_ssr_compose',
          targets: [
            {
              format,
              ...(options.packedScene
                ? {
                    blend: {
                      color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                      alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
                    },
                  }
                : {}),
            },
          ],
        },
        primitive: { topology: 'triangle-list' },
      })
      .unwrap();
    const group = device
      .createBindGroup({
        layout: groupLayout,
        entries: [
          ...views.map((value, binding) => ({
            binding,
            resource: { kind: 'textureView' as const, value },
          })),
          { binding: 4, resource: { kind: 'sampler' as const, value: sampler } },
          { binding: 5, resource: { kind: 'buffer' as const, value: { buffer: view } } },
        ],
      })
      .unwrap();
    const encoder = device.createCommandEncoder().unwrap();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: device.createTextureView(output, {}).unwrap(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: options.packedScene ? [0.75, 0.75, 0.75, 1] : [0, 0, 0, 0],
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: output },
      { buffer: readback, bytesPerRow: 256, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish().unwrap()]).unwrap();
    const mapped = (await readback.mapAsync(GPU_BUFFER_USAGE_MAP_READ)).unwrap();
    const pixels = new Float32Array(mapped.getMappedRange().unwrap().slice(0));
    mapped.unmap();
    return pixels;
  } finally {
    for (const texture of textures) device.destroyTexture(texture).unwrap();
    device.destroyBuffer(readback).unwrap();
    device.destroyBuffer(view).unwrap();
  }
}

it('keeps each full-resolution receiver on its own ray, including one-pixel faces', async () => {
  const normals = [0.5, 1, 0.5, 0.08, 1, 0.5, 0.5, 0.08, 0.5, 1, 0.5, 0.08, 0.5, 0.5, 1, 0.08];
  const radiance = [1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0];
  const pixels = await composePixels(2, normals, radiance);
  expect(
    pixels.slice(4, 8).every((value) => value === 0),
    'side face',
  ).toBe(true);
  expect(
    pixels.slice(68, 72).every((value) => value === 0),
    'wall face',
  ).toBe(true);
  const red = unweightSsr([1, 0, 0])[0] ?? 0;
  const green = unweightSsr([0, 1, 0])[1] ?? 0;
  expect(pixels[0], 'red first row').toBeCloseTo(red - 0.1, 3);
  expect(pixels[1]).toBeCloseTo(-0.1, 3);
  expect(pixels[64], 'green second row').toBeCloseTo(-0.1, 3);
  expect(pixels[65]).toBeCloseTo(green - 0.1, 3);
});

it('keeps the rough reflected lobe beyond a mirror miss without admitting disabled receivers', async () => {
  // A 2x2 confidence-premultiplied step has a single 1x1 average.
  const radiance = [1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0];
  const mips = [[0.5, 0, 0, 0.5]];
  const normals = Array.from({ length: 4 }, () => [0.5, 1, 0.5, 0.75]).flat();
  const pixels = await composePixels(2, normals, radiance, { mips });
  const confidence = 0.5 * (Math.round(0.75 * 255) / 255) ** 2;
  const fallback = 0.0999755859375;
  expect(pixels[4], 'rough lobe red at the missing central ray').toBeCloseTo(
    confidence * ((unweightSsr([1, 0, 0])[0] ?? 0) - fallback),
    4,
  );
  expect(pixels[5], 'weighted fallback replacement').toBeCloseTo(-confidence * fallback, 4);
  for (const options of [
    { temporal: false }, // Mirror-only roughness fade has already reached zero.
    { enabled: 0 },
    { enabled: Number.NaN },
    { enabled: Infinity },
    { roughnessLimit: 0 },
    { roughnessLimit: 0.65 },
    { roughnessLimit: 0.74 },
    { coverage: 0 },
  ]) {
    const guarded = await composePixels(2, normals, radiance, { ...options, mips });
    expect(guarded.slice(4, 8).every((value) => value === 0)).toBe(true);
  }
});

it('samples the roughness pyramid at pixel centers without a half-pixel drift', async () => {
  const source = readFileSync(resolve('packages/shader/src/ssr-compose.wgsl'), 'utf8');
  const radiance = Array.from({ length: 16 }, (_, i) => [i / 16, 0, 0, 1]).flat();
  // At pixel (1,1), the mip-1 bilinear footprint has weights 9/16,3/16,3/16,1/16.
  const mip1 = (2.5 * 9 + 4.5 * 3 + 10.5 * 3 + 12.5) / 256;
  // Roughness 0.75 selects LOD ~1.12, a hardware trilinear blend of mips 1 and 2.
  // WebGPU leaves the mip-blend weight precision implementation-defined (Apple
  // GPUs truncate it to 1/64), so mip 2 carries the correct mip-1 footprint value:
  // the pixel-center result is then independent of that weight, while a drifted
  // footprint still moves the mip-1 term by ~0.14.
  const mips = [
    [2.5 / 16, 0, 0, 1, 4.5 / 16, 0, 0, 1, 10.5 / 16, 0, 0, 1, 12.5 / 16, 0, 0, 1],
    [mip1, 0, 0, 1],
  ];
  const normals = Array.from({ length: 16 }, () => [0.5, 1, 0.5, 0.75]).flat();
  const pixels = await composePixels(4, normals, radiance, { height: 4, mips });
  // Unreal GetRoughnessFade: full SSR up to half the roughness limit (1), then linear to zero.
  const fade = Math.min(2 - (2 * (Math.round(0.75 * 255) / 255)) / 1, 1);
  const expected = fade * ((unweightSsr([mip1, 0, 0])[0] ?? 0) - 0.0999755859375);
  expect(pixels[64 + 4]).toBeCloseTo(expected, 3);
  const shifted = source.replace(
    'let uv = in.position.xy /',
    'let uv = (in.position.xy + vec2<f32>(0.5)) /',
  );
  expect(shifted).not.toBe(source);
  const wrong = await composePixels(4, normals, radiance, { height: 4, mips, source: shifted });
  expect(
    Math.abs((wrong[68] ?? 0) - expected),
    'old extra half-pixel is observable',
  ).toBeGreaterThan(0.05);
});

it('replaces a bright environment with a black SSR hit on packed Forward scene color', async (ctx) => {
  if (!(await rhi.requestAdapter()).unwrap().features.has('rg11b10ufloat-renderable'))
    return ctx.skip('The adapter has no packed HDR attachment');
  const normals = Array.from({ length: 4 }, () => [0.5, 1, 0.5, 0.08]).flat();
  const rays = [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
  const pixels = new Uint32Array(
    (await composePixels(2, normals, rays, { packedScene: true, temporal: false })).buffer,
  );
  // The hit subtracts 0.25 from 0.75. The miss retains the original 0.75.
  const half = (14 << 6) | ((14 << 6) << 11) | ((14 << 5) << 22);
  const threeQuarters = half | 32 | (32 << 11) | (16 << 22);
  expect(Array.from(pixels.subarray(0, 2))).toEqual([half >>> 0, threeQuarters >>> 0]);
});
