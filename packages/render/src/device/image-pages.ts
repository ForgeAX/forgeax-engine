import type { AssetChange } from '@forgeax/engine-assets-runtime/internal';
import {
  type Buffer,
  type RhiCommandEncoder,
  type RhiDevice,
  RhiError,
  type Sampler,
  type Texture,
  type TextureView,
} from '@forgeax/engine-rhi';
import type { AssetError, TerrainError, TextureAsset } from '@forgeax/engine-types';
import { srgbChannelToLinear } from '@forgeax/engine-types';
import { type Node, nodes, put } from '../scene/frame-tree';
import { StableRangeAllocator } from '../stable-range-allocator';
import {
  completeEncodedBuffers,
  type ResidencyLease,
  ResidencyLifetime,
} from './residency-lifetime';
import { type GpuResourceNamespace, ScopedGpuResources } from './scoped-gpu-resources';

const LINEAR_VALUES = Float32Array.from({ length: 256 }, (_, i) => i / 255);
const SRGB_VALUES = LINEAR_VALUES.map(srgbChannelToLinear);
const BLOCK_BYTES = 4096;
const SIDE = 2048,
  PAGE = SIDE * SIDE;
export interface ImageVersion {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  readonly srgb: boolean;
  readonly uniformCandidate: number;
  readonly blocks: Node<Uint8Array> | undefined;
  readonly previous?: WeakRef<ImageVersion>;
  readonly changes?: readonly { offset: number; bytes: Uint8Array }[];
}
interface Resident {
  readonly start: number;
  readonly rectangle: ImageRectangle;
  references: number;
}

