// Dawn WebGPU regression test for Item 4 (Equirect Y-axis flip):
// Executing the actual `packages/devkit/src/preview/texture-view.wgsl` shader on real Dawn WebGPU
// with an equirectangular texture whose upper half (v < 0.5) is blue sky and lower half (v >= 0.5)
// is orange ground must render sky at +Y top and ground at -Y bottom across ALL projections:
// flat (mode 0), environment (mode 1), cross (mode 2), and cube face (mode 3).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEXTURE_VIEW_WGSL_PATH = resolve(HERE, '../texture-view.wgsl');
const IBL_SHARED_WGSL_PATH = resolve(HERE, '../../../../shader/src/ibl-shared.wgsl');

function buildStandaloneTextureViewWgsl(): string {
  const rawView = readFileSync(TEXTURE_VIEW_WGSL_PATH, 'utf8')
    .replaceAll('__DIMENSION__', '2d')
    .replaceAll('__LOAD__', 'textureLoad(sourceTexture, p, mip)')
    .replaceAll('__DEPTH__', '1.0')
    .replace(/^\s*#(?:define_import_path|import)\b[^\n]*\n?/gm, '');
  const rawIbl = readFileSync(IBL_SHARED_WGSL_PATH, 'utf8');
  const piMatch = /const\s+PI[^\n]*;/.exec(rawIbl);
  const invTwoPiMatch = /const\s+INV_TWO_PI[^\n]*;/.exec(rawIbl);
  const invPiMatch = /const\s+INV_PI[^\n]*;/.exec(rawIbl);
  const sampleFnMatch =
    /fn\s+sampleSphericalMap\s*\([^)]*\)\s*->\s*vec2<f32>\s*\{[\s\S]*?\n\}/.exec(rawIbl);
  if (!piMatch || !invTwoPiMatch || !invPiMatch || !sampleFnMatch) {
    throw new Error('Failed to extract sampleSphericalMap from ibl-shared.wgsl');
  }
  return `
struct ViewUniform {
  viewportWidth: f32,
  viewportHeight: f32,
  _pad0: f32,
  _pad1: f32,
};
struct MaterialUniform {
  presentation: vec4<f32>,
  display: vec4<f32>,
  panRotation: vec4<f32>,
  channels: vec4<f32>,
  background: vec4<f32>,
};
@group(0) @binding(0) var<uniform> view: ViewUniform;
@group(0) @binding(1) var<uniform> material: MaterialUniform;
@group(0) @binding(2) var sourceTexture: texture_2d<f32>;

${piMatch[0]}
${invTwoPiMatch[0]}
${invPiMatch[0]}
${sampleFnMatch[0]}

${rawView}
`;
}

