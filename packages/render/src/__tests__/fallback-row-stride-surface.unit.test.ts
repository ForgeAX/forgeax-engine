import { readFileSync } from 'node:fs';
import type { RhiDevice, Texture, TextureView } from '@forgeax/engine-rhi';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createTexelFallback } from '../assembly/webgpu-ready-resources.js';
import {
  FALLBACK_BYTES_PER_ROW,
  texelFallbackDescriptor,
  writeTexelFallback,
} from '../ibl/skylight-bind-group';

const ownerSource = readFileSync(new URL('../ibl/skylight-bind-group.ts', import.meta.url), 'utf8');
const consumerSources = ['../assembly/webgpu-ready-resources.ts', '../ssao-buffers.ts'].map(
  (path) => readFileSync(new URL(path, import.meta.url), 'utf8'),
);
const rendererSource = readFileSync(
  new URL('../assembly/webgpu-ready.ts', import.meta.url),
  'utf8',
);

describe('fallback texture row-stride owner', () => {
  it('keeps every 1x1 fallback upload path on one owner', () => {
    expect(FALLBACK_BYTES_PER_ROW).toBe(256);
    expect(ownerSource.match(/export const FALLBACK_BYTES_PER_ROW\s*=\s*256/g)).toHaveLength(1);
    for (const source of consumerSources) {
      expect(source).toContain('writeTexelFallback(');
      expect(source).not.toMatch(/bytesPerRow:\s*(256|FALLBACK_BYTES_PER_ROW)/);
    }
  });

  it.each([
    '2d',
    '3d',
    '2d-array',
  ] as const)('publishes the white %s material fallback', (dimension) => {
    const texture = {} as Texture;
    const view = {} as TextureView;
    const createTexture = vi.fn(() => ok(texture));
    const device = {
      queue: { writeTexture: vi.fn(() => ok(undefined)) },
      createTextureView: vi.fn(() => ok(view)),
    };
    const layers = dimension === '2d-array' ? 2 : 1;
    expect(
      createTexelFallback(
        device as unknown as RhiDevice,
        createTexture,
        'white',
        'rgba8unorm',
        new Uint8Array([255, 255, 255, 255]),
        dimension,
      ),
    ).toEqual({ texture, view });
    expect(createTexture).toHaveBeenCalledWith(
      expect.objectContaining({
        dimension: dimension === '3d' ? '3d' : '2d',
        size: { width: 1, height: 1, depthOrArrayLayers: layers },
      }),
    );
    expect(device.createTextureView).toHaveBeenCalledWith(
      texture,
      expect.objectContaining({ dimension }),
    );
    const expected = new Uint8Array(layers * FALLBACK_BYTES_PER_ROW);
    for (let layer = 0; layer < layers; layer++)
      expected.fill(255, layer * FALLBACK_BYTES_PER_ROW, layer * FALLBACK_BYTES_PER_ROW + 4);
    expect(device.queue.writeTexture).toHaveBeenCalledWith(
      expect.objectContaining({ texture }),
      expected,
      { offset: 0, bytesPerRow: FALLBACK_BYTES_PER_ROW, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: layers },
    );
  });

  it('pads each layer to the shared row stride', () => {
    const calls: unknown[][] = [];
    const queue = {
      writeTexture: (...args: unknown[]) => {
        calls.push(args);
        return { ok: true as const, value: undefined };
      },
    };
    const descriptor = texelFallbackDescriptor('probe', 'rg16float', 'cube');
    writeTexelFallback(queue as never, {} as never, descriptor, new Uint16Array([0x3c00, 0]));
    expect(descriptor.textureBindingViewDimension).toBe('cube');
    const [, data, layout, size] = calls[0] as [unknown, Uint8Array, unknown, unknown];
    expect(data.byteLength).toBe(FALLBACK_BYTES_PER_ROW * 6);
    expect(new DataView(data.buffer).getUint16(5 * FALLBACK_BYTES_PER_ROW, true)).toBe(0x3c00);
    expect(layout).toEqual({ offset: 0, bytesPerRow: FALLBACK_BYTES_PER_ROW, rowsPerImage: 1 });
    expect(size).toEqual({ width: 1, height: 1, depthOrArrayLayers: 6 });
  });

  it('uploads an exactly neutral normal instead of treating 128/255 as one half', () => {
    const start = rendererSource.indexOf('const fallbackNormalTexel =');
    const viewStart = rendererSource.indexOf('const fallbackNormalTextureView =');
    const creation = rendererSource.slice(start, rendererSource.indexOf(');', viewStart));
    expect(creation).toContain("'rgba16float'");
    const end = creation.indexOf('const fallbackNormalTextureView =');
    // Execute the actual owner payload construction; do not duplicate its bytes.
    const texel = new Function(
      `${creation.slice(0, end)}; return fallbackNormalTexel;`,
    )() as Uint16Array;
    expect(Array.from(texel)).toEqual([0x3800, 0x3800, 0x3c00, 0x3c00]);
  });
});
