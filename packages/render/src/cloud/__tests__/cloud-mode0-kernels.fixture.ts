/// <reference types="@webgpu/types" />
import {
  float32ToHalf,
  halfToFloat32,
  type KernelPipelineTargets,
} from '@forgeax/engine-render-kernel';
import { cloudComposeWgsl } from '../kernel-wgsl';
import { CLOUD_FOG_FLOATS } from '../lighting/lighting';
import { CloudFrameUniform, captureCloudCamera } from '../tracing/frame';
import { cloudPixelOffset, cloudViewLayout } from '../tracing/view';
import { cloudSceneTarget } from '../view-graph';
import { cloudFrame, volumeLayer } from './volume.fixture';

/** Small real WebGPU targets for exercising production cloud programs. */
export class CloudGpuFixture {
  private readonly owned: (GPUTexture | GPUBuffer)[] = [];
  constructor(readonly device: GPUDevice) {}
  dispose() {
    for (const resource of this.owned) resource.destroy();
  }

  target(
    width: number,
    height: number,
    format: GPUTextureFormat = 'rgba16float',
    extraUsage: GPUTextureUsageFlags = 0,
  ): GPUTexture {
    const result = this.device.createTexture({
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        extraUsage,
    });
    this.owned.push(result);
    return result;
  }

  uniform(bytes: Uint8Array): GPUBindingResource {
    const buffer = this.device.createBuffer({
      size: bytes.byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM,
    });
    this.owned.push(buffer);
    this.device.queue.writeBuffer(buffer, 0, bytes as Uint8Array<ArrayBuffer>);
    return { buffer };
  }

  frame(width: number, height: number, mode: number, history = false, finiteFarMeters?: number) {
    const frame = cloudFrame();
    if (finiteFarMeters !== undefined) {
      const near = 0.1;
      const far = finiteFarMeters;
      const projection = new Float32Array([
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        near / (far - near),
        -1,
        0,
        0,
        (far * near) / (far - near),
        0,
      ]);
      frame.camera.viewProj.set(projection);
      frame.camera.unjitteredViewProj?.set(projection);
    }
    const layer = volumeLayer({}, { mode });
    const camera = captureCloudCamera(frame, new Float32Array(16));
    const layout = cloudViewLayout([width, height], layer.rendering);
    const ubo = new CloudFrameUniform();
    if (
      !ubo.write(frame, layer, {
        layout,
        camera,
        offset: cloudPixelOffset(mode, 0),
        noiseFrame: 1,
        previous: history ? { ...camera, preExposure: 4 } : undefined,
        previousSize: layout.reconstruct,
        forward: false,
        emptySpace: false,
      })
    )
      throw new Error('Invalid test camera');
    return this.uniform(ubo.bytes);
  }

  color(
    width: number,
    height: number,
    rgba: readonly number[] | ((x: number, y: number) => readonly number[]),
  ): GPUTexture {
    const output = this.target(width, height);
    const texels = new Uint16Array(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const color = typeof rgba === 'function' ? rgba(x, y) : rgba;
        for (let c = 0; c < 4; c++) texels[(y * width + x) * 4 + c] = float32ToHalf(color[c] ?? 0);
      }
    this.device.queue.writeTexture({ texture: output }, texels, { bytesPerRow: width * 8 }, [
      width,
      height,
    ]);
    return output;
  }