describe('texture-view.wgsl equirectangular Y-axis orientation [dawn]', () => {
  it('samples upper half (sky) at +Y top and lower half (ground) at -Y bottom in flat, environment, cross, and face modes', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter === null) throw new Error('Dawn WebGPU adapter is required');
    const device = await adapter.requestDevice();
    device.pushErrorScope('validation');

    const width = 64;
    const height = 64;
    const texW = 8;
    const texH = 4;
    // Upper half (rows 0..1, v < 0.5) = blue sky (0, 0, 255, 255).
    // Lower half (rows 2..3, v >= 0.5) = orange ground (255, 128, 0, 255).
    const srcPixels = new Uint8Array(texW * texH * 4);
    for (let y = 0; y < texH; y++) {
      for (let x = 0; x < texW; x++) {
        const idx = (y * texW + x) * 4;
        if (y < texH / 2) {
          srcPixels[idx] = 0;
          srcPixels[idx + 1] = 0;
          srcPixels[idx + 2] = 255;
          srcPixels[idx + 3] = 255;
        } else {
          srcPixels[idx] = 255;
          srcPixels[idx + 1] = 128;
          srcPixels[idx + 2] = 0;
          srcPixels[idx + 3] = 255;
        }
      }
    }

    const srcTex = device.createTexture({
      size: [texW, texH],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: srcTex },
      srcPixels,
      { bytesPerRow: texW * 4 },
      { width: texW, height: texH },
    );

    const outTex = device.createTexture({
      size: [width, height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const viewBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(viewBuf, 0, new Float32Array([width, height, 0, 0]));
    const matBuf = device.createBuffer({
      size: 80,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // Fullscreen quad matching @location(2) uv in [0, 1]^2.
    const uvVerts = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);
    const vb = device.createBuffer({
      size: uvVerts.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(vb, 0, uvVerts);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const readback = device.createBuffer({
      size: bytesPerRow * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      const module = device.createShaderModule({ code: buildStandaloneTextureViewWgsl() });
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs_main',
          buffers: [
            {
              arrayStride: 8,
              attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'fs_main',
          targets: [{ format: 'rgba8unorm' }],
        },
      });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: viewBuf } },
          { binding: 1, resource: { buffer: matBuf } },
          { binding: 2, resource: srcTex.createView() },
        ],
      });

      const renderAndRead = async (mode: number, face = 0): Promise<Uint8Array> => {
        const uniforms = new Float32Array([
          // presentation: mode, face, scale (0 = fit), grayscale (0)
          mode,
          face,
          0,
          0,
          // display: mip, layer, linearFilter (0 = nearest), exposure (1)
          0,
          0,
          0,
          1,
          // panRotation: panX, panY, yaw, pitch
          0,
          0,
          0,
          0,
          // channels: r, g, b, a
          1,
          1,
          1,
          0,
          // background: kind (1 = black), wrapX (1 = equirect), 0, 0
          1,
          1,
          0,
          0,
        ]);
        device.queue.writeBuffer(matBuf, 0, uniforms);
        const enc = device.createCommandEncoder();
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: outTex.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.setVertexBuffer(0, vb);
        pass.draw(6);
        pass.end();
        enc.copyTextureToBuffer(
          { texture: outTex },
          { buffer: readback, bytesPerRow },
          { width, height },
        );
        device.queue.submit([enc.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(readback.getMappedRange());
        const out = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
          out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
        }
        readback.unmap();
        return out;
      };

      const pixelAt = (img: Uint8Array, x: number, y: number) => {
        const idx = (y * width + x) * 4;
        return [img[idx] ?? 0, img[idx + 1] ?? 0, img[idx + 2] ?? 0] as const;
      };
      const expectSkyBlue = (rgb: readonly [number, number, number], label: string) => {
        expect(rgb[2], `${label} expected blue sky, got rgb=[${rgb}]`).toBeGreaterThan(200);
        expect(rgb[0], `${label} expected blue sky, got rgb=[${rgb}]`).toBeLessThan(20);
      };
      const expectGroundOrange = (rgb: readonly [number, number, number], label: string) => {
        expect(rgb[0], `${label} expected orange ground, got rgb=[${rgb}]`).toBeGreaterThan(200);
        expect(rgb[2], `${label} expected orange ground, got rgb=[${rgb}]`).toBeLessThan(20);
      };

      // Mode 0 (`flat`): upper half is blue sky, lower half is orange ground.
      const flat = await renderAndRead(0);
      expectSkyBlue(pixelAt(flat, 32, 24), 'flat top');
      expectGroundOrange(pixelAt(flat, 32, 40), 'flat bottom');

      // Mode 1 (`environment`): top of viewport (+Y) must be blue sky, bottom (-Y) orange ground.
      const env = await renderAndRead(1);
      expectSkyBlue(pixelAt(env, 32, 12), 'environment top (+Y)');
      expectGroundOrange(pixelAt(env, 32, 52), 'environment bottom (-Y)');

      // Mode 2 (`cross`): 4x3 layout centered at (32, 32), fit scale = 0.9*64/8 = 7.2 => width=57.6, height=43.2.
      // Cell (col=1, row=0) is +Y face (~x=25, y=18); cell (col=1, row=2) is -Y face (~x=25, y=46).
      const cross = await renderAndRead(2);
      expectSkyBlue(pixelAt(cross, 25, 18), 'cross +Y top face');
      expectGroundOrange(pixelAt(cross, 25, 46), 'cross -Y bottom face');

      // Mode 3 (`face`): face 2 (+Y) must be blue sky, face 3 (-Y) must be orange ground,
      // and face 4 (+Z) must have blue sky on top and orange ground on bottom.
      const facePosY = await renderAndRead(3, 2);
      expectSkyBlue(pixelAt(facePosY, 32, 32), 'face +Y center');
      const faceNegY = await renderAndRead(3, 3);
      expectGroundOrange(pixelAt(faceNegY, 32, 32), 'face -Y center');
      const facePosZ = await renderAndRead(3, 4);
      expectSkyBlue(pixelAt(facePosZ, 32, 16), 'face +Z upper half');
      expectGroundOrange(pixelAt(facePosZ, 32, 48), 'face +Z lower half');

      const validationError = await device.popErrorScope();
      expect(validationError).toBeNull();
    } finally {
      srcTex.destroy();
      outTex.destroy();
      viewBuf.destroy();
      matBuf.destroy();
      vb.destroy();
      readback.destroy();
      device.destroy();
    }
  }, 60_000);
});
