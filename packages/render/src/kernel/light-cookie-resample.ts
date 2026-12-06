import type { KernelSceneLightFunctions } from '@forgeax/engine-render-kernel';
import type {
  BindGroupLayout,
  Buffer,
  RenderPipeline,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL } from '@forgeax/engine-shader';
import { mipDimension, type TextureAsset } from '@forgeax/engine-types';
import { bgBuf, bglBuf, bglTex, bgView, STAGE_F } from '../assembly/bgl-helpers';
import {
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import { COOKIE_MIP_LEVEL_COUNT, COOKIE_SLICE_SIZE } from '../prepare/extended-lighting/resources';

/** Reconstructs the published linear cookie chain from a compressed GPU texture. */
export class KernelLightCookieResampler {
  private constructor(
    private readonly rhi: KernelSceneLightFunctions,
    private readonly layout: BindGroupLayout,
    private readonly pipeline: RenderPipeline,
    private readonly floating: Texture,
    private readonly uniforms: Buffer,
    private readonly stride: number,
    private readonly words: Uint32Array,
  ) {}

  static create(rhi: KernelSceneLightFunctions): KernelLightCookieResampler | undefined {
    const { device } = rhi;
    const code = rhi.createShaderModule(device, {
      label: 'light-texture-resample',
      code: LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL,
    });
    if (!code.ok) return undefined;
    const layout = device.createBindGroupLayout({
      label: 'light-texture-resample-layout',
      entries: [
        bglBuf(0, STAGE_F, 'uniform'),
        bglTex(1, STAGE_F, 'unfilterable-float', '2d'),
        bglTex(2, STAGE_F, 'unfilterable-float', '2d'),
      ],
    });
    if (!layout.ok) return undefined;
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout.value] });
    if (!pipelineLayout.ok) return undefined;
    const pipeline = device.createRenderPipeline({
      label: 'light-texture-resample',
      layout: pipelineLayout.value,
      vertex: { module: code.value, entryPoint: 'light_texture_fullscreen', buffers: [] },
      fragment: {
        module: code.value,
        entryPoint: 'light_texture_resample_fragment',
        targets: [{ format: 'rgba32float' }, { format: 'rgba8unorm' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    if (!pipeline.ok) return undefined;
    const floating = device.createTexture({
      label: 'light-texture-resample-mips',
      size: { width: COOKIE_SLICE_SIZE, height: COOKIE_SLICE_SIZE, depthOrArrayLayers: 1 },
      format: 'rgba32float',
      mipLevelCount: COOKIE_MIP_LEVEL_COUNT,
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    });
    if (!floating.ok) return undefined;
    const stride = Math.max(32, device.limits.minUniformBufferOffsetAlignment ?? 256);
    const words = new Uint32Array((stride / 4) * COOKIE_MIP_LEVEL_COUNT);
    const uniforms = device.createBuffer({
      label: 'light-texture-resample-uniforms',
      size: words.byteLength,
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_UNIFORM,
    });
    if (!uniforms.ok) {
      device.destroyTexture(floating.value);
      return undefined;
    }
    return new KernelLightCookieResampler(
      rhi,
      layout.value,
      pipeline.value,
      floating.value,
      uniforms.value,
      stride,
      words,
    );
  }

  upload(source: TextureView, asset: TextureAsset, target: Texture, slice: number): boolean {
    const { device } = this.rhi;
    const encoder = device.createCommandEncoder({ label: 'light-texture-resample-upload' });
    if (!encoder.ok) return false;
    let previous = source;
    for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level++) {
      const levelDesc = {
        dimension: '2d' as const,
        baseMipLevel: level,
        mipLevelCount: 1,
        arrayLayerCount: 1,
      };
      const next = device.createTextureView(this.floating, levelDesc);
      const normalized = device.createTextureView(target, { ...levelDesc, baseArrayLayer: slice });
      if (!next.ok || !normalized.ok) return false;
      const binding = device.createBindGroup({
        layout: this.layout,
        entries: [
          bgBuf(0, this.uniforms, level * this.stride, 32),
          bgView(1, source),
          bgView(2, previous),
        ],
      });
      if (!binding.ok) return false;
      const base = (level * this.stride) / 4;
      this.words[base] = asset.shape.extent.width;
      this.words[base + 1] = asset.shape.extent.height;
      this.words[base + 2] =
        asset.format.startsWith('bc4-') || asset.format.startsWith('eac-r11') ? 1 : 0;
      this.words[base + 3] = level;
      this.words[base + 6] = mipDimension(COOKIE_SLICE_SIZE, level);
      const pass = encoder.value.beginRenderPass({
        label: `light-texture-resample-mip-${level}`,
        colorAttachments: [next.value, normalized.value].map((view) => ({
          view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 0],
        })),
      });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, binding.value);
      pass.draw(3);
      pass.end();
      previous = next.value;
    }
    if (!device.queue.writeBuffer(this.uniforms, 0, this.words).ok) return false;
    const commands = encoder.value.finish();
    return commands.ok && device.queue.submit([commands.value]).ok;
  }

  dispose(): void {
    this.rhi.device.destroyTexture(this.floating);
    this.rhi.device.destroyBuffer(this.uniforms);
  }
}
