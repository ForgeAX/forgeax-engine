import { selectTranscodeTarget, transcodeTexturePacked } from '@forgeax/engine-codec';
import {
  deriveTextureLayout,
  mipDimension,
  type TextureAsset,
  textureFormatBlock,
} from '@forgeax/engine-types';
import * as wgpu from './kernel-webgl2-rhi.fixture';
import { disposeDevice, uploadPackedKernelTexture } from './kernel-webgl2-rhi.fixture';
import { readbackTexture } from './ktx2-gpu-readback.fixture';
import type { RhiDevice, Texture } from './test-rhi-types.fixture';
import { compressedTextureSources } from './webgl-compressed-texture-data.fixture';

function skipTextureMips(texture: TextureAsset, levels: number): TextureAsset {
  if (
    levels <= 0 ||
    texture.skippableMips !== true ||
    texture.encoding !== undefined ||
    texture.mips.kind !== 'packed' ||
    texture.shape.viewDimension === '3d'
  )
    return texture;
  const { width, height } = texture.shape.extent;
  const block = textureFormatBlock(texture.format);
  let skip = Math.min(levels, texture.mips.levelCount - 1);
  while (
    skip > 0 &&
    (mipDimension(width, skip) % block.blockWidth !== 0 ||
      mipDimension(height, skip) % block.blockHeight !== 0)
  )
    skip -= 1;
  if (skip === 0) return texture;
  const layout = deriveTextureLayout(texture);
  if (!layout.ok) return texture;
  const { levels: chain, byteLength } = layout.value;
  const first = chain[skip];
  if (first === undefined || texture.data.byteLength !== byteLength) return texture;
  const extent = { width: first.width, height: first.height };
  return {
    ...texture,
    shape:
      texture.shape.viewDimension === '2d'
        ? { viewDimension: '2d', extent }
        : {
            viewDimension: '2d-array',
            extent: { ...extent, layers: texture.shape.extent.layers },
          },
    mips: { kind: 'packed', levelCount: texture.mips.levelCount - skip },
    data: texture.data.subarray(first.byteOffset, byteLength),
  };
}

const COMPRESSION_FEATURES = [
  'texture-compression-astc',
  'texture-compression-etc2',
  'texture-compression-bc',
] as const;

function uploadResidentTexture(device: RhiDevice, asset: TextureAsset): Texture {
  deriveTextureLayout(asset).unwrap();
  return uploadPackedKernelTexture(device, asset);
}

/** Actual devices grant one advertised family at a time; caps are never replaced. */
export async function verifyWebGlCompressedTextures(textureMipSkip?: number) {
  const rows: {
    feature: string;
    encoding: string;
    format: string;
    bytes: number;
    maxError: number;
    mips: number;
  }[] = [];
  const initial = document.createElement('canvas');
  const adapter = (await wgpu.requestAdapter(undefined, initial)).unwrap();
  const advertised = COMPRESSION_FEATURES.filter((feature) => adapter.features.has(feature));
  for (const feature of [...advertised, undefined]) {
    const canvas = document.createElement('canvas');
    const actual = (await wgpu.requestAdapter(undefined, canvas)).unwrap();
    const device = (
      await actual.requestDevice({ requiredFeatures: feature ? [feature] : [] })
    ).unwrap();
    const ownedTextures: Texture[] = [];
    try {
      if (device.caps.backendKind !== 'wgpu-webgl2') throw new Error('Actual WebGL2 required');
      if (feature && !device.features.has(feature))
        throw new Error('Requested feature was not granted');
      const transcodeCaps = {
        bc: device.features.has('texture-compression-bc'),
        astc: device.features.has('texture-compression-astc'),
        etc2: device.features.has('texture-compression-etc2'),
      };
      for (const source of compressedTextureSources) {
        const target = selectTranscodeTarget(
          { model: 'uastc-ldr', srgb: true, channels: 'rgba' },
          transcodeCaps,
        );
        const packed = await transcodeTexturePacked({
          encoding: source.encoding,
          data: source.data,
          target,
        });
        if (!packed.ok) throw new Error(JSON.stringify(packed.error));
        const transcoded: TextureAsset = {
          kind: 'texture',
          data: packed.value.data,
          shape: {
            viewDimension: '2d',
            extent: { width: packed.value.width, height: packed.value.height },
          },
          format: packed.value.format,
          colorSpace: 'srgb',
          mips:
            packed.value.levels.length > 1
              ? { kind: 'packed', levelCount: packed.value.levels.length }
              : { kind: 'none' },
          skippableMips: textureMipSkip !== undefined,
        };
        const derived = skipTextureMips(transcoded, textureMipSkip ?? 0);
        const expectedPrefix =
          feature === 'texture-compression-astc'
            ? 'astc'
            : feature === 'texture-compression-etc2'
              ? 'etc2'
              : feature === 'texture-compression-bc'
                ? 'bc7'
                : 'rgba8';
        if (!derived.format.startsWith(expectedPrefix))
          throw new Error(`Unexpected physical selection: ${feature}: ${derived.format}`);
        const gpu = uploadResidentTexture(device, derived);
        ownedTextures.push(gpu);
        let maxError = 0;
        const levels = derived.mips.kind === 'packed' ? derived.mips.levelCount : 1;
        for (let mip = 0; mip < levels; mip++) {
          const bytes = await readbackTexture(
            device,
            derived,
            { handle: gpu },
            wgpu.createShaderModule,
            mip,
          );
          const expected = [180, 90, 45, 173];
          for (let i = 0; i < bytes.length; i++)
            maxError = Math.max(maxError, Math.abs((bytes[i] ?? 0) - (expected[i % 4] ?? 0)));
        }
        if (maxError > 8)
          throw new Error(
            `${feature ?? 'uncompressed'} ${source.encoding}: max pixel error ${maxError} > 8`,
          );
        rows.push({
          feature: feature ?? 'uncompressed-request',
          encoding: source.encoding,
          format: derived.format,
          bytes: derived.data.byteLength,
          maxError,
          mips: levels,
        });
      }
      await device.queue.onSubmittedWorkDone();
    } finally {
      for (const tex of ownedTextures) device.destroyTexture(tex);
      disposeDevice(device);
      canvas.remove();
    }
  }
  return { backend: 'wgpu-webgl2', advertised, rows };
}
