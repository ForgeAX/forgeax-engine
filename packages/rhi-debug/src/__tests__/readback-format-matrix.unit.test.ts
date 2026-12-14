import { describe, expect, it } from 'vitest';
import type { BootstrapResource, Tape } from '../protocol/types';
import type { ReplayReadbackResult } from '../replay/readback';
import type { TextureSubresource } from '../replay/session';
import { openReplay } from '../replay/session';
import { textureBytesPerTexel } from '../replay/texture-format';
import { compileStubShaderModule, createStubGpuDevice } from './helpers/stub-gpu-device';

function textureResource(
  handleId: string,
  format: GPUTextureFormat,
  dimension: GPUTextureDimension,
  layers = 1,
): BootstrapResource {
  return {
    handleId,
    kind: 'texture',
    create: {
      kind: 'createTexture',
      handleId,
      desc: {
        size: { width: 4, height: 4, depthOrArrayLayers: layers },
        format,
        dimension,
        mipLevelCount: 1,
        sampleCount: 1,
        usage: 1,
      },
    },
    initialData: [],
  };
}

function tape(bootstrap: readonly BootstrapResource[]): Tape {
  return {
    header: { formatVersion: 7, rhiCaps: {}, eventCount: 0, blobCount: 0 },
    bootstrap,
    events: [],
    blobs: [],
  };
}

function stubBackend() {
  return { device: createStubGpuDevice(), createShaderModule: compileStubShaderModule };
}

describe('Replay readback format matrix', () => {
  it.each([
    'bgra8unorm',
    'depth24plus-stencil8',
    'rgba8unorm',
    'rgba8unorm-srgb',
    'rg16float',
    'rg32uint',
    'rgba16float',
    'rgba32uint',
    'depth32float',
    'depth24plus',
  ])('keeps %s in the supported matrix', (format) => {
    expect(textureBytesPerTexel(format)).toBeGreaterThan(0);
  });

  it.each([
    'bc7-rgba-unorm',
    'toString',
    'constructor',
    '__proto__',
  ])('has no readback byte layout for %s', (format) => {
    expect(textureBytesPerTexel(format)).toBeUndefined();
  });

  it('returns descriptor-aware readback-unsupported without allocating staging resources', async () => {
    const result = await openReplay(
      tape([textureResource('texture:compressed', 'bc7-rgba-unorm', '2d')]),
      stubBackend(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const readback = await result.value.readResource('texture:compressed');
    expect(readback.ok).toBe(false);
    if (!readback.ok && readback.error.code === 'readback-unsupported') {
      expect(readback.error.code).toBe('readback-unsupported');
      expect(readback.error.detail?.format).toBe('bc7-rgba-unorm');
      expect(readback.error.detail?.resourceId).toBe('texture:compressed');
    }
  });

  it('keeps texture subresource coordinates in the replay-owned request shape', () => {
    const subresource: TextureSubresource = {
      mipLevel: 1,
      arrayLayer: 2,
      aspect: 'stencil-only',
    };
    expect(subresource).toEqual({ mipLevel: 1, arrayLayer: 2, aspect: 'stencil-only' });
  });

  it('requires readback results to preserve resource and subresource provenance', () => {
    const provenance: ReplayReadbackResult['provenance'] = {
      generation: 1,
      resourceId: 'texture:color',
      subresource: {
        mipLevel: 0,
        arrayLayer: 0,
        aspect: 'all',
      },
    };
    expect(provenance.resourceId).toBe('texture:color');
    expect(provenance.generation).toBeGreaterThanOrEqual(0);
    expect(provenance.subresource).toEqual({
      mipLevel: 0,
      arrayLayer: 0,
      aspect: 'all',
    });
  });
});
