import { halfFloat } from '@forgeax/engine-math';
import {
  type BindingSetId,
  type KernelBindGroupLayoutEntry,
  KernelRenderGraphBuilder,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { earthAtmosphere } from './atmosphere-fixture';
import { runAtmosphereTables } from './atmosphere-tables-gpu';
import { VIEW_UNIFORM_BYTES, writeAtmosphereUniform } from './atmosphere-view-ubo.fixture';
import { browserShaderEntries } from './browser-shader-entries.fixture';

const FRAGMENT_STAGE = 2;

const VISIBILITY_GROUP_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: FRAGMENT_STAGE,
    texture: { sampleType: 'depth', viewDimension: '2d-array' },
  },
  { binding: 1, visibility: FRAGMENT_STAGE, sampler: { type: 'comparison' } },
  {
    binding: 2,
    visibility: FRAGMENT_STAGE,
    texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
  },
  { binding: 3, visibility: FRAGMENT_STAGE, sampler: { type: 'filtering' } },
  {
    binding: 4,
    visibility: FRAGMENT_STAGE,
    buffer: { type: 'uniform', minBindingSize: VIEW_UNIFORM_BYTES },
  },
];

async function runAtmosphereTablesOnWebGl2Kernel(
  kernel: WasmWgpuRenderKernel,
  source: string,
): Promise<
  readonly {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly values: Float32Array;
  }[]
