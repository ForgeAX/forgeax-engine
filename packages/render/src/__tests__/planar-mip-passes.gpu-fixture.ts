import { halfFloat } from '@forgeax/engine-math';
import {
  gpuTextureFormatToCode,
  KernelRenderGraphBuilder,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import type { RhiDevice, RhiError, ShaderModule, Texture } from '@forgeax/engine-rhi';
import { mipDimension, numMipLevels, type Result } from '@forgeax/engine-types';
import { ensureReady } from '@forgeax/engine-wgpu-wasm';
import { assert, expect, vi } from 'vitest';
import {
  encodeMipmapLevel,
  getOrCreateMipmapPipeline,
  type MipmapShaderModuleFactory,
} from '../device/mipmap-generator';

function checkerboardMipInput(
  width: number,
  height: number,
  format: string,
  bytesPerPixel: number,
  update: number,
): Uint8Array {
  const data = new Uint8Array(width * height * bytesPerPixel);
  const words = new DataView(data.buffer);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const high = (x + y + update) % 2;
      const rgba =
        format === 'rgba16float'
          ? [high ? 12 : 4, 2 + update, -1, 1]
          : [high ? 255 : 0, 64 + update * 64, 128, 255];
      for (let channel = 0; channel < 4; channel++) {
        const value = rgba[channel];
        assert(value !== undefined);
        const index = (y * width + x) * bytesPerPixel;
        if (format === 'rgba16float')
          words.setUint16(index + channel * 2, halfFloat.f32ToF16(value), true);
        else data[index + channel] = value;
      }
    }
  return data;
}

type ImmediateShaderFactory = (
  device: RhiDevice,
  descriptor: { readonly label?: string; readonly code: string },
) => Result<ShaderModule, RhiError>;

