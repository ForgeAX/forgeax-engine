import type { KernelAssetApi } from '../kernel-interfaces.js';
import type { BufferId } from '../kernel-primitives.js';
import type { VsmRasterDrawUniformInput } from './vsm-raster-projection-wgsl.js';

/**
 * The packed staging array doubles as the last upload for one read-only VSM input.
 * Compare packed bits (including signed zero), keeping alignment padding zero.
 * Coalesce edits into at most one queue write, even when every row changes.
 */
export class VsmCasterUpload {
  readonly u32: Uint32Array;
  readonly f32: Float32Array;
  private packed = new Uint32Array(0);
  private validCount = 0;
  private compareCount = 0;
  private first = 0;
  private end = 0;

  constructor(
    recordBytes: number,
    private readonly strideBytes = recordBytes,
  ) {
    this.u32 = new Uint32Array(recordBytes / 4);
    this.f32 = new Float32Array(this.u32.buffer);
  }

  begin(count: number, reuse: boolean): void {
    const words = count * (this.strideBytes / 4);
    if (this.packed.length < words) {
      this.packed = new Uint32Array(Math.max(words, this.packed.length * 2));
      reuse = false;
    }
    this.compareCount = reuse ? this.validCount : 0;
    this.validCount = 0;
    this.first = count;
    this.end = 0;
  }

  store(row: number): void {
    const offset = row * (this.strideBytes / 4);
    const record = this.u32;
    if (row < this.compareCount) {
      let i = 0;
      while (i < record.length && this.packed[offset + i] === record[i]) i++;
      if (i === record.length) return;
    }
    this.packed.set(record, offset);
    this.first = Math.min(this.first, row);
    this.end = row + 1;
  }

  flush(assets: KernelAssetApi, buffer: BufferId, count: number): void {
    if (this.end > this.first) {
      const offset = this.first * this.strideBytes;
      const bytes = new Uint8Array(
        this.packed.buffer,
        offset,
        this.end * this.strideBytes - offset,
      );
      if (!assets.writeBuffer(buffer, offset, bytes).ok) return;
    }
    this.validCount = count;
  }
}

export function writeVsmRasterDrawUniform(
  input: VsmRasterDrawUniformInput,
  u32: Uint32Array,
  f32: Float32Array,
  windowListOffset = input.windowListOffset,
): void {
  const uv = input.uvTransform;
  u32[0] = (input.sceneRow | 0) >>> 0;
  u32[1] = input.positionStrideWords ?? 0;
  u32[2] = ((input.masked ? 1 : 0) | (input.flipY ? 2 : 0) | (input.isStatic ? 4 : 0)) >>> 0;
  u32[3] = windowListOffset ?? input.positionOffsetWords ?? 0;

  f32[4] = input.alphaCutoff;
  f32[5] = input.albedoAlpha;
  f32[6] = uv?.[4] ?? 0;
  f32[7] = uv?.[5] ?? 0;

  f32[8] = uv?.[0] ?? 1;
  f32[9] = uv?.[1] ?? 0;
  f32[10] = uv?.[2] ?? 0;
  f32[11] = uv?.[3] ?? 1;

  u32[12] = 0;
  u32[13] = 0;
  u32[14] = 0;
  u32[15] = 0;
}