> {
  const assets = kernel.assets;
  const values = new Float32Array(VIEW_UNIFORM_BYTES / 4);
  values.set([0, -0.6, 0.8], 16);
  values.set([100000, 100000, 100000], 20);
  values.set([0, 1, 0], 24);
  writeAtmosphereUniform(values, 292, earthAtmosphere);
  const viewBytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);

  const uniformBuf = assets
    .createBuffer({ size: VIEW_UNIFORM_BYTES, usage: 0x48, label: 'atmo-tables-view' }, viewBytes)
    .unwrap();
  const linearSampler = assets
    .createSampler({ minFilter: 'linear', magFilter: 'linear', label: 'atmo-tables-linear' })
    .unwrap();
  const compareSampler = assets
    .createSampler({ compare: 'greater-equal', label: 'atmo-tables-compare' })
    .unwrap();
  const shadowTex = assets
    .createTexture({
      width: 1,
      height: 1,
      arrayLayerCount: 1,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage: 0x14,
      label: 'atmo-tables-shadow',
    })
    .unwrap();
  const whiteTex = assets
    .createTexture({
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: 0x14,
      label: 'atmo-tables-white',
    })
    .unwrap();

  const specs = [
    { name: 'transmittance', width: 256, height: 64, ticketId: 1 },
    { name: 'multiple_scattering', width: 32, height: 32, ticketId: 2 },
    { name: 'sky_view', width: 192, height: 208, ticketId: 3 },
  ] as const;

  const targetTextures = specs.map((spec) => ({
    ...spec,
    textureId: assets
      .createTexture({
        width: spec.width,
        height: spec.height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: 0x15,
        label: `atmo-tables-${spec.name}`,
      })
      .unwrap(),
  }));

  const shaderIds = specs.map((spec, index) => {
    const group0: KernelBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: FRAGMENT_STAGE,
        buffer: { type: 'uniform', minBindingSize: VIEW_UNIFORM_BYTES },
      },
      ...specs.slice(0, index).map((_, i) => ({
        binding: i + 1,
        visibility: FRAGMENT_STAGE,
        texture: { sampleType: 'float' as const, viewDimension: '2d' as const },
      })),
      ...(index > 0
        ? [{ binding: 3, visibility: FRAGMENT_STAGE, sampler: { type: 'filtering' as const } }]
        : []),
    ];
    return assets
      .registerShaderProgram({
        code: source,
        vertexEntryPoint: 'atmosphere_tables_vs',
        fragmentEntryPoint: `atmosphere_${spec.name}_fragment`,
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        bindGroupLayouts: spec.name === 'sky_view' ? [group0, VISIBILITY_GROUP_LAYOUT] : [group0],
        label: `atmo-tables-${spec.name}-webgl2`,
      })
      .unwrap();
  });

  try {
    const builder = new KernelRenderGraphBuilder<null>();
    const handles = targetTextures.map((target) =>
      builder
        .importTexture(
          target.name,
          { format: 'rgba16float', width: target.width, height: target.height },
          () => target.textureId,
        )
        .unwrap(),
    );
    const shadowHandle = builder
      .importTexture(
        'shadow',
        { format: 'depth32float', width: 1, height: 1, arrayLayerCount: 1 },
        () => shadowTex,
      )
      .unwrap();
    const whiteHandle = builder
      .importTexture('white', { format: 'rgba8unorm', width: 1, height: 1 }, () => whiteTex)
      .unwrap();

    for (const [index, target] of targetTextures.entries()) {
      const targetHandle = handles[index];
      const shaderId = shaderIds[index];
      if (targetHandle === undefined || shaderId === undefined)
        throw new Error('missing atmosphere table pass setup');
      const prevHandles = handles.slice(0, index);
      let group0Bg: BindingSetId | 0 = 0;
      let group1Bg: BindingSetId | 0 = 0;
      builder
        .addRasterPass(`atmo-${target.name}`, {
          reads: [
            ...prevHandles,
            ...(target.name === 'sky_view' ? [shadowHandle, whiteHandle] : []),
          ],
          colorAttachments: [
            {
              target: targetHandle,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          prepare: (_frame, res) => {
            const b0 = res.beginBindingSet();
            b0.bindBuffer(0, uniformBuf, 0, VIEW_UNIFORM_BYTES);
            for (const [i, prev] of prevHandles.entries()) {
              res.bindTexture(b0, i + 1, prev);
            }
            if (index > 0) b0.bindSampler(3, linearSampler);
            group0Bg = b0.finish();

            if (target.name === 'sky_view') {
              const b1 = res.beginBindingSet();
              b1.bindTextureView(0, res.texture(shadowHandle), { dimension: '2d-array' });
              b1.bindSampler(1, compareSampler);
              res.bindTexture(b1, 2, whiteHandle);
              b1.bindSampler(3, linearSampler);
              b1.bindBuffer(4, uniformBuf, 0, VIEW_UNIFORM_BYTES);
              group1Bg = b1.finish();
            }
          },
          encode: (pass) => {
            pass.setShaderPipeline(shaderId);
            pass.setBindGroup(0, group0Bg as BindingSetId);
            if (target.name === 'sky_view') {
              pass.setBindGroup(1, group1Bg as BindingSetId);
            }
            pass.draw(3);
          },
        })
        .unwrap();
      builder
        .addReadbackPass(`readback-${target.name}`, {
          source: targetHandle,
          ticketId: target.ticketId,
        })
        .unwrap();
    }

    const compiled = builder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
    compiled.execute(kernel, null, { frameId: 1, surfaceWidth: 32, surfaceHeight: 32 }).unwrap();
    const results = [];
    for (const target of targetTextures) {
      const read = (await kernel.readbackTicket(target.ticketId)).unwrap();
      expect(read.width).toBe(target.width);
      expect(read.height).toBe(target.height);
      const view = new DataView(read.pixels.buffer, read.pixels.byteOffset, read.pixels.byteLength);
      const count = target.width * target.height * 4;
      const decoded = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        decoded[i] = halfFloat.f16ToF32(view.getUint16(i * 2, true));
      }
      results.push({
        name: target.name,
        width: target.width,
        height: target.height,
        values: decoded,
      });
    }
    return results;
  } finally {
    for (const id of shaderIds) assets.destroyShaderProgram(id);
    for (const target of targetTextures) assets.destroyTexture(target.textureId);
    assets.destroyTexture(shadowTex);
    assets.destroyTexture(whiteTex);
    assets.destroySampler(linearSampler);
    assets.destroySampler(compareSampler);
    assets.destroyBuffer(uniformBuf);
  }
}

