import {
  type BindingSetId,
  createRenderKernel,
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
} from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, requestAdapterFrom } from '@forgeax/engine-rhi-webgpu';
import { expect } from 'vitest';
import { particleRendererRenderState } from '../feature/particle-resources';
import { coalesceVfxRasterPasses } from '../feature/raster-passes';

const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_COPY_DST = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
const GPU_TEX_COPY_SRC = 0x01;

// This isolates the real particle blend contract and ordered scene-attachment
// writes directly on KernelRenderGraph. The managed VFX/Host companion test proves
// which emitter order the producer supplies; this gate does not pretend to run a
// cooked VFX kernel.
export async function verifyParticleRasterCoalescing() {
  // Keep both handles at the public provider seam, within this package's
  // production test compilation boundary (no foreign test-fixture import).
  let native: GPUDevice | undefined;
  const adapter = (
    await requestAdapterFrom({
      async requestAdapter(options) {
        const provider = await navigator.gpu.requestAdapter(options);
        if (provider === null) return null;
        return {
          features: provider.features,
          limits: provider.limits,
          async requestDevice(descriptor) {
            const device = await provider.requestDevice(descriptor);
            native = device;
            return device;
          },
        };
      },
    })
  ).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  if (native === undefined) throw new Error('Particle provider did not create a native device');
  native.pushErrorScope('validation');
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate,
    })
  ).unwrap();
  const width = 8;
  const height = 8;
  const state = particleRendererRenderState('billboard', undefined, undefined);
  const shaderId = kernel.assets
    .registerShaderProgram({
      code: `
        @group(0) @binding(0) var<uniform> tint: vec4<f32>;
        @vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
          var points = array<vec2<f32>,3>(vec2<f32>(-1,-1),vec2<f32>(3,-1),vec2<f32>(-1,3));
          return vec4<f32>(points[i],0,1);
        }
        @fragment fn fragment() -> @location(0) vec4<f32> { return tint; }
      `,
      vertexEntryPoint: 'vertex',
      fragmentEntryPoint: 'fragment',
      layoutFamilyId: 0,
      colorFormats: ['rgba8unorm'],
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      ...(state?.blend === undefined ? {} : { blendState: state.blend }),
      label: 'vfx.particle-pass-order.tint',
    })
    .unwrap();

  const colors = [
    [0.5, 0, 0, 0.5],
    [0, 0, 0.5, 0.5],
  ];
  const colorBuffers = colors.map((color, idx) => {
    const id = kernel.assets
      .createBuffer({
        size: 16,
        usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
        label: `vfx.particle-pass-order.tint.${idx}`,
      })
      .unwrap();
    kernel.assets.writeBuffer(id, 0, new Uint8Array(Float32Array.from(color).buffer)).unwrap();
    return id;
  });

  let nextTicket = 1;
  try {
    const render = async (order: readonly number[], coalesced: boolean) => {
      const targetTexId = kernel.assets
        .createTexture({
          width,
          height,
          format: gpuTextureFormatToCode('rgba8unorm'),
          usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC,
          label: 'vfx.particle-pass-order.scene-color',
        })
        .unwrap();
      const ticketId = nextTicket++;
      const commands: number[] = [];
      const builder = new KernelRenderGraphBuilder<undefined>();
      const sceneColor = builder
        .importTexture('scene-color', { width, height, format: 'rgba8unorm' }, () => targetTexId)
        .unwrap();

      builder
        .addRasterPass('clear', {
          colorAttachments: [
            { target: sceneColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          encode: () => {},
        })
        .unwrap();

      const declarations: Parameters<typeof coalesceVfxRasterPasses>[0] = order.map((color) => ({
        kind: 'raster',
        name: `emitter-${color}.raster`,
        colorAttachments: [{ target: 'scene-color', loadOp: 'load', storeOp: 'store' }],
        draws: [
          {
            program: 'tint',
            bindings: [String(color)],
            vertexData: [],
            draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
          },
        ],
      }));
      const raster = coalesced ? coalesceVfxRasterPasses(declarations, 'blended') : declarations;
      expect(raster).toHaveLength(coalesced ? 1 : order.length);

      for (const declaration of raster) {
        const preparedSets: BindingSetId[] = [];
        builder
          .addRasterPass(declaration.name, {
            colorAttachments: [{ target: sceneColor, loadOp: 'load', storeOp: 'store' }],
            prepare: (_frame, resources) => {
              preparedSets.length = 0;
              for (const draw of declaration.draws) {
                const color = Number(draw.bindings[0]);
                const bufId = colorBuffers[color];
                if (bufId === undefined) throw new Error('Missing particle color binding');
                preparedSets.push(resources.beginBindingSet().bindBuffer(0, bufId, 0).finish());
              }
            },
            encode: (enc) => {
              for (let idx = 0; idx < declaration.draws.length; idx += 1) {
                const draw = declaration.draws[idx];
                const setId = preparedSets[idx];
                if (draw === undefined || setId === undefined) continue;
                commands.push(Number(draw.bindings[0]));
                enc.drawFullscreen(shaderId, setId);
              }
            },
          })
          .unwrap();
      }

      builder
        .addReadbackPass('readback', {
          source: sceneColor,
          ticketId,
        })
        .unwrap();

      const compiled = builder.compile({ surfaceSize: { width, height } }).unwrap();
      try {
        compiled.execute(kernel, undefined).unwrap();
        const rb = (await kernel.readbackTicket?.(ticketId))?.unwrap();
        if (rb === undefined) throw new Error('Kernel does not support texture readbackTicket');
        const pixels = Array.from(rb.pixels);
        expect(commands).toEqual(order);
        return pixels;
      } finally {
        kernel.assets.destroyTexture(targetTexId).unwrap();
      }
    };

    const queued = await render([0, 1], true);
    const retainedFirst = await render([1, 0], true);
    expect(queued).toEqual(await render([0, 1], false));
    expect(retainedFirst).toEqual(await render([1, 0], false));
    for (const [actual, expected] of [
      [queued, [64, 0, 128, 191]],
      [retainedFirst, [128, 0, 64, 191]],
    ] as const)
      for (const [index, value] of actual.entries()) {
        const expectedValue = expected[index % 4];
        if (expectedValue === undefined) throw new Error('Missing expected particle color');
        expect(Math.abs(value - expectedValue)).toBeLessThanOrEqual(1);
      }
    expect(queued).not.toEqual(retainedFirst);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    for (const id of colorBuffers) kernel.assets.destroyBuffer(id);
    kernel.assets.destroyShaderProgram(shaderId);
    kernel.dispose();
    native.destroy();
  }
}
