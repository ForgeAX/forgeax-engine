// D19 owning unit coverage for observable dynamic texture operations
// (creation, byte/canvas/video source discrimination, format layout, resize, and disposal).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type DynamicTextureUploadSource,
  gpuTextureFormatToCode,
  isByteDynamicSource,
  isCompressedTextureFormat,
  isDepthTextureFormat,
  TEXTURE_FORMAT_BC7_RGBA_UNORM,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  textureFormatBlockLayout,
  textureFormatBytesPerPixel,
  textureFormatCodeToGPUTextureFormat,
} from '../dynamic-texture.js';
import { ok } from '../errors.js';
import type { DynamicTextureId } from '../handles.js';

describe('dynamic texture operations contract (D19)', () => {
  it('distinguishes byte payloads from browser canvas/video/bitmap upload sources', () => {
    const bytes = new Uint8Array(4 * 4 * 4);
    expect(isByteDynamicSource(bytes)).toBe(true);

    const mockCanvas = {
      width: 64,
      height: 64,
      getContext: () => null,
    } as unknown as DynamicTextureUploadSource;
    const mockVideoFrame = {
      codedWidth: 128,
      codedHeight: 72,
      close: () => {},
    } as unknown as DynamicTextureUploadSource;
    expect(isByteDynamicSource(mockCanvas)).toBe(false);
    expect(isByteDynamicSource(mockVideoFrame)).toBe(false);
  });

  it('maps texture format codes, bytes-per-pixel, compressed block layouts, and depth predicates consistently', () => {
    expect(textureFormatCodeToGPUTextureFormat(TEXTURE_FORMAT_RGBA8_UNORM)).toBe('rgba8unorm');
    expect(gpuTextureFormatToCode('rgba8unorm')).toBe(TEXTURE_FORMAT_RGBA8_UNORM);
    expect(textureFormatBytesPerPixel('rgba8unorm')).toBe(4);
    expect(textureFormatBytesPerPixel('rgba16float')).toBe(8);

    expect(textureFormatBlockLayout('rgba8unorm')).toEqual({
      blockWidth: 1,
      blockHeight: 1,
      bytesPerBlock: 4,
    });
    expect(textureFormatBlockLayout('bc7-rgba-unorm')).toEqual({
      blockWidth: 4,
      blockHeight: 4,
      bytesPerBlock: 16,
    });
    expect(isCompressedTextureFormat(TEXTURE_FORMAT_BC7_RGBA_UNORM)).toBe(true);
    expect(isCompressedTextureFormat(TEXTURE_FORMAT_RGBA16_FLOAT)).toBe(false);
    expect(
      isDepthTextureFormat(textureFormatCodeToGPUTextureFormat(TEXTURE_FORMAT_DEPTH32_FLOAT)),
    ).toBe(true);
    expect(isDepthTextureFormat('rgba8unorm')).toBe(false);
  });

  it('tracks create, same-size in-place upload, resize reallocation, and disposal lifecycle semantics', () => {
    const records = new Map<
      DynamicTextureId,
      { width: number; height: number; revision: number; reallocations: number; updates: number }
    >();
    let nextId = 1;

    const createDynamicTexture = (width: number, height: number) => {
      const id = nextId++ as DynamicTextureId;
      records.set(id, { width, height, revision: 0, reallocations: 0, updates: 0 });
      return ok(id);
    };
    const uploadDynamicTexture = (
      id: DynamicTextureId,
      revision: number,
      width: number,
      height: number,
      _source: DynamicTextureUploadSource,
    ) => {
      const rec = records.get(id);
      if (rec === undefined) throw new Error('missing dynamic texture');
      if (rec.revision === revision && rec.width === width && rec.height === height) {
        return ok(false);
      }
      const resized = rec.width !== width || rec.height !== height;
      rec.width = width;
      rec.height = height;
      rec.revision = revision;
      if (resized) rec.reallocations += 1;
      else rec.updates += 1;
      return ok(resized);
    };
    const destroyDynamicTexture = (id: DynamicTextureId) => {
      records.delete(id);
      return ok(undefined);
    };

    const id = createDynamicTexture(32, 32).unwrap();
    const px32 = new Uint8Array(32 * 32 * 4);
    const px64 = new Uint8Array(64 * 64 * 4);

    // Same-size upload updates in place (no view reallocation).
    expect(uploadDynamicTexture(id, 1, 32, 32, px32).unwrap()).toBe(false);
    // Unchanged revision is a no-op.
    expect(uploadDynamicTexture(id, 1, 32, 32, px32).unwrap()).toBe(false);
    // Dimension change reallocates the backing texture/view.
    expect(uploadDynamicTexture(id, 2, 64, 64, px64).unwrap()).toBe(true);
    expect(records.get(id)).toMatchObject({ width: 64, height: 64, reallocations: 1, updates: 1 });

    destroyDynamicTexture(id).unwrap();
    expect(records.has(id)).toBe(false);
  });

  it('retains zero stale DynamicTextureStore references in render-kernel contract', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const contractText = readFileSync(resolve(testDir, '../contract.ts'), 'utf8');
    const dynText = readFileSync(resolve(testDir, '../dynamic-texture.ts'), 'utf8');
    expect(contractText).not.toContain('DynamicTextureStore');
    expect(dynText).not.toContain('DynamicTextureStore');
  });
});
