import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import { describe, expect, it } from 'vitest';
import { BufferRangePool, rangeAlignment } from '../buffer-range-pool.js';

interface FakeBuffer {
  readonly size: number;
  destroyed: boolean;
}

function fakeDevice(): { readonly device: RhiDevice; readonly buffers: FakeBuffer[] } {
  const buffers: FakeBuffer[] = [];
  const device = {
    createBuffer(desc: { readonly size: number }) {
      const buffer: FakeBuffer = { size: desc.size, destroyed: false };
      buffers.push(buffer);
      return { ok: true, value: buffer as unknown as Buffer };
    },
    destroyBuffer(buffer: Buffer) {
      (buffer as unknown as FakeBuffer).destroyed = true;
    },
  } as unknown as RhiDevice;
  return { device, buffers };
}

describe('BufferRangePool', () => {
  it('aligns ranges to whole vertices and to 4-byte queue writes', () => {
    expect(rangeAlignment(32)).toBe(32);
    expect(rangeAlignment(12)).toBe(12);
    expect(rangeAlignment(6)).toBe(12);
    expect(rangeAlignment(2)).toBe(4);

    const { device, buffers } = fakeDevice();
    const pool = new BufferRangePool(device, 0, 'test', 1024);
    const a = pool.allocate(20, rangeAlignment(20), 'a');
    const b = pool.allocate(36, rangeAlignment(12), 'b');
    const c = pool.allocate(64, rangeAlignment(32), 'c');
    expect(a?.offsetBytes).toBe(0);
    expect(b?.offsetBytes).toBe(24);
    expect(c?.offsetBytes).toBe(64);
    expect(new Set([a?.buffer, b?.buffer, c?.buffer]).size).toBe(1);
    expect(buffers).toHaveLength(1);
    expect(pool.stats()).toEqual({ pageCount: 1, reservedBytes: 1024, usedBytes: 20 + 36 + 64 });
  });

  it('reuses released ranges, merges neighbours and retires an empty page', () => {
    const { device, buffers } = fakeDevice();
    const pool = new BufferRangePool(device, 0, 'test', 256);
    const ranges = [0, 1, 2, 3].map((i) => pool.allocate(64, 4, `r${i}`));
    expect(ranges.map((range) => range?.offsetBytes)).toEqual([0, 64, 128, 192]);
    const [first, second, third, fourth] = ranges;
    if (!first || !second || !third || !fourth) throw new Error('expected four ranges');

    // Releasing two neighbours in either order yields one range large enough for both.
    pool.release(third);
    pool.release(second);
    const merged = pool.allocate(128, 4, 'merged');
    expect(merged?.offsetBytes).toBe(64);
    expect(merged?.buffer).toBe(first.buffer);
    expect(buffers).toHaveLength(1);

    expect(pool.release(first)).toBeUndefined();
    pool.release(fourth);
    if (!merged) throw new Error('expected merged range');
    expect(buffers[0]?.destroyed).toBe(false);
    // The retired page is reported so callers can drop bind groups that reference it.
    expect(pool.release(merged)).toBe(merged.page);
    expect(buffers[0]?.destroyed).toBe(true);
    expect(pool.stats()).toEqual({ pageCount: 0, reservedBytes: 0, usedBytes: 0 });
  });

  it('opens a second page when the first is full', () => {
    const { device, buffers } = fakeDevice();
    const pool = new BufferRangePool(device, 0, 'test', 256);
    const a = pool.allocate(128, 4, 'a');
    const b = pool.allocate(128, 4, 'b');
    const c = pool.allocate(128, 4, 'c');
    expect(a?.buffer).toBe(b?.buffer);
    expect(c?.buffer).not.toBe(a?.buffer);
    expect(c?.offsetBytes).toBe(0);
    expect(buffers).toHaveLength(2);
    expect(pool.stats().pageCount).toBe(2);
  });

  it('gives oversized and explicitly dedicated requests their own buffer', () => {
    const { device, buffers } = fakeDevice();
    const pool = new BufferRangePool(device, 0, 'test', 256);
    const large = pool.allocate(200, 4, 'large');
    const forced = pool.allocate(16, 4, 'forced', true);
    expect(large?.page).toBeUndefined();
    expect(large?.offsetBytes).toBe(0);
    expect(large?.capacityBytes).toBe(200);
    expect(forced?.page).toBeUndefined();
    expect(pool.stats().pageCount).toBe(0);
    if (!large || !forced) throw new Error('expected dedicated buffers');
    pool.release(large);
    pool.release(forced);
    expect(buffers.every((buffer) => buffer.destroyed)).toBe(true);
  });

  it('destroys every page on dispose', () => {
    const { device, buffers } = fakeDevice();
    const pool = new BufferRangePool(device, 0, 'test', 256);
    pool.allocate(128, 4, 'a');
    pool.allocate(200, 4, 'b');
    pool.allocate(128, 4, 'c');
    pool.dispose();
    expect(buffers.filter((buffer) => buffer.size === 256).every((b) => b.destroyed)).toBe(true);
    expect(pool.stats().pageCount).toBe(0);
  });
});