/** Reference scratch/copy mip chain using `device/mipmap-generator`'s `encodeMipmapLevel`. */
function encodeScratchBaselineMips(
  device: RhiDevice,
  texture: Texture,
  width: number,
  height: number,
  format: 'rgba8unorm' | 'rgba8unorm-srgb' | 'rgba16float',
  levels: number,
): void {
  const scratchW = Math.max(1, width >>> 1);
  const scratchH = Math.max(1, height >>> 1);
  const scratch = device
    .createTexture({
      label: 'planar-mip-baseline-scratch',
      size: { width: scratchW, height: scratchH, depthOrArrayLayers: 1 },
      mipLevelCount: levels - 1,
      format,
      usage: 0x11 /* COPY_SRC | RENDER_ATTACHMENT */,
    })
    .unwrap();
  try {
    const encoder = device.createCommandEncoder({ label: 'planar-mip-baseline' }).unwrap();
    const copySpy = vi.spyOn(encoder, 'copyTextureToTexture');
    for (let level = 1; level < levels; level++) {
      const srcView = device
        .createTextureView(texture, {
          dimension: '2d',
          baseMipLevel: level - 1,
          mipLevelCount: 1,
          baseArrayLayer: 0,
          arrayLayerCount: 1,
        })
        .unwrap();
      const dstView = device
        .createTextureView(scratch, {
          dimension: '2d',
          baseMipLevel: level - 1,
          mipLevelCount: 1,
          baseArrayLayer: 0,
          arrayLayerCount: 1,
        })
        .unwrap();
      const pass = encoder.beginRenderPass({
        label: `baseline-mip-${level}`,
        colorAttachments: [
          {
            view: dstView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      encodeMipmapLevel(device, pass, srcView, format).unwrap();
      pass.end();
      encoder.copyTextureToTexture(
        { texture: scratch, mipLevel: level - 1, origin: { x: 0, y: 0, z: 0 } },
        { texture, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
        {
          width: mipDimension(width, level),
          height: mipDimension(height, level),
          depthOrArrayLayers: 1,
        },
      );
    }
    expect(copySpy).toHaveBeenCalledTimes(levels - 1);
    device.queue.submit([encoder.finish().unwrap()]).unwrap();
  } finally {
    device.destroyTexture(scratch).unwrap();
  }
}

/** Execute the production `KernelRenderGraph` mipgen pass against its former scratch/copy path. */
export async function verifyPlanarMipChain(
  device: RhiDevice,
  shaderFactory: MipmapShaderModuleFactory | undefined,
  _immediateShaderFactory: ImmediateShaderFactory,
  format: 'rgba8unorm' | 'rgba8unorm-srgb' | 'rgba16float',
  width: number,
  height: number,
): Promise<void> {
  const levels = numMipLevels({ width, height });
  const bytesPerPixel = format === 'rgba16float' ? 8 : 4;
  if (shaderFactory !== undefined) {
    (await getOrCreateMipmapPipeline(device, format, shaderFactory)).unwrap();
  }

  const layout = Array.from({ length: levels }, (_, level) => {
    const w = mipDimension(width, level);
    const h = mipDimension(height, level);
    return { width: w, height: h, stride: Math.ceil((w * bytesPerPixel) / 256) * 256 };
  });
  const blockSize = layout.reduce((total, row) => total + row.stride * row.height, 0);

  const baselineTexture = device
    .createTexture({
      label: 'planar-mip-baseline',
      size: { width, height, depthOrArrayLayers: 1 },
      mipLevelCount: levels,
      format,
      usage: 23,
    })
    .unwrap();

  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const isWebGl2 = device.caps.backendKind === 'wgpu-webgl2';
  let kernelNativeDevice: GPUDevice | undefined;
  let capturedKernelTex: GPUTexture | undefined;
  let kernelCopyCount = 0;
  let countingCopies = false;
  const kernelCanvas = isWebGl2 ? document.createElement('canvas') : null;
  if (kernelCanvas !== null) {
    kernelCanvas.width = 32;
    kernelCanvas.height = 32;
    document.body.append(kernelCanvas);
  }
  const kernel = await WasmWgpuRenderKernel.createForCanvas(
    module,
    kernelCanvas,
    isWebGl2 ? 'webgl2' : 'webgpu',
    isWebGl2
      ? undefined
      : {
          gpuDeviceObserver: {
            deviceCreated(nativeDevice) {
              kernelNativeDevice = nativeDevice;
              const origCreateTexture = nativeDevice.createTexture.bind(nativeDevice);
              nativeDevice.createTexture = ((desc: GPUTextureDescriptor) => {
                const tex = origCreateTexture(desc);
                if (desc.label === 'planar-mip-kernel-target') {
                  capturedKernelTex = tex;
                }
                return tex;
              }) as typeof nativeDevice.createTexture;
              const origCreateEncoder = nativeDevice.createCommandEncoder.bind(nativeDevice);
              nativeDevice.createCommandEncoder = ((desc?: GPUCommandEncoderDescriptor) => {
                const enc = origCreateEncoder(desc);
                const origCopy = enc.copyTextureToTexture.bind(enc);
                enc.copyTextureToTexture = ((...args: Parameters<typeof origCopy>) => {
                  if (countingCopies) kernelCopyCount += 1;
                  return origCopy(...args);
                }) as typeof enc.copyTextureToTexture;
                return enc;
              }) as typeof nativeDevice.createCommandEncoder;
            },
          },
        },
  );
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  const baselineReadback = device.createBuffer({ size: blockSize, usage: 0x09 }).unwrap();
  const kernelReadback = kernelNativeDevice?.createBuffer({
    size: blockSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  try {
    const kernelTexId = assets
      .createTexture({
        label: 'planar-mip-kernel-target',
        width,
        height,
        format: gpuTextureFormatToCode(format),
        mipLevelCount: levels,
        usage: 23,
      })
      .unwrap();
    if (!isWebGl2 && (kernelNativeDevice === undefined || capturedKernelTex === undefined)) {
      throw new Error('failed to observe kernel planar mip texture allocation');
    }

    const builder = new KernelRenderGraphBuilder<undefined>();
    const imported = builder
      .importTexture('mirror', { format, width, height, mipLevelCount: levels }, () => kernelTexId)
      .unwrap();
    builder.addMipGenPass('planar-mipgen', imported).unwrap();
    const compiled = builder.compile({ surfaceSize: { width, height } }).unwrap();

    for (let update = 0; update < 2; update++) {
      const data = checkerboardMipInput(width, height, format, bytesPerPixel, update);
      device.queue
        .writeTexture(
          { texture: baselineTexture },
          data,
          { bytesPerRow: width * bytesPerPixel, rowsPerImage: height },
          [width, height, 1],
        )
        .unwrap();
      if (kernelNativeDevice !== undefined && capturedKernelTex !== undefined) {
        kernelNativeDevice.queue.writeTexture(
          { texture: capturedKernelTex },
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
          { bytesPerRow: width * bytesPerPixel, rowsPerImage: height },
          [width, height, 1],
        );
      } else {
        assets
          .updateTexture(kernelTexId, data, {
            width,
            height,
            mipLevel: 0,
            bytesPerRow: width * bytesPerPixel,
          })
          .unwrap();
      }

      // Lane 0: reference scratch/copy mip chain.
      encodeScratchBaselineMips(device, baselineTexture, width, height, format, levels);

      // Lane 1: production KernelRenderGraph mipgen pass.
      kernelCopyCount = 0;
      countingCopies = true;
      try {
        compiled.execute(kernel, undefined).unwrap();
      } finally {
        countingCopies = false;
      }
      if (!isWebGl2) {
        expect(kernelCopyCount).toBe(0);
      }

      const encoder = device.createCommandEncoder().unwrap();
      let baseOffset = 0;
      for (const [mipLevel, row] of layout.entries()) {
        encoder.copyTextureToBuffer(
          { texture: baselineTexture, mipLevel },
          {
            buffer: baselineReadback,
            offset: baseOffset,
            bytesPerRow: row.stride,
            rowsPerImage: row.height,
          },
          { width: row.width, height: row.height, depthOrArrayLayers: 1 },
        );
        baseOffset += row.stride * row.height;
      }
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      const mapped = (await baselineReadback.mapAsync(1)).unwrap();
      const baselineBytes = new Uint8Array(mapped.getMappedRange().unwrap().slice(0));
      mapped.unmap();

      if (
        kernelNativeDevice !== undefined &&
        capturedKernelTex !== undefined &&
        kernelReadback !== undefined
      ) {
        const kEnc = kernelNativeDevice.createCommandEncoder();
        let kOffset = 0;
        for (const [mipLevel, row] of layout.entries()) {
          kEnc.copyTextureToBuffer(
            { texture: capturedKernelTex, mipLevel },
            {
              buffer: kernelReadback,
              offset: kOffset,
              bytesPerRow: row.stride,
              rowsPerImage: row.height,
            },
            { width: row.width, height: row.height, depthOrArrayLayers: 1 },
          );
          kOffset += row.stride * row.height;
        }
        kernelNativeDevice.queue.submit([kEnc.finish()]);
        await kernelReadback.mapAsync(GPUMapMode.READ);
        const kernelBytes = new Uint8Array(kernelReadback.getMappedRange().slice(0));
        kernelReadback.unmap();

        let offset = 0;
        for (const row of layout) {
          for (let y = 0; y < row.height; y++) {
            const start = offset + y * row.stride;
            const expected = baselineBytes.slice(start, start + row.width * bytesPerPixel);
            const actual = kernelBytes.slice(start, start + row.width * bytesPerPixel);
            expect(actual).toEqual(expected);
          }
          offset += row.stride * row.height;
        }
      }

      // Independent known average on an even checkerboard, including linear HDR and sRGB decode/encode.
      if (width === 8 && height === 8) {
        const final = blockSize - 256;
        if (format === 'rgba16float') {
          const view = new DataView(baselineBytes.buffer, baselineBytes.byteOffset);
          expect(view.getUint16(final, true)).toBe(halfFloat.f32ToF16(8));
          expect(view.getUint16(final + 2, true)).toBe(halfFloat.f32ToF16(2 + update));
        } else {
          expect(
            Math.abs((baselineBytes[final] ?? 0) - (format.endsWith('srgb') ? 188 : 128)),
          ).toBeLessThanOrEqual(1);
        }
      }
    }
  } finally {
    kernelReadback?.destroy();
    kernel.dispose();
    kernelNativeDevice?.destroy();
    kernelCanvas?.remove();
    device.destroyTexture(baselineTexture).unwrap();
    device.destroyBuffer(baselineReadback).unwrap();
  }
}