/** Generic RGBA8 image projection owned by texture residency, independent of Terrain users. */
export class ImagePages {
  private pool: DataTexture | undefined;
  get texture(): DataTexture {
    if (this.pool === undefined) throw new Error('image pages require a configured device');
    return this.pool;
  }
  private current = 0;
  private readonly versions = new Map<number, ImageVersion>([
    [
      0,
      {
        id: 0,
        width: 1,
        height: 1,
        srgb: false,
        uniformCandidate: 0xffffffff,
        blocks: put(undefined, new Uint8Array([255, 255, 255, 255]), 0, 0, 0),
      },
    ],
  ]);
  private nextId = 1;
  private readonly revisions = new ScopedGpuResources<number>();
  private readonly sources = new ScopedGpuResources<number>();
  private readonly failures = new Map<number, AssetError>();
  private rectangles: ImageRectangles | undefined;
  private resident = new WeakMap<ImageVersion, Resident>();
  configure(device: RhiDevice, onPending: () => void): void {
    this.pool?.dispose();
    this.pool = new DataTexture(
      device,
      PAGE * 4 * device.limits.maxTextureArrayLayers,
      'shared-image-pages',
      SIDE,
      onPending,
    );
    this.resident = new WeakMap();
    this.rectangles = new ImageRectangles(this.pool);
  }
  encode(encoder: () => RhiCommandEncoder): { complete(submitted: boolean): void } | undefined {
    return this.pool?.pending ? this.pool.encode(encoder()) : undefined;
  }
  get revision(): number {
    return this.current;
  }
  get(id: number): ImageVersion | undefined {
    const failure = this.failures.get(id);
    if (failure !== undefined) throw failure;
    return this.versions.get(id);
  }
  has(key: string | number, namespace: GpuResourceNamespace = 0): boolean {
    return this.sources.has(key, namespace);
  }
  fail(key: string | number, error: AssetError, namespace: GpuResourceNamespace = 0): void {
    const id = this.sources.get(key, namespace);
    if (id === undefined) return;
    this.failures.set(id, error);
    this.current++;
  }
  ensure(key: string | number, source: TextureAsset, namespace: GpuResourceNamespace = 0): number {
    const existing = this.sources.get(key, namespace);
    if (existing !== undefined) return existing;
    const version = this.capture(this.nextId++, source);
    this.admit(key, version, namespace);
    return version.id;
  }
  adopt(
    key: string | number,
    change: AssetChange,
    source: TextureAsset | undefined,
    namespace: GpuResourceNamespace = 0,
  ): void {
    const id = this.sources.get(key, namespace);
    const before = id === undefined ? undefined : this.versions.get(id);
    if (before === undefined || this.revisions.get(key, namespace) === change.revision) return;
    if (change.removed || source === undefined) {
      this.sources.delete(key, namespace);
      this.versions.delete(before.id);
      this.current++;
      this.revisions.set(key, change.revision, namespace);
      return;
    }
    this.validate(source);
    const length = source.shape.extent.width * source.shape.extent.height * 4;
    if (
      change.fields.length !== 0 ||
      before.width !== source.shape.extent.width ||
      before.height !== source.shape.extent.height
    ) {
      this.admit(key, this.capture(before.id, source), namespace);
      this.revisions.set(key, change.revision, namespace);
      return;
    }
    let blocks = before.blocks;
    const touched = new Map<number, Uint8Array>();
    const changes: { offset: number; bytes: Uint8Array }[] = [];
    for (const range of change.ranges) {
      if (range.path.length !== 1 || range.path[0] !== 'data') {
        this.admit(key, this.capture(before.id, source), namespace);
        this.revisions.set(key, change.revision, namespace);
        return;
      }
      const rowBytes = range.rowBytes ?? range.byteLength;
      const stride = range.byteStride ?? rowBytes;
      const count = (range.byteLength - rowBytes) / stride + 1;
      for (let row = 0; row < count; row++) {
        const first = range.byteOffset + row * stride;
        let offset = Math.floor(first / 4) * 4;
        const end = Math.min(length, Math.ceil((first + rowBytes) / 4) * 4);
        if (offset >= end) continue;
        const bytes = source.data.slice(offset, end);
        changes.push({ offset, bytes });
        while (offset < end) {
          const index = Math.floor(offset / BLOCK_BYTES);
          let block = touched.get(index);
          if (block === undefined) {
            block = find(blocks, index)?.slice();
            if (block === undefined) throw new Error('resident image lost a source block');
            touched.set(index, block);
          }
          const count = Math.min(end - offset, block.byteLength - (offset % BLOCK_BYTES));
          block.set(source.data.subarray(offset, offset + count), offset % BLOCK_BYTES);
          offset += count;
        }
      }
    }
    if (changes.length === 0) {
      this.revisions.set(key, change.revision, namespace);
      return;
    }
    for (const [index, block] of touched)
      blocks = put(blocks, block, 0, index, uniformBlock(block, before.uniformCandidate) ? 0 : 1);
    this.admit(key, { ...before, blocks, previous: new WeakRef(before), changes }, namespace);
    this.revisions.set(key, change.revision, namespace);
  }
  /** The row owner pins the exact image allocation while a captured tree refers to it. */
  retain(version: ImageVersion): { values: Float32Array; release(): void } {
    const texture = this.texture,
      rectangles = this.rectangles;
    if (rectangles === undefined) throw new Error('missing configured image rectangles');
    let allocation = this.resident.get(version);
    if (allocation === undefined || allocation.references === 0) {
      const width = version.width + 2,
        height = version.height + 2;
      const rectangle = rectangles.allocate(width, height);
      allocation = { start: rectangle.start, rectangle, references: 0 };
      try {
        const previous =
          version.previous === undefined
            ? undefined
            : this.resident.get(version.previous.deref() as ImageVersion);
        if (previous !== undefined && previous.references > 0 && version.changes !== undefined) {
          texture.copyRectangle(previous.start, allocation.start, width, height);
          for (const change of version.changes)
            this.uploadSpan(texture, allocation.start, version, change.offset, change.bytes, true);
        } else {
          for (const block of nodes(version.blocks))
            this.uploadSpan(
              texture,
              allocation.start,
              version,
              block.key * BLOCK_BYTES,
              block.value,
              false,
            );
          this.uploadBorder(texture, allocation.start, version);
        }
        this.resident.set(version, allocation);
      } catch (cause) {
        rectangle.release();
        throw cause;
      }
    }
    const selected = allocation;
    selected.references++;
    let released = false;
    return {
      values:
        version.blocks?.count === 0
          ? uniformRow(version.uniformCandidate, version.srgb)
          : new Float32Array([
              version.width,
              version.height,
              (selected.start % PAGE) + SIDE + 1,
              Math.floor(selected.start / PAGE) + (version.srgb ? 0.5 : 0),
            ]),
      release: () => {
        if (released) return;
        released = true;
        if (--selected.references !== 0) return;
        selected.rectangle.release();
      },
    };
  }
  private uploadSpan(
    texture: DataTexture,
    start: number,
    version: ImageVersion,
    offset: number,
    bytes: Uint8Array,
    borders: boolean,
  ): void {
    const rowBytes = version.width * 4;
    if (!borders && offset % rowBytes === 0 && bytes.byteLength % rowBytes === 0) {
      texture.writeRows(start + (offset / rowBytes + 1) * SIDE + 1, version.width, bytes);
      return;
    }
    let cursor = 0;
    while (cursor < bytes.byteLength) {
      const pixel = (offset + cursor) / 4,
        x = pixel % version.width,
        y = Math.floor(pixel / version.width);
      const count = Math.min(version.width - x, (bytes.byteLength - cursor) / 4);
      const span = bytes.subarray(cursor, cursor + count * 4);
      texture.write(start + (y + 1) * SIDE + x + 1, span);
      if (borders) {
        const atLeft = x === 0,
          atRight = x + count === version.width;
        const left = span.subarray(0, 4),
          right = span.subarray(span.byteLength - 4);
        if (atLeft) texture.write(start + (y + 1) * SIDE + version.width + 1, left);
        if (atRight) texture.write(start + (y + 1) * SIDE, right);
        if (y === 0 || y === version.height - 1) {
          for (const row of [
            ...(y === 0 ? [version.height + 1] : []),
            ...(y === version.height - 1 ? [0] : []),
          ]) {
            texture.write(start + row * SIDE + x + 1, span);
            if (atLeft) texture.write(start + row * SIDE + version.width + 1, left);
            if (atRight) texture.write(start + row * SIDE, right);
          }
        }
      }
      cursor += count * 4;
    }
  }
  private uploadBorder(texture: DataTexture, start: number, version: ImageVersion): void {
    const read = (pixel: number, target: Uint8Array, offset: number) => {
      const byte = pixel * 4,
        block = find(version.blocks, Math.floor(byte / BLOCK_BYTES));
      if (block === undefined) throw new Error('image border lost its source block');
      target.set(block.subarray(byte % BLOCK_BYTES, (byte % BLOCK_BYTES) + 4), offset);
    };
    for (const [sourceRow, targetRow] of [
      [version.height - 1, 0],
      [0, version.height + 1],
    ] as const) {
      const bytes = new Uint8Array((version.width + 2) * 4);
      for (let x = 0; x < version.width + 2; x++)
        read(sourceRow * version.width + ((x + version.width - 1) % version.width), bytes, x * 4);
      texture.write(start + targetRow * SIDE, bytes);
    }
    for (const [sourceColumn, targetColumn] of [
      [version.width - 1, 0],
      [0, version.width + 1],
    ] as const) {
      const bytes = new Uint8Array(version.height * 4);
      for (let y = 0; y < version.height; y++) read(y * version.width + sourceColumn, bytes, y * 4);
      texture.writeRows(start + SIDE + targetColumn, 1, bytes);
    }
  }
  remove(key: string | number, namespace: GpuResourceNamespace = 0): void {
    const value = this.sources.get(key, namespace);
    if (value === undefined) return;
    this.sources.delete(key, namespace);
    this.revisions.delete(key, namespace);
    this.versions.delete(value);
    this.failures.delete(value);
    this.current++;
  }
  dispose(): void {
    this.sources.clear();
    this.revisions.clear();
    this.versions.clear();
    this.failures.clear();
    this.current++;
    this.pool?.dispose();
  }
  private admit(
    key: string | number,
    version: ImageVersion,
    namespace: GpuResourceNamespace,
  ): void {
    this.failures.delete(version.id);
    this.sources.set(key, version.id, namespace);
    this.versions.set(version.id, version);
    this.current++;
  }
  private capture(id: number, source: TextureAsset): ImageVersion {
    this.validate(source);
    const width = source.shape.extent.width,
      height = source.shape.extent.height;
    let blocks: Node<Uint8Array> | undefined;
    const first = source.data.slice(0, 4);
    const uniformCandidate = new Uint32Array(first.buffer)[0] ?? 0;
    for (let offset = 0; offset < width * height * 4; offset += BLOCK_BYTES) {
      const block = source.data.slice(offset, Math.min(width * height * 4, offset + BLOCK_BYTES));
      blocks = put(
        blocks,
        block,
        0,
        offset / BLOCK_BYTES,
        uniformBlock(block, uniformCandidate) ? 0 : 1,
      );
    }
    return { id, width, height, srgb: source.colorSpace === 'srgb', uniformCandidate, blocks };
  }
  private validate(source: TextureAsset): void {
    const { width, height } = source.shape.extent;
    if (
      ('encoding' in source && source.encoding !== undefined) ||
      !['rgba8unorm', 'rgba8unorm-srgb'].includes(source.format) ||
      source.shape.viewDimension !== '2d' ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 1024 ||
      height > 1024 ||
      source.data.byteLength < width * height * 4
    )
      throw {
        code: 'terrain-layer-invalid',
        expected: 'resident RGBA8 2D images, axes 1..1024 and complete mip0 bytes',
        hint: 'repair the source image',
        detail: { field: 'source image' },
      } satisfies TerrainError;
  }
}
function find<T>(root: Node<T> | undefined, key: number): T | undefined {
  while (root !== undefined) {
    if (key === root.key) return root.value;
    root = key < root.key ? root.left : root.right;
  }
  return undefined;
}

