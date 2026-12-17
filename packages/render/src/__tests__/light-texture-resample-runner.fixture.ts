import {
  type ManifestEntry,
  mipDimension,
  ok,
  type Result,
  type TextureAsset,
  textureFormatBlock,
} from '@forgeax/engine-types';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import {
  COOKIE_MIP_LEVEL_COUNT,
  COOKIE_SLICE_MIP_CHAIN_BYTES,
  COOKIE_SLICE_SIZE,
} from '../prepare/extended-lighting/resources';
import type {
  Buffer,
  RhiCommandEncoder,
  RhiDevice,
  ShaderModule,
  Texture,
  TextureView,
} from './test-rhi-types.fixture';

export interface LightTextureResampleShaderFactory {
  createShaderModule(descriptor: {
    readonly code: string;
    readonly label?: string;
  }): Result<ShaderModule, RhiError>;
}

export interface PrepareLightTextureSliceResampleOptions {
  readonly device: RhiDevice;
  readonly factory: LightTextureResampleShaderFactory;
  readonly programs: {
    readonly compute: ManifestEntry;
    readonly fragment: ManifestEntry;
  };
  readonly target: Texture;
  readonly slice: number;
  readonly asset: TextureAsset;
  readonly execution?: 'compute' | 'fragment';
  readonly intermediateReadback?: Buffer;
}

export interface PreparedLightTextureSliceResample {
  execute(encoder: RhiCommandEncoder): Result<void, RhiError>;
  submitted(completion: Promise<unknown>): void;
  discard(): void;
}

const WORKGROUP_SIZE = 8;
const ROW_ALIGNMENT = 256;
const ROW_ALIGN_WORDS = ROW_ALIGNMENT / Uint32Array.BYTES_PER_ELEMENT;
const FLOAT_CHAIN_BYTES = COOKIE_SLICE_MIP_CHAIN_BYTES * Float32Array.BYTES_PER_ELEMENT;

function packedChainBytes(): number {
  let bytes = 0;
  for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
    const size = COOKIE_SLICE_SIZE >> level;
    bytes += Math.max(ROW_ALIGNMENT, size * 4) * size;
  }
  return bytes;
}

function uploadSourceLevel0(device: RhiDevice, asset: TextureAsset): Texture {
  const { width, height } = asset.shape.extent;
  const block = textureFormatBlock(asset.format);
  const blocksX = Math.max(1, Math.ceil(width / block.blockWidth));
  const blocksY = Math.max(1, Math.ceil(height / block.blockHeight));
  const bytesPerRow = blocksX * block.bytesPerBlock;
  const level0Bytes = bytesPerRow * blocksY;
  const copyWidth = blocksX * block.blockWidth;
  const copyHeight = blocksY * block.blockHeight;
  const texture = device
    .createTexture({
      label: `light-texture-resample-source-${asset.format}`,
      size: { width: copyWidth, height: copyHeight, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      format: asset.format,
      usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    })
    .unwrap();
  const data = asset.data as Uint8Array;
  device.queue
    .writeTexture(
      { texture, mipLevel: 0 },
      data.subarray(0, level0Bytes),
      { bytesPerRow, rowsPerImage: blocksY },
      { width: copyWidth, height: copyHeight, depthOrArrayLayers: 1 },
    )
    .unwrap();
  return texture;
}

function writeLevelParams(
  device: RhiDevice,
  asset: TextureAsset,
  uniforms: Buffer,
  stride: number,
): void {
  const words = new Uint32Array((stride / 4) * COOKIE_MIP_LEVEL_COUNT);
  const grayscale =
    asset.format.startsWith('bc4-') ||
    asset.format.startsWith('eac-r11') ||
    asset.format.startsWith('r8')
      ? 1
      : 0;
  for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
    const base = (level * stride) / 4;
    words[base] = asset.shape.extent.width;
    words[base + 1] = asset.shape.extent.height;
    words[base + 2] = grayscale;
    words[base + 3] = level;
    words[base + 4] = 0;
    words[base + 5] = 0;
    words[base + 6] = COOKIE_SLICE_SIZE;
    words[base + 7] = ROW_ALIGN_WORDS;
  }
  device.queue.writeBuffer(uniforms, 0, words).unwrap();
}

