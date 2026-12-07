// Shared GPU buffer pages for small per-asset data on the RHI replay executor: mesh vertex
// and index ranges and material uniform blocks. Assets that share a page keep one buffer (and
// one bind group) bound across draws and are addressed by base vertex, first index or dynamic
// offset, removing the per-draw rebinding that dominates completed-frame time once a scene
// holds thousands of distinct meshes and materials.

import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';

/** Default page size; a request larger than half a page receives a dedicated buffer. */
export const BUFFER_RANGE_PAGE_BYTES = 4 * 1024 * 1024;

export interface BufferRangePoolStats {
  readonly pageCount: number;
  readonly reservedBytes: number;
  readonly usedBytes: number;
}

/** One live sub-range of a pool page, or a whole dedicated buffer when `page` is undefined. */
export interface BufferRange {
  readonly buffer: Buffer;
  readonly offsetBytes: number;
  readonly capacityBytes: number;
  /** Owning page for pooled ranges; dedicated buffers are destroyed directly. */
  readonly page: BufferRangePage | undefined;
}

export interface BufferRangePage {
  /** Stable identity within the owning pool, for cache keys. */
  readonly id: number;
  readonly buffer: Buffer;
  /** Free ranges as `[offset, size]` pairs, ordered by offset and never adjacent. */
  readonly free: number[];
  usedBytes: number;
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Smallest offset step that keeps a range aligned to both `unitBytes` and 4-byte queue writes. */
export function rangeAlignment(unitBytes: number): number {
  const unit = Math.max(1, unitBytes | 0);
  return (unit / gcd(unit, 4)) * 4;
}

export class BufferRangePool {
  private readonly pages: BufferRangePage[] = [];
  private nextPageId = 1;

  constructor(
    private readonly device: RhiDevice,
    private readonly usage: number,
    private readonly label: string,
    readonly pageBytes = BUFFER_RANGE_PAGE_BYTES,
  ) {}

  /**
   * Reserve `sizeBytes` at an offset that is a multiple of `alignBytes`. Requests above half a
   * page, `dedicated` requests, and any request the device cannot back with a page receive a
   * dedicated buffer at offset 0.
   */
  allocate(
    sizeBytes: number,
    alignBytes: number,
    label: string,
    dedicated = false,
  ): BufferRange | undefined {
    const size = Math.max(4, (sizeBytes + 3) & ~3);
    if (!dedicated && size <= this.pageBytes >>> 1) {
      for (const page of this.pages) {
        const offset = takeRange(page, size, alignBytes);
        if (offset >= 0) {
          return { buffer: page.buffer, offsetBytes: offset, capacityBytes: size, page };
        }
      }
      const created = this.device.createBuffer({
        label: `${this.label}.page${this.pages.length}`,
        size: this.pageBytes,
        usage: this.usage,
      });
      if (created.ok) {
        const page: BufferRangePage = {
          id: this.nextPageId++,
          buffer: created.value,
          free: [0, this.pageBytes],
          usedBytes: 0,
        };
        this.pages.push(page);
        const offset = takeRange(page, size, alignBytes);
        if (offset >= 0) {
          return { buffer: page.buffer, offsetBytes: offset, capacityBytes: size, page };
        }
      }
    }
    const own = this.device.createBuffer({ label, size, usage: this.usage });
    if (!own.ok) return undefined;
    return { buffer: own.value, offsetBytes: 0, capacityBytes: size, page: undefined };
  }

  /**
   * Return a range to its page, retiring the page once its last range is released. Returns the
   * retired page so callers can drop bind groups that still reference its buffer.
   */
  release(allocation: BufferRange): BufferRangePage | undefined {
    const page = allocation.page;
    if (page === undefined) {
      this.device.destroyBuffer(allocation.buffer);
      return undefined;
    }
    giveRange(page, allocation.offsetBytes, allocation.capacityBytes);
    if (page.usedBytes !== 0) return undefined;
    const index = this.pages.indexOf(page);
    if (index >= 0) this.pages.splice(index, 1);
    this.device.destroyBuffer(page.buffer);
    return page;
  }

  stats(): BufferRangePoolStats {
    let usedBytes = 0;
    for (const page of this.pages) usedBytes += page.usedBytes;
    return {
      pageCount: this.pages.length,
      reservedBytes: this.pages.length * this.pageBytes,
      usedBytes,
    };
  }

  dispose(): void {
    for (const page of this.pages) this.device.destroyBuffer(page.buffer);
    this.pages.length = 0;
  }
}

/** First-fit reservation; returns the aligned offset or -1 when no free range fits. */
function takeRange(page: BufferRangePage, size: number, alignBytes: number): number {
  const free = page.free;
  for (let i = 0; i < free.length; i += 2) {
    const start = free[i] as number;
    const length = free[i + 1] as number;
    const aligned = Math.ceil(start / alignBytes) * alignBytes;
    const end = aligned + size;
    if (end > start + length) continue;
    const tail = start + length - end;
    const head = aligned - start;
    if (head > 0 && tail > 0) {
      free[i + 1] = head;
      free.splice(i + 2, 0, end, tail);
    } else if (head > 0) {
      free[i + 1] = head;
    } else if (tail > 0) {
      free[i] = end;
      free[i + 1] = tail;
    } else {
      free.splice(i, 2);
    }
    page.usedBytes += size;
    return aligned;
  }
  return -1;
}

/** Insert a released range in offset order and merge it with adjacent free ranges. */
function giveRange(page: BufferRangePage, offset: number, size: number): void {
  const free = page.free;
  let i = 0;
  while (i < free.length && (free[i] as number) < offset) i += 2;
  free.splice(i, 0, offset, size);
  if (i + 2 < free.length && offset + size === free[i + 2]) {
    free[i + 1] = size + (free[i + 3] as number);
    free.splice(i + 2, 2);
  }
  if (i >= 2 && (free[i - 2] as number) + (free[i - 1] as number) === offset) {
    free[i - 1] = (free[i - 1] as number) + (free[i + 1] as number);
    free.splice(i, 2);
  }
  page.usedBytes -= size;
}