function uniformBlock(bytes: Uint8Array, candidate: number): boolean {
  for (const pixel of new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4))
    if (pixel !== candidate) return false;
  return true;
}
function uniformRow(pixel: number, srgb: boolean): Float32Array {
  const values = new Float32Array(4);
  for (let i = 0; i < 4; i++) {
    values[i] = (srgb && i < 3 ? SRGB_VALUES : LINEAR_VALUES)[(pixel >>> (i * 8)) & 255] ?? 0;
  }
  values[0] = -2 - (values[0] ?? 0);
  return values;
}

interface ImageBand {
  readonly start: number;
  readonly height: number;
  readonly columns: StableRangeAllocator;
  references: number;
}
interface ImageRectangle {
  readonly start: number;
  release(): void;
}

/** Equal-height rectangles share rows; no rectangle crosses an array layer. */
class ImageRectangles {
  private readonly bands = new Map<number, ImageBand[]>();
  constructor(private readonly texture: DataTexture) {}
  allocate(width: number, height: number): ImageRectangle {
    const roster = this.bands.get(height) ?? [];
    if (!this.bands.has(height)) this.bands.set(height, roster);
    let selected: { band: ImageBand; column: number } | undefined;
    for (const band of roster) {
      const column = band.columns.allocate(width);
      if (column + width <= SIDE) {
        selected = { band, column };
        break;
      }
      band.columns.release(column, width);
    }
    if (selected === undefined) {
      let start = this.texture.allocate(height * SIDE, SIDE);
      if ((start % PAGE) + height * SIDE > PAGE) {
        this.texture.release(start, height * SIDE);
        start = this.texture.allocate(height * SIDE, PAGE);
      }
      const band: ImageBand = { start, height, columns: new StableRangeAllocator(), references: 0 };
      roster.push(band);
      selected = { band, column: band.columns.allocate(width) };
    }
    const { band, column } = selected;
    band.references++;
    let released = false;
    return {
      start: band.start + column,
      release: () => {
        if (released) return;
        released = true;
        band.columns.release(column, width);
        if (--band.references !== 0) return;
        const index = roster.indexOf(band);
        if (index >= 0) roster.splice(index, 1);
        if (roster.length === 0) this.bands.delete(height);
        this.texture.release(band.start, height * SIDE);
      },
    };
  }
}