export function prepareLightTextureSliceResample(
  options: PrepareLightTextureSliceResampleOptions,
): Result<PreparedLightTextureSliceResample, RhiError> {
  const { device, factory, programs, target, slice, asset, intermediateReadback } = options;
  const execution = options.execution ?? (device.caps.compute ? 'compute' : 'fragment');
  const stride = Math.max(32, device.limits.minUniformBufferOffsetAlignment ?? 256);

  const sourceTex = uploadSourceLevel0(device, asset);
  const sourceView = device
    .createTextureView(sourceTex, {
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    })
    .unwrap();
  const uniforms = device
    .createBuffer({
      label: 'light-texture-resample-params',
      size: stride * COOKIE_MIP_LEVEL_COUNT,
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_UNIFORM,
    })
    .unwrap();
  writeLevelParams(device, asset, uniforms, stride);

  const transientBuffers: Buffer[] = [uniforms];
  const transientTextures: Texture[] = [sourceTex];
  const cleanup = () => {
    for (const buf of transientBuffers) device.destroyBuffer(buf);
    for (const tex of transientTextures) device.destroyTexture(tex);
    transientBuffers.length = 0;
    transientTextures.length = 0;
  };

  if (execution === 'compute') {
    const mod = factory
      .createShaderModule({
        label: 'light-texture-resample-compute',
        code: programs.compute.wgsl,
      })
      .unwrap();
    const layout = device
      .createBindGroupLayout({
        label: 'light-texture-resample-compute-bgl',
        entries: [
          { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
          {
            binding: 1,
            visibility: 4,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          { binding: 2, visibility: 4, buffer: { type: 'storage' } },
          { binding: 3, visibility: 4, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
    const resamplePipe = device
      .createComputePipeline({
        label: 'light-texture-resample',
        layout: pipelineLayout,
        compute: { module: mod, entryPoint: 'light_texture_resample' },
      })
      .unwrap();
    const reducePipe = device
      .createComputePipeline({
        label: 'light-texture-reduce',
        layout: pipelineLayout,
        compute: { module: mod, entryPoint: 'light_texture_reduce' },
      })
      .unwrap();
    const levelsBuf = device
      .createBuffer({
        label: 'light-texture-resample-levels',
        size: FLOAT_CHAIN_BYTES,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC,
      })
      .unwrap();
    const packedBuf = device
      .createBuffer({
        label: 'light-texture-resample-packed',
        size: packedChainBytes(),
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC,
      })
      .unwrap();
    transientBuffers.push(levelsBuf, packedBuf);

    return ok({
      execute(encoder) {
        for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
          const size = mipDimension(COOKIE_SLICE_SIZE, level);
          const bg = device
            .createBindGroup({
              layout,
              entries: [
                {
                  binding: 0,
                  resource: {
                    kind: 'buffer',
                    value: { buffer: uniforms, offset: level * stride, size: 32 },
                  },
                },
                { binding: 1, resource: { kind: 'textureView', value: sourceView } },
                { binding: 2, resource: { kind: 'buffer', value: { buffer: levelsBuf } } },
                { binding: 3, resource: { kind: 'buffer', value: { buffer: packedBuf } } },
              ],
            })
            .unwrap();
          const pass = encoder.beginComputePass({
            label: `light-texture-resample-compute-mip-${level}`,
          });
          pass.setPipeline(level === 0 ? resamplePipe : reducePipe);
          pass.setBindGroup(0, bg);
          const groups = Math.ceil(size / WORKGROUP_SIZE);
          pass.dispatchWorkgroups(groups, groups, 1);
          pass.end();
        }
        let offset = 0;
        for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
          const size = mipDimension(COOKIE_SLICE_SIZE, level);
          const bytesPerRow = Math.max(ROW_ALIGNMENT, size * 4);
          encoder.copyBufferToTexture(
            { buffer: packedBuf, offset, bytesPerRow, rowsPerImage: size },
            { texture: target, mipLevel: level, origin: { x: 0, y: 0, z: slice } },
            { width: size, height: size, depthOrArrayLayers: 1 },
          );
          offset += bytesPerRow * size;
        }
        if (intermediateReadback !== undefined) {
          encoder.copyBufferToBuffer(levelsBuf, 0, intermediateReadback, 0, FLOAT_CHAIN_BYTES);
        }
        return ok(undefined);
      },
      submitted(completion) {
        void completion.finally(cleanup);
      },
      discard: cleanup,
    });
  }

  // Fragment execution lane (portable across WebGPU + WebGL2 without feedback loops).
  const mod = factory
    .createShaderModule({
      label: 'light-texture-resample-fragment',
      code: programs.fragment.wgsl,
    })
    .unwrap();
  const layout = device
    .createBindGroupLayout({
      label: 'light-texture-resample-fragment-bgl',
      entries: [
        { binding: 0, visibility: 2, buffer: { type: 'uniform' } },
        {
          binding: 1,
          visibility: 2,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: 2,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    })
    .unwrap();
  const pipeline = device
    .createRenderPipeline({
      label: 'light-texture-resample-fragment',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
      vertex: { module: mod, entryPoint: 'light_texture_fullscreen', buffers: [] },
      fragment: {
        module: mod,
        entryPoint: 'light_texture_resample_fragment',
        targets: [{ format: 'rgba32float' }, { format: 'rgba8unorm' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    })
    .unwrap();

  const floatTextures: Texture[] = [];
  const floatViews: TextureView[] = [];
  for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
    const size = mipDimension(COOKIE_SLICE_SIZE, level);
    const tex = device
      .createTexture({
        label: `light-texture-resample-float-mip-${level}`,
        size: { width: size, height: size, depthOrArrayLayers: 1 },
        mipLevelCount: 1,
        format: 'rgba32float',
        usage:
          GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
          GPU_TEXTURE_USAGE_TEXTURE_BINDING |
          GPU_TEXTURE_USAGE_COPY_SRC,
      })
      .unwrap();
    floatTextures.push(tex);
    floatViews.push(device.createTextureView(tex, {}).unwrap());
    transientTextures.push(tex);
  }

  return ok({
    execute(encoder) {
      let previous: TextureView = sourceView;
      for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
        const floatView = floatViews[level] as TextureView;
        const normalizedView = device
          .createTextureView(target, {
            dimension: '2d',
            baseMipLevel: level,
            mipLevelCount: 1,
            baseArrayLayer: slice,
            arrayLayerCount: 1,
          })
          .unwrap();
        const bg = device
          .createBindGroup({
            layout,
            entries: [
              {
                binding: 0,
                resource: {
                  kind: 'buffer',
                  value: { buffer: uniforms, offset: level * stride, size: 32 },
                },
              },
              { binding: 1, resource: { kind: 'textureView', value: sourceView } },
              { binding: 2, resource: { kind: 'textureView', value: previous } },
            ],
          })
          .unwrap();
        const pass = encoder.beginRenderPass({
          label: `light-texture-resample-fragment-mip-${level}`,
          colorAttachments: [floatView, normalizedView].map((view) => ({
            view,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          })),
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
        previous = floatView;
      }
      if (intermediateReadback !== undefined) {
        let offset = 0;
        for (let level = 0; level < COOKIE_MIP_LEVEL_COUNT; level += 1) {
          const size = mipDimension(COOKIE_SLICE_SIZE, level);
          const bytesPerRow = Math.ceil((size * 16) / ROW_ALIGNMENT) * ROW_ALIGNMENT;
          encoder.copyTextureToBuffer(
            { texture: floatTextures[level] as Texture, mipLevel: 0 },
            { buffer: intermediateReadback, offset, bytesPerRow, rowsPerImage: size },
            { width: size, height: size, depthOrArrayLayers: 1 },
          );
          offset += bytesPerRow * size;
        }
      }
      return ok(undefined);
    },
    submitted(completion) {
      void completion.finally(cleanup);
    },
    discard: cleanup,
  });
}