it('matches all physical sky LUT texels across WebGPU compute, raster and actual WebGL2', {
  timeout: 180000,
}, async () => {
  const entries = await browserShaderEntries([
    'forgeax_atmosphere::luts',
    'forgeax_atmosphere::luts_fragment',
  ]);
  const source = (entry: string) => {
    const found = entries.find((row) => row.wgsl.includes(`fn ${entry}(`));
    if (found === undefined) throw new Error(`missing published ${entry}`);
    return found.wgsl;
  };
  const native = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  let glKernel: WasmWgpuRenderKernel | undefined;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 32;
  try {
    const reference = await runAtmosphereTables(
      native,
      (desc) => webgpu.createShaderModuleImmediate(native, desc),
      source('atmosphere_transmittance'),
      'compute',
    );
    const raster = await runAtmosphereTables(
      native,
      (desc) => webgpu.createShaderModuleImmediate(native, desc),
      source('atmosphere_transmittance_fragment'),
      'fragment',
    );
    const mod = (await ensureReady()) as unknown as WasmWgpuKernelModule;
    glKernel = await WasmWgpuRenderKernel.createForCanvas(mod, canvas, 'webgl2');
    expect(glKernel.supportsScene4Bgl()).toBe(false);
    const gl = await runAtmosphereTablesOnWebGl2Kernel(
      glKernel,
      source('atmosphere_transmittance_fragment'),
    );
    const summaries = [];
    for (const [lane, actual] of [
      ['webgpu-fragment', raster],
      ['wgpu-webgl2-fragment', gl],
    ] as const) {
      for (const [index, expected] of reference.entries()) {
        const table = actual[index];
        expect(table?.name).toBe(expected.name);
        if (table === undefined) throw new Error('missing physical table');
        let maximum = 0,
          maximumRgb = 0;
        for (const [channel, value] of table.values.entries()) {
          expect(Number.isFinite(value)).toBe(true);
          if (channel % 4 !== 3) maximumRgb = Math.max(maximumRgb, value);
          const target = expected.values[channel] ?? 0;
          maximum = Math.max(maximum, Math.abs(value - target) / Math.max(0.001, Math.abs(target)));
        }
        expect(maximum, `${lane} ${table.name}`).toBeLessThan(0.005);
        expect(maximumRgb, `${lane} ${table.name} nonzero transport`).toBeGreaterThan(0.001);
        summaries.push({
          lane,
          table: table.name,
          channels: table.values.length,
          maximumRelativeError: maximum,
          maximumRgb,
        });
      }
    }
    // Independent vertical Beer-law integral at the bottom-left transmittance texel.
    const medium = earthAtmosphere;
    const rayleigh =
      medium.rayleighScaleHeight *
      (1 - Math.exp(-medium.atmosphereHeight / medium.rayleighScaleHeight));
    const mie =
      medium.mieScaleHeight * (1 - Math.exp(-medium.atmosphereHeight / medium.mieScaleHeight));
    for (let channel = 0; channel < 3; channel++) {
      const expected = Math.exp(
        -(medium.rayleighScattering[channel] ?? 0) * rayleigh -
          (medium.mieScattering + medium.mieAbsorption) * mie -
          (medium.absorption[channel] ?? 0) * medium.absorptionHalfWidth,
      );
      expect(Math.abs((gl[0]?.values[channel] ?? 0) - expected)).toBeLessThan(0.002);
    }
    await commands.writeFile(
      'artifacts/ci-focus/atmosphere-background/tables.json',
      JSON.stringify(summaries),
    );
  } finally {
    webgpu.disposeDevice(native);
    glKernel?.dispose();
  }
});
