import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TEXTURE_VIEW_STATE,
  decodeVelocityR32Uint,
  projectTexturePreview,
  summarizeImageStats,
  type TextureViewState,
} from '../texture-view-state';

function f32Bytes(values: readonly number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  for (let index = 0; index < values.length; index++) {
    view.setFloat32(index * 4, values[index] as number, true);
  }
  return new Uint8Array(buffer);
}

function u32Bytes(values: readonly number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  for (let index = 0; index < values.length; index++) {
    view.setUint32(index * 4, (values[index] as number) >>> 0, true);
  }
  return new Uint8Array(buffer);
}

function viewWith(overrides: Partial<TextureViewState>): TextureViewState {
  return { ...DEFAULT_TEXTURE_VIEW_STATE, ...overrides };
}

describe('texture display projection (HDR, channels, velocity, NaN, atlas tiles)', () => {
  it('supports clamp, auto-range, reinhard tonemapping and EV exposure on HDR float textures', () => {
    const readback = {
      format: 'rgba32float',
      width: 2,
      height: 1,
      bytes: f32Bytes([0.5, 0.25, 0, 1, 4.0, 2.0, 1.0, 1]),
      aspect: 'all' as const,
    };

    const clamped = projectTexturePreview(readback, viewWith({ tonemap: 'clamp', exposureEv: 0 }));
    expect(clamped?.rgba.slice(0, 8)).toEqual(
      new Uint8ClampedArray([128, 64, 0, 255, 255, 255, 255, 255]),
    );

    const exposed = projectTexturePreview(readback, viewWith({ tonemap: 'clamp', exposureEv: -2 }));
    expect(exposed?.rgba.slice(4, 8)).toEqual(new Uint8ClampedArray([255, 128, 64, 255]));

    const reinhard = projectTexturePreview(
      readback,
      viewWith({ tonemap: 'reinhard', exposureEv: 0 }),
    );
    // 4 / (1 + 4) = 0.8 -> 204; 2 / (1 + 2) = 0.667 -> 170; 1 / (1 + 1) = 0.5 -> 128.
    expect(reinhard?.rgba.slice(4, 8)).toEqual(new Uint8ClampedArray([204, 170, 128, 255]));

    const auto = projectTexturePreview(readback, viewWith({ tonemap: 'auto', exposureEv: 0 }));
    // Auto spans [0, 4]: 0.5 / 4 = 0.125 -> 32; 4 / 4 = 1 -> 255.
    expect(auto?.rgba.slice(0, 8)).toEqual(
      new Uint8ClampedArray([32, 16, 0, 255, 255, 128, 64, 255]),
    );

    expect(clamped?.stats).not.toBeNull();
    if (clamped?.stats) {
      expect(summarizeImageStats(clamped.stats)).toEqual({
        min: '0',
        mean: '1.292',
        max: '4.000',
        nonFinite: 0,
      });
    }
  });

  it('isolates R, G, B, A, and luma channels', () => {
    const readback = {
      format: 'rgba32float',
      width: 1,
      height: 1,
      bytes: f32Bytes([1, 0.5, 0.25, 0.125]),
      aspect: 'all' as const,
    };

    expect(projectTexturePreview(readback, viewWith({ channel: 'r' }))?.rgba).toEqual(
      new Uint8ClampedArray([255, 255, 255, 255]),
    );
    expect(projectTexturePreview(readback, viewWith({ channel: 'g' }))?.rgba).toEqual(
      new Uint8ClampedArray([128, 128, 128, 255]),
    );
    expect(projectTexturePreview(readback, viewWith({ channel: 'b' }))?.rgba).toEqual(
      new Uint8ClampedArray([64, 64, 64, 255]),
    );
    expect(projectTexturePreview(readback, viewWith({ channel: 'a' }))?.rgba).toEqual(
      new Uint8ClampedArray([32, 32, 32, 255]),
    );
    const luma = projectTexturePreview(readback, viewWith({ channel: 'luma' }))?.rgba;
    // 0.2126 * 1 + 0.7152 * 0.5 + 0.0722 * 0.25 = 0.58825 -> 150
    expect(luma).toEqual(new Uint8ClampedArray([150, 150, 150, 255]));
  });

  it('decodes ForgeaX r32uint sceneVelocity vectors, zero static words, and 0xffffffff invalid motion', () => {
    const encodeSceneVelocity = (vx: number, vy: number): number => {
      const bias = 32767 / 65535;
      const scale = 0.2495;
      const sx = vx / 0.25;
      const sy = vy / -0.25;
      const cx = Math.sign(sx) * Math.sqrt(Math.abs(sx));
      const cy = Math.sign(sy) * Math.sqrt(Math.abs(sy));
      const ux = Math.round(Math.min(1, Math.max(0, cx * scale + bias)) * 65535);
      const uy = Math.round(Math.min(1, Math.max(0, cy * scale + bias)) * 65535);
      return ((uy << 16) | ux) >>> 0;
    };

    const packedWord = encodeSceneVelocity(0.5, -0.25);
    const raw = decodeVelocityR32Uint(u32Bytes([0, packedWord, 0xffffffff]), 3, 1);
    expect(raw?.data[0]).toBe(0);
    expect(raw?.data[1]).toBe(0);
    expect(raw?.data[4]).toBeCloseTo(0.5, 3);
    expect(raw?.data[5]).toBeCloseTo(-0.25, 3);
    expect(raw?.data[6]).toBeCloseTo(Math.hypot(0.5, -0.25), 3);
    expect(Number.isNaN(raw?.data[8])).toBe(true);

    const preview = projectTexturePreview(
      {
        format: 'r32uint',
        width: 3,
        height: 1,
        bytes: u32Bytes([0, packedWord, 0xffffffff]),
        aspect: 'all',
      },
      viewWith({ channel: 'velocity-r32u', exposureEv: 1, highlightNonFinite: true }),
    );
    // Pixel 0: static zero -> [0, 0, 0, 255]
    expect(preview?.rgba.slice(0, 4)).toEqual(new Uint8ClampedArray([0, 0, 0, 255]));
    // Pixel 1: exposure 2x -> |0.5|*2 = 1.0 (255), |-0.25|*2 = 0.5 (128), hypot*2 > 1 (255)
    expect(preview?.rgba.slice(4, 8)).toEqual(new Uint8ClampedArray([255, 128, 255, 255]));
    // Pixel 2: invalid motion sentinel -> highlighted bright magenta
    expect(preview?.rgba.slice(8, 12)).toEqual(new Uint8ClampedArray([255, 0, 255, 255]));
    expect(preview?.stats?.nonFinite).toBe(1);
  });

  it('highlights NaN and Infinity texels in bright magenta when enabled', () => {
    const readback = {
      format: 'rgba32float',
      width: 3,
      height: 1,
      bytes: f32Bytes([
        0.5,
        0.5,
        0.5,
        1,
        Number.NaN,
        0.2,
        0.2,
        1,
        0.1,
        Number.POSITIVE_INFINITY,
        0.1,
        1,
      ]),
      aspect: 'all' as const,
    };

    const highlighted = projectTexturePreview(readback, viewWith({ highlightNonFinite: true }));
    expect(highlighted?.stats?.nonFinite).toBe(2);
    expect(highlighted?.rgba.slice(0, 4)).toEqual(new Uint8ClampedArray([128, 128, 128, 255]));
    expect(highlighted?.rgba.slice(4, 8)).toEqual(new Uint8ClampedArray([255, 0, 255, 255]));
    expect(highlighted?.rgba.slice(8, 12)).toEqual(new Uint8ClampedArray([255, 0, 255, 255]));

    const unhighlighted = projectTexturePreview(readback, viewWith({ highlightNonFinite: false }));
    expect(unhighlighted?.rgba.slice(4, 8)).toEqual(new Uint8ClampedArray([0, 51, 51, 255]));
    expect(unhighlighted?.rgba.slice(8, 12)).toEqual(new Uint8ClampedArray([26, 255, 26, 255]));
  });

  it('extracts 8x8 atlas tiles and degrades gracefully when tile index is out of bounds', () => {
    const width = 16;
    const height = 8;
    const bytes = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const isSecondTile = x >= 8;
        bytes[i] = isSecondTile ? 200 : 40;
        bytes[i + 1] = isSecondTile ? 100 : 80;
        bytes[i + 2] = isSecondTile ? 50 : 120;
        bytes[i + 3] = 255;
      }
    }
    const readback = { format: 'rgba8unorm', width, height, bytes, aspect: 'all' as const };

    const tile1 = projectTexturePreview(
      readback,
      viewWith({ tileEnabled: true, tileWidth: 8, tileHeight: 8, tileIndex: 1 }),
    );
    expect(tile1?.width).toBe(8);
    expect(tile1?.height).toBe(8);
    expect(tile1?.tileError).toBeNull();
    expect(tile1?.rgba.slice(0, 4)).toEqual(new Uint8ClampedArray([200, 100, 50, 255]));

    const outOfRange = projectTexturePreview(
      readback,
      viewWith({ tileEnabled: true, tileWidth: 8, tileHeight: 8, tileIndex: 9 }),
    );
    expect(outOfRange?.width).toBe(16);
    expect(outOfRange?.height).toBe(8);
    expect(outOfRange?.tileError).toContain('tile 9');
  });
});
