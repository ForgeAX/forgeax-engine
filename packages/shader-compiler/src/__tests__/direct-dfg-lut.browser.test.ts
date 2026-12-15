/// <reference types="vite/client" />

import {
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine/render-kernel';
import { ensureReady } from '@forgeax/engine/render-wasm';
import { composeShader } from '@forgeax/engine-shader-compiler/naga';
import { expect, it } from 'vitest';
import brdfSource from '../../../shader/src/brdf.wgsl?raw';
import { directDfgLutBytes } from '../../../shader/src/direct-dfg-lut-data';
import anisotropySource from '../../../shader/src/material/physical/anisotropy.wgsl?raw';
import clearcoatSource from '../../../shader/src/material/physical/clearcoat.wgsl?raw';
import sheenSource from '../../../shader/src/material/physical/sheen.wgsl?raw';
import { referenceBytes, referenceFit } from './direct-dfg-reference';

// Centers, interpolation and clamp edges exercise the actual compiled providers.
// Full native texture comparison remains in direct-dfg-lut.dawn.test.ts.
const samples = [
  [-0.25, -0.25],
  [0.03125, 0.03125],
  [0.5, 0.5],
  [0.40625, 0.65625],
  [0.046875, 0.25],
  [1.25, 0.75],
  [0.75, 1.25],
  [1.25, 1.25],
] as const;

it.each([
  'fit',
  'lut',
] as const)('runs direct DFG %s without shader arrays on the real WebGL backend', async (mode) => {
  const canvas = document.createElement('canvas');
  canvas.width = samples.length;
  canvas.height = 1;
  document.body.append(canvas);
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, 'webgl2');
  const gl = canvas.getContext('webgl2');
  if (!gl) throw new Error('DFG code generation regression requires the real WebGL2 backend');
  const fragmentSources: string[] = [];
  const shaderSource = gl.shaderSource;
  try {
    const textures: TextureId[] = [];
    if (mode === 'lut') {
      expect(directDfgLutBytes()).toEqual(referenceBytes);
      for (const bytes of [directDfgLutBytes(), referenceBytes]) {
        textures.push(
          kernel.assets
            .createTexture(
              { width: 16, height: 16, format: TEXTURE_FORMAT_RG16_FLOAT, usage: 0x02 | 0x04 },
              bytes,
            )
            .unwrap(),
        );
      }
    }
    const sampler = kernel.assets
      .createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      })
      .unwrap();
    const code = await composeShader(
      `
#import forgeax_pbr::brdf::{sampleDirectDfg}
#ifdef DIRECT_DFG_LUT_AVAILABLE
@group(0) @binding(0) var production: texture_2d<f32>;
@group(0) @binding(1) var reference: texture_2d<f32>;
@group(0) @binding(2) var filtering: sampler;
#endif
const coordinates = array<vec2<f32>, ${samples.length}>(
    ${samples.map(([u, v]) => `vec2<f32>(${u}, ${v})`).join(',\n  ')}
);
@vertex fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let x = f32((index << 1u) & 2u);
    let y = f32(index & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = coordinates[u32(position.x)];
#ifdef DIRECT_DFG_LUT_AVAILABLE
    return vec4<f32>(sampleDirectDfg(uv.x, uv.y, true, production, filtering),
    textureSampleLevel(reference, filtering, uv, 0.0).xy);
#else
    return vec4<f32>(sampleDirectDfg(uv.x, uv.y, false), 0.0, 1.0);
#endif
}
`,
      {
        'forgeax_pbr::brdf': brdfSource,
        'forgeax_pbr::anisotropy': anisotropySource,
        'forgeax_pbr::clearcoat': clearcoatSource,
        'forgeax_pbr::sheen': sheenSource,
      },
      mode === 'lut' ? { DIRECT_DFG_LUT_AVAILABLE: true } : {},
    );
    // Observe the source actually given to this canvas's GL driver; forward every call
    // unchanged and restore the method after the frame that compiles the pipeline.
    gl.shaderSource = function (shader, source) {
      if (this.getShaderParameter(shader, this.SHADER_TYPE) === this.FRAGMENT_SHADER) {
        fragmentSources.push(source);
      }
      shaderSource.call(this, shader, source);
    };
    const program = kernel.assets
      .registerShaderProgram({
        code,
        vertexEntryPoint: 'vs',
        fragmentEntryPoint: 'fs',
        layoutFamilyId: 0,
        colorFormats: ['rgba32float'],
        bindGroupLayouts:
          mode === 'lut'
            ? [
                [
                  { binding: 0, visibility: 2, texture: { sampleType: 'float' } },
                  { binding: 1, visibility: 2, texture: { sampleType: 'float' } },
                  { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
                ],
              ]
            : [],
        label: 'direct-dfg',
      })
      .unwrap();
    const rec = kernel.beginFrame(1, samples.length, 1).unwrap();
    const target = rec.acquireTempTexture(
      TEXTURE_FORMAT_RGBA32_FLOAT,
      samples.length,
      1,
      1,
      1,
      1,
      0x10 | 0x01,
    );
    let bindings = 0;
    const [productionTexture, referenceTexture] = textures;
    if (productionTexture !== undefined && referenceTexture !== undefined) {
      bindings = rec
        .beginBindingSet()
        .bindTexture(0, productionTexture)
        .bindTexture(1, referenceTexture)
        .bindSampler(2, sampler)
        .finish();
    }
    rec.beginRenderPass({
      labelId: 1,
      colorAttachments: [{ texture: target, clearColor: [-1, -1, -1, -1] }],
    });
    rec.drawFullscreen(program, bindings as never);
    rec.endRenderPass();
    rec.requestReadback(target, 7);
    kernel.submitFrame(rec).unwrap();
    gl.shaderSource = shaderSource;
    const read = (await kernel.readbackTicket(7)).unwrap();
    expect(read.format).toBe('rgba32float');
    const values = new Float32Array(
      read.pixels.buffer,
      read.pixels.byteOffset,
      read.pixels.byteLength / 4,
    );
    for (const [index, [u, v]] of samples.entries()) {
      const expected =
        mode === 'fit'
          ? referenceFit(u, v)
          : [values[index * 4 + 2] ?? NaN, values[index * 4 + 3] ?? NaN];
      for (const [channel, value] of expected.entries()) {
        const actual = values[index * 4 + channel];
        expect(actual, `DFG(${u}, ${v}) channel ${channel}`).toBeTypeOf('number');
        expect(Math.abs((actual ?? NaN) - value)).toBeLessThan(0.000002);
      }
    }

    expect(fragmentSources).toHaveLength(1);
    const fragment = fragmentSources[0] ?? '';
    // Keep the performance regression on the actual driver input, regardless
    // of whether Naga chooses helpers or inlines the selected provider.
    expect(fragment).not.toMatch(/\buint\s+\w+\s*\[\s*256\s*\]/);
    expect(fragment).not.toContain('three_r184_dfg_lut');
    if (mode === 'fit') expect(fragment).not.toMatch(/uniform\s+\w*sampler/);
    else expect(fragment).toContain('sampler2D');
  } finally {
    gl.shaderSource = shaderSource;
    kernel.dispose();
    canvas.remove();
  }
});