interface Generation {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly capacity: number;
  readonly allocatedBytes: number;
  readonly life: ResidencyLifetime;
}
type Work =
  | { kind: 'grow'; before: Generation; after: Generation; lease: ResidencyLease }
  | { kind: 'write'; generation: Generation; start: number; bytes: Uint8Array; width?: number }
  | {
      kind: 'rectangle';
      generation: Generation;
      from: number;
      to: number;
      width: number;
      height: number;
    };

/** Native RGBA8 source pages with immutable captures and ordered narrow uploads. */
export class DataTexture {
  private readonly ranges = new StableRangeAllocator();
  private generation: Generation | undefined;
  private readonly work: Work[] = [];
  private readonly sampler: Sampler;
  private liveCells = 0;
  constructor(
    private readonly device: RhiDevice,
    private readonly maxBytes: number,
    private readonly label: string,
    private readonly width: number,
    private readonly onPending: () => void,
  ) {
    this.sampler = device
      .createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'nearest',
      })
      .unwrap();
  }

  allocate(count: number, alignment = 1): number {
    if ((this.liveCells + count) * 4 > this.maxBytes) this.exceeded();
    const start = this.ranges.allocate(count, alignment);
    if ((start + count) * 4 > this.maxBytes) {
      this.ranges.release(start, count);
      this.exceeded();
    }
    try {
      this.ensure(start + count);
    } catch (cause) {
      this.ranges.release(start, count);
      throw cause;
    }
    this.liveCells += count;
    return start;
  }
  release(start: number, count: number): void {
    this.ranges.release(start, count);
    this.liveCells -= count;
  }
  private enqueue(item: Work): void {
    this.work.push(item);
    this.onPending();
  }
  write(start: number, bytes: Uint8Array): void {
    const generation = this.generation;
    if (
      generation === undefined ||
      bytes.byteLength % 4 !== 0 ||
      start + bytes.byteLength / 4 > generation.capacity
    )
      throw new RangeError('data texture write outside allocated cells');
    this.enqueue({ kind: 'write', generation, start, bytes });
  }
  writeRows(start: number, width: number, bytes: Uint8Array): void {
    const generation = this.generation;
    if (generation === undefined || bytes.byteLength % (width * 4) !== 0)
      throw new Error('invalid texture row upload');
    this.enqueue({ kind: 'write', generation, start, bytes, width });
  }
  copyRectangle(from: number, to: number, width: number, height: number): void {
    const generation = this.generation;
    if (generation === undefined) throw new Error('missing data texture generation');
    this.enqueue({ kind: 'rectangle', generation, from, to, width, height });
  }
  capture(): {
    textureView: TextureView;
    sampler: Sampler;
    release(completed?: Promise<unknown>): void;
  } {
    this.ensure(1);
    const generation = this.generation;
    if (generation === undefined) throw new Error('missing data texture generation');
    const lease = generation.life.retain(() => {});
    return {
      textureView: generation.view,
      sampler: this.sampler,
      release(completed) {
        if (completed !== undefined) lease.track(completed);
        void lease.release(false);
      },
    };
  }
  get pending(): boolean {
    return this.work.length > 0;
  }
  get allocatedBytes(): number {
    return this.generation?.allocatedBytes ?? 0;
  }
  get retainedBytes(): number {
    return this.liveCells * 4;
  }

  /** Records into the existing texture-upload command buffer, before frame draws. */
  encode(encoder: RhiCommandEncoder): { complete(submitted: boolean): void } {
    const WIDTH = this.width,
      PAGE = WIDTH * WIDTH;
    const work = this.work.slice();
    const buffers: Buffer[] = [];
    const alignRow = (width: number) => Math.ceil((width * 4) / 256) * 256;
    const cellOrigin = (start: number) => ({
      x: start % WIDTH,
      y: Math.floor((start % PAGE) / WIDTH),
      z: Math.floor(start / PAGE),
    });
    const scratchBytes = work.reduce(
      (max, item) =>
        item.kind === 'rectangle' ? Math.max(max, alignRow(item.width) * item.height) : max,
      0,
    );
    let scratch: Buffer | undefined;
    const copy = (
      source: Generation,
      destination: Generation,
      from: number,
      to: number,
      count: number,
    ) => {
      while (count > 0) {
        const cells = Math.min(count, PAGE - (from % PAGE), PAGE - (to % PAGE));
        encoder.copyTextureToTexture(
          { texture: source.texture, origin: cellOrigin(from) },
          { texture: destination.texture, origin: cellOrigin(to) },
          { width: WIDTH, height: cells / WIDTH, depthOrArrayLayers: 1 },
        );
        from += cells;
        to += cells;
        count -= cells;
      }
    };
    try {
      for (const item of work) {
        if (item.kind === 'grow') {
          copy(item.before, item.after, 0, 0, item.before.capacity);
          continue;
        }
        if (item.kind === 'rectangle') {
          const { width, height } = item;
          scratch ??= this.device.createBuffer({ size: scratchBytes, usage: 0x04 | 0x08 }).unwrap();
          const buffer = {
            buffer: scratch,
            bytesPerRow: alignRow(width),
            rowsPerImage: height,
          };
          const location = (start: number) => ({
            texture: item.generation.texture,
            origin: cellOrigin(start),
          });
          const size = { width, height, depthOrArrayLayers: 1 };
          encoder.copyTextureToBuffer(location(item.from), buffer, size);
          encoder.copyBufferToTexture(buffer, location(item.to), size);
          continue;
        }
        if (item.kind !== 'write') continue;
        let start = item.start,
          offset = 0;
        const cells = item.bytes.byteLength / 4;
        while (offset < cells) {
          const x = start % WIDTH;
          const pageRemaining = PAGE - (start % PAGE);
          const width = item.width ?? Math.min(WIDTH - x, cells - offset);
          const height =
            item.width === undefined
              ? x === 0 && width === WIDTH
                ? Math.max(1, Math.floor(Math.min(cells - offset, pageRemaining) / WIDTH))
                : 1
              : (cells - offset) / width;
          const sourceBytes = width * height * 4;
          const rowBytes = alignRow(width);
          const buffer = this.device
            .createBuffer({ size: rowBytes * height, usage: 0x04 | 0x08 })
            .unwrap();
          buffers.push(buffer);
          const source = item.bytes.subarray(offset * 4, offset * 4 + sourceBytes);
          let staged = source;
          if (height > 1 && rowBytes !== width * 4) {
            staged = new Uint8Array(rowBytes * height);
            for (let row = 0; row < height; row++)
              staged.set(source.subarray(row * width * 4, (row + 1) * width * 4), row * rowBytes);
          }
          this.device.queue.writeBuffer(buffer, 0, staged).unwrap();
          encoder.copyBufferToTexture(
            { buffer, bytesPerRow: rowBytes, rowsPerImage: height },
            { texture: item.generation.texture, origin: cellOrigin(start) },
            { width, height, depthOrArrayLayers: 1 },
          );
          start += item.width === undefined ? width * height : WIDTH * height;
          offset += width * height;
        }
      }
    } catch (cause) {
      for (const buffer of buffers) this.device.destroyBuffer(buffer);
      if (scratch !== undefined) this.device.destroyBuffer(scratch);
      throw cause;
    }
    if (scratch !== undefined) buffers.push(scratch);
    return completeEncodedBuffers(this.device, buffers, (done) => {
      this.work.splice(0, work.length);
      for (const item of work)
        if (item.kind === 'grow') {
          if (done !== undefined) item.lease.track(done);
          void item.lease.release(false);
        }
    });
  }

  dispose(): void {
    for (const item of this.work) {
      if (item.kind === 'grow') void item.lease.release(false);
    }
    this.work.length = 0;
    this.generation?.life.retire();
    this.generation = undefined;
    this.ranges.reset();
    this.liveCells = 0;
  }
  private ensure(cells: number): void {
    if ((this.generation?.capacity ?? 0) >= cells) return;
    const WIDTH = this.width,
      PAGE = WIDTH * WIDTH;
    const quantum = WIDTH * 4;
    const capacity = Math.min(
      this.maxBytes / 4,
      quantum * 2 ** Math.ceil(Math.log2(Math.max(1, cells / quantum))),
    );
    // GLES selects the physical texture target at creation. A one-layer
    // texture becomes TEXTURE_2D even when its sampled view is 2d-array.
    // Keep the pool a real array; the spare layer carries no logical cells.
    const height = Math.min(WIDTH, capacity / WIDTH);
    const depth = Math.max(
      this.device.caps.backendKind === 'wgpu-webgl2' ? 2 : 1,
      Math.ceil(capacity / PAGE),
    );
    const allocatedBytes = WIDTH * height * depth * 4;
    if (allocatedBytes > this.maxBytes) this.exceeded();
    const texture = this.device
      .createTexture({
        label: this.label,
        size: { width: WIDTH, height, depthOrArrayLayers: depth },
        textureBindingViewDimension: '2d-array',
        format: 'rgba8unorm',
        usage: 0x01 | 0x02 | 0x04,
      })
      .unwrap();
    const madeView = this.device.createTextureView(texture, {
      dimension: '2d-array',
    });
    if (!madeView.ok) {
      this.device.destroyTexture(texture);
      throw madeView.error;
    }
    const view = madeView.value;
    const next = {
      texture,
      view,
      capacity,
      allocatedBytes,
      life: new ResidencyLifetime(() => this.device.destroyTexture(texture)),
    };
    const before = this.generation;
    if (before !== undefined) {
      this.work.push({ kind: 'grow', before, after: next, lease: before.life.retain(() => {}) });
      this.onPending();
      before.life.retire();
    }
    this.generation = next;
  }
  private exceeded(): never {
    throw RhiError.invalidDescriptor(
      `${this.label} within ${this.maxBytes} retained GPU bytes`,
      'release completed or abandoned frame captures before admitting more versions',
    );
  }
}
