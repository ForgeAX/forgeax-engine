import type { VsmPreparedClusterBatchWindow, VsmPreparedRegularDraw } from './vsm-controller.js';
import type { VsmRasterDrawUniformInput } from './vsm-raster-projection-wgsl.js';

export const VSM_INITIAL_REGULAR_CAPACITY = 16;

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
    const strideWords = this.strideBytes / 4;
    const words = count * strideWords;
    if (this.packed.length < words) {
      const next = new Uint32Array(Math.max(words, this.packed.length * 2));
      if (reuse && this.validCount > 0) {
        next.set(this.packed.subarray(0, this.validCount * strideWords));
      }
      this.packed = next;
    }
    this.compareCount = reuse ? this.validCount : 0;
    this.validCount = 0;
    this.first = 0;
    this.end = 0;
  }

  // The regular count is not known until all candidate rows have been tested.
  // Follow the GPU work slice's growth policy without allocating for rejected rows.
  append(row: number): void {
    if (row * this.strideBytes >= this.packed.byteLength) {
      const next = new Uint32Array(
        Math.max(VSM_INITIAL_REGULAR_CAPACITY * (this.strideBytes / 4), this.packed.length * 2),
      );
      next.set(this.packed);
      this.packed = next;
    }
    this.store(row);
  }

  releaseBeyond(capacity: number): void {
    if (this.packed.byteLength <= capacity * this.strideBytes) return;
    this.packed = new Uint32Array(0);
    this.validCount = 0;
  }

  // Both producers publish rows in ascending order.
  store(row: number): void {
    const offset = row * (this.strideBytes / 4);
    const record = this.u32;
    if (row < this.compareCount) {
      let i = 0;
      while (i < record.length && this.packed[offset + i] === record[i]) i++;
      if (i === record.length) return;
    }
    this.packed.set(record, offset);
    if (this.end === 0) this.first = row;
    this.end = row + 1;
  }

  requireFullWrite(count: number): void {
    this.first = 0;
    this.end = count;
  }

  dirtyRange(): Uint8Array | undefined {
    if (this.end <= this.first) return undefined;
    const offset = this.first * this.strideBytes;
    // The staging buffer starts at byte zero. The dirty view also carries
    // the destination byte offset for the corresponding GPU input.
    return new Uint8Array(this.packed.buffer, offset, this.end * this.strideBytes - offset);
  }

  markUploaded(count: number): void {
    this.validCount = count;
  }
}

export function packVsmRasterDraws(
  upload: VsmCasterUpload,
  reuse: boolean,
  maxRasterWindows: number,
  regularDraws: readonly VsmPreparedRegularDraw[],
  clusterBatches: readonly VsmPreparedClusterBatchWindow[],
): number {
  let totalDraws = regularDraws.length;
  for (const cb of clusterBatches) totalDraws += cb.instanceDraws.length;
  upload.begin(totalDraws, reuse);
  let cursor = 0;
  for (const rd of regularDraws) {
    writeVsmRasterDrawUniform(rd, upload.u32, upload.f32, rd.casterIndex * maxRasterWindows);
    upload.store(cursor++);
  }
  for (const cb of clusterBatches) {
    for (const id of cb.instanceDraws) {
      writeVsmRasterDrawUniform(
        {
          sceneRow: id.sceneRow,
          positionStrideWords: id.positionStrideWords,
          positionOffsetWords: id.positionOffsetWords,
          alphaCutoff: 0,
          albedoAlpha: 1,
          flipY: false,
          masked: false,
          isStatic: cb.isStaticBatch,
        },
        upload.u32,
        upload.f32,
      );
      upload.store(cursor++);
    }
  }
  return cursor;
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