  async draw(
    code: string,
    resources: Record<number, GPUBindingResource>,
    colors: GPUTexture[],
    depth?: GPUTexture,
    blend?: GPUBlendState,
  ): Promise<void> {
    const module = this.device.createShaderModule({ code });
    const pipeline = await this.device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: colors.map((t) => ({ format: t.format, ...(blend ? { blend } : {}) })),
      },
      ...(depth
        ? {
            depthStencil: {
              format: depth.format,
              depthCompare: 'always' as const,
              depthWriteEnabled: true,
            },
          }
        : {}),
    });
    const command = this.device.createCommandEncoder();
    const pass = command.beginRenderPass({
      colorAttachments: colors.map((t) => ({
        view: t.createView(),
        loadOp: blend ? 'load' : 'clear',
        storeOp: 'store',
      })),
      ...(depth
        ? {
            depthStencilAttachment: {
              view: depth.createView(),
              depthLoadOp: 'clear' as const,
              depthClearValue: 0,
              depthStoreOp: 'store' as const,
            },
          }
        : {}),
    });
    pass.setPipeline(pipeline);
    if (Object.keys(resources).length)
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: Object.entries(resources).map(([binding, resource]) => ({
            binding: Number(binding),
            resource,
          })),
        }),
      );
    pass.draw(3);
    pass.end();
    this.device.queue.submit([command.finish()]);
  }

  async read(texture: GPUTexture): Promise<Float32Array> {
    const { width, height, format } = texture;
    const depth = format === 'depth32float';
    const channels = depth ? 1 : format === 'rg16float' ? 2 : 4;
    const rowBytes = width * channels * (depth ? 4 : 2);
    const pitch = Math.ceil(rowBytes / 256) * 256;
    const buffer = this.device.createBuffer({
      size: pitch * height,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    this.owned.push(buffer);
    const encoder = this.device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture, aspect: depth ? 'depth-only' : 'all' },
      { buffer, bytesPerRow: pitch },
      [width, height],
    );
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const data = buffer.getMappedRange();
    const out = new Float32Array(width * height * channels);
    for (let y = 0; y < height; y++) {
      const row = depth
        ? new Float32Array(data, pitch * y, width)
        : Float32Array.from(new Uint16Array(data, pitch * y, width * channels), (v) =>
            halfToFloat32(v),
          );
      out.set(row, y * width * channels);
    }
    buffer.unmap();
    return out;
  }
}

export async function readCloudComposition(
  device: GPUDevice,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly transport?:
      | readonly [number, number, number, number]
      | ((x: number, y: number) => readonly number[]);
    readonly refractionDownsample?: 1 | 2;
    readonly sceneMeters?: number;
    readonly cloudMeters?: number;
    readonly opacity?: number;
    readonly finiteFarMeters?: number;
    readonly clearDepthValue?: number;
  } = {},
): Promise<Float32Array> {
  const gpu = new CloudGpuFixture(device);
  const width = options.width ?? 4,
    height = options.height ?? 4;
  const refraction = options.refractionDownsample !== undefined;
  const sceneWidth = width * (options.refractionDownsample ?? 1);
  const sceneHeight = height * (options.refractionDownsample ?? 1);
  const volumeWidth = refraction ? Math.ceil(sceneWidth / 2) : width;
  const volumeHeight = refraction ? Math.ceil(sceneHeight / 2) : height;
  try {
    const depth = gpu.target(width, height, 'depth32float');
    const clear = device.createCommandEncoder();
    clear
      .beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: 'clear',
          depthClearValue: options.clearDepthValue ?? 0.1 / (options.sceneMeters ?? 10000),
          depthStoreOp: 'store',
        },
      })
      .end();
    device.queue.submit([clear.finish()]);
    const cloud = gpu.color(volumeWidth, volumeHeight, options.transport ?? [0, 0, 0, 1]);
    const distances = gpu.color(volumeWidth, volumeHeight, [
      (options.cloudMeters ?? 1000) * 0.001,
      10,
      0,
      0,
    ]);
    const output = gpu.color(width, height, (x, y) => [
      (20 + y * 60) / 255,
      (7 + x * 31) / 255,
      (240 - y * 40) / 255,
      options.opacity ?? 1,
    ]);
    const shader = cloudComposeWgsl(
      { msaaDepth: false, minMax: false, water: false, refraction },
      {} as KernelPipelineTargets,
    );
    await gpu.draw(
      shader,
      {
        0: gpu.frame(sceneWidth, sceneHeight, refraction ? 0 : 3, false, options.finiteFarMeters),
        1: depth.createView(),
        2: cloud.createView(),
        3: distances.createView(),
        4: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
        12: cloud.createView(),
        16: gpu.uniform(new Uint8Array(CLOUD_FOG_FLOATS * Float32Array.BYTES_PER_ELEMENT)),
      },
      [output],
      undefined,
      cloudSceneTarget('rgba16float', false).blendState,
    );
    return await gpu.read(output);
  } finally {
    gpu.dispose();
  }
}
