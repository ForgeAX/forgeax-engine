import { textEncoder } from './ffi-codec';
import type { OutputMode, RawMeshData } from './layout';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';
import { readBuiltMesh, stageInput } from './wasm-io';
import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from './wasm-state';

export type KernelRegionMode = 'merged' | 'perFace' | 'perIsland';
export type KernelSubdivisionScheme = 'catmullClark' | 'simple';
export type KernelSubdivisionBoundary = 'edgeOnly' | 'edgeAndCorner';
export type KernelCornerChannelName = (typeof KERNEL_CORNER_CHANNELS)[number];

export const KERNEL_CORNER_CHANNELS = [
  'uv0',
  'uv1',
  'uv2',
  'uv3',
  'uv4',
  'uv5',
  'uv6',
  'uv7',
  'color',
  'domain',
] as const;

export interface RustEditMeshCounts {
  readonly vertexCount: number;
  readonly faceCount: number;
  readonly edgeCount: number;
  readonly vertexHighWater: number;
  readonly halfHighWater: number;
  readonly faceHighWater: number;
  readonly topologyStamp: number;
  readonly shapeStamp: number;
}

export interface RustEditMeshSoaViews {
  readonly memoryGeneration: number;
  readonly vertexHighWater: number;
  readonly halfHighWater: number;
  readonly faceHighWater: number;
  readonly tagWords: number;
  readonly pos: Float64Array;
  readonly vGen: Uint32Array;
  readonly hVert: Int32Array;
  readonly hNext: Int32Array;
  readonly hPrev: Int32Array;
  readonly hFace: Int32Array;
  readonly eFlags: Uint8Array;
  readonly fHalf: Int32Array;
  readonly fLen: Int32Array;
  readonly fGen: Uint32Array;
  readonly fMaterial: Int32Array;
  readonly fLabel: Int32Array;
  readonly fRole: Int32Array;
  readonly fFlags: Uint8Array;
  readonly fTags: Uint32Array;
}

export interface RustCornerChannelView {
  readonly dim: number;
  readonly values: Float32Array;
  readonly set: Uint8Array;
}

const meshLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports; handle: bigint }>((entry) => {
        entry.wasm.mk_mesh_dispose(entry.handle);
      })
    : undefined;

function regionModeId(mode: KernelRegionMode): number {
  return mode === 'merged' ? 0 : mode === 'perFace' ? 1 : 2;
}

function outputModeId(mode: OutputMode): number {
  return mode === 'separate' ? 0 : mode === 'interleaved' ? 1 : 2;
}

function writeStringScratch(
  wasm: ModelingKernelWasmExports,
  value: string,
  byteOffset = 0,
): { readonly ptr: number; readonly len: number } {
  const encoded = textEncoder.encode(value);
  const base = wasm.mk_scratch_ensure(byteOffset + Math.max(1, encoded.byteLength));
  new Uint8Array(wasm.memory.buffer, base + byteOffset, encoded.byteLength).set(encoded);
  return { ptr: base + byteOffset, len: encoded.byteLength };
}

/**
 * Retained Rust/WASM half-edge `EditMesh` handle.
 *
 * Exposes zero-copy SoA views directly into WASM linear memory alongside
 * native Rust FXSL v1 selector evaluation, primitives, `extrude`, `inset`,
 * `subdivide`, transforms, snapshots, and direct `toRawMeshData()` export.
 */
export class RustEditMesh {
  private handle: bigint;
  private isDisposedState = false;
  private memoryGeneration = 0;
  private lastBuffer: ArrayBufferLike;

  constructor(
    /** WASM instance owning this mesh handle and its scratch memory. */
    readonly wasm: ModelingKernelWasmExports,
    handle: bigint,
  ) {
    this.handle = handle;
    this.lastBuffer = wasm.memory.buffer;
    meshLeakRegistry?.register(this, { wasm, handle }, this);
  }

  /** Raw arena handle for cross-mesh WASM operations. */
  get rawHandle(): bigint {
    return this.handle;
  }

  /** Notify JS SoA view caches that a Rust extension operator modified mesh topology or positions. */
  syncAfterExternalWrite(): void {
    this.trackBuffer();
    this.memoryGeneration++;
  }

  get isDisposed(): boolean {
    return this.isDisposedState;
  }

  get disposed(): boolean {
    return this.isDisposedState;
  }

  private disposedError(): KernelResult<never> {
    return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
  }

  private countResult(count: number): KernelResult<number> {
    this.trackBuffer();
    return count < 0 ? err(readKernelError(this.wasm)) : ok(count);
  }

  private trackBuffer(): void {
    if (this.wasm.memory.buffer !== this.lastBuffer) {
      this.lastBuffer = this.wasm.memory.buffer;
      this.memoryGeneration++;
    }
  }

  counts(): RustEditMeshCounts {
    if (this.isDisposed) {
      return {
        vertexCount: 0,
        faceCount: 0,
        edgeCount: 0,
        vertexHighWater: 0,
        halfHighWater: 0,
        faceHighWater: 0,
        topologyStamp: 0,
        shapeStamp: 0,
      };
    }
    const ptr = this.wasm.mk_scratch_ensure(32);
    const status = this.wasm.mk_mesh_counts(this.handle, ptr);
    if (status !== 0) {
      throw readKernelError(this.wasm);
    }
    const u32 = new Uint32Array(this.wasm.memory.buffer, ptr, 8);
    return {
      vertexCount: u32[0] ?? 0,
      faceCount: u32[1] ?? 0,
      edgeCount: u32[2] ?? 0,
      vertexHighWater: u32[3] ?? 0,
      halfHighWater: u32[4] ?? 0,
      faceHighWater: u32[5] ?? 0,
      topologyStamp: u32[6] ?? 0,
      shapeStamp: u32[7] ?? 0,
    };
  }

  private sliceView<T>(
    Ctor: new (buffer: ArrayBufferLike, byteOffset?: number, length?: number) => T,
    buf: ArrayBufferLike,
    ptr: number | undefined,
    len: number,
  ): T {
    return len > 0 ? new Ctor(buf, ptr ?? 0, len) : new Ctor(new ArrayBuffer(0));
  }

  /** Zero-copy SoA TypedArray views backed directly by WASM linear memory. */
  views(): RustEditMeshSoaViews {
    if (this.isDisposed) {
      throw new KernelError('kernel-invalid-handle', 'handle', 'RustEditMesh has been disposed');
    }
    this.trackBuffer();
    const c = this.counts();
    const ptr = this.wasm.mk_scratch_ensure(64);
    const status = this.wasm.mk_mesh_soa_ptrs(this.handle, ptr);
    if (status !== 0) {
      throw readKernelError(this.wasm);
    }
    const p = new Uint32Array(this.wasm.memory.buffer, ptr, 16);
    const buf = this.wasm.memory.buffer;
    const vhw = c.vertexHighWater;
    const hhw = c.halfHighWater;
    const fhw = c.faceHighWater;
    const tagWords = p[15] ?? 1;
    return {
      memoryGeneration: this.memoryGeneration,
      vertexHighWater: vhw,
      halfHighWater: hhw,
      faceHighWater: fhw,
      tagWords,
      pos: this.sliceView(Float64Array, buf, p[0], vhw * 3),
      vGen: this.sliceView(Uint32Array, buf, p[1], vhw),
      hVert: this.sliceView(Int32Array, buf, p[2], hhw),
      hNext: this.sliceView(Int32Array, buf, p[3], hhw),
      hPrev: this.sliceView(Int32Array, buf, p[4], hhw),
      hFace: this.sliceView(Int32Array, buf, p[5], hhw),
      eFlags: this.sliceView(Uint8Array, buf, p[6], hhw >> 1),
      fHalf: this.sliceView(Int32Array, buf, p[7], fhw),
      fLen: this.sliceView(Int32Array, buf, p[8], fhw),
      fGen: this.sliceView(Uint32Array, buf, p[9], fhw),
      fMaterial: this.sliceView(Int32Array, buf, p[10], fhw),
      fLabel: this.sliceView(Int32Array, buf, p[11], fhw),
      fRole: this.sliceView(Int32Array, buf, p[12], fhw),
      fFlags: this.sliceView(Uint8Array, buf, p[13], fhw),
      fTags: this.sliceView(Uint32Array, buf, p[14], fhw * tagWords),
    };
  }

  channelViews(name: KernelCornerChannelName): RustCornerChannelView | undefined {
    if (this.isDisposed) return undefined;
    const id = KERNEL_CORNER_CHANNELS.indexOf(name);
    if (id < 0) return undefined;
    const ptr = this.wasm.mk_scratch_ensure(16);
    const status = this.wasm.mk_mesh_channel_ptrs(this.handle, id, ptr);
    if (status !== 0) return undefined;
    const meta = new Uint32Array(this.wasm.memory.buffer, ptr, 4);
    const dim = meta[0] ?? 2;
    const halfLen = meta[3] ?? 0;
    return {
      dim,
      values:
        halfLen > 0
          ? new Float32Array(this.wasm.memory.buffer, meta[1] ?? 0, halfLen * dim)
          : new Float32Array(0),
      set:
        halfLen > 0
          ? new Uint8Array(this.wasm.memory.buffer, meta[2] ?? 0, halfLen)
          : new Uint8Array(0),
    };
  }

  addVertex(x: number, y: number, z: number): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    return this.countResult(this.wasm.mk_mesh_add_vertex(this.handle, x, y, z));
  }

  removeVertex(v: number): void {
    if (this.isDisposed) return;
    this.wasm.mk_mesh_remove_vertex(this.handle, v);
  }

  setPosition(v: number, x: number, y: number, z: number): void {
    if (this.isDisposed) return;
    this.wasm.mk_mesh_set_position(this.handle, v, x, y, z);
  }

  reserveEdges(pairs: ArrayLike<number>): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const edgeCount = pairs.length >> 1;
    if (edgeCount === 0) return ok(0);
    const staged = stageInput(this.wasm, Int32Array, pairs);
    const res = this.countResult(
      this.wasm.mk_mesh_reserve_edges(this.handle, staged.byteOffset, edgeCount),
    );
    this.trackBuffer();
    return res;
  }

  addFace(loop: readonly number[], material = 0): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, loop);
    return this.countResult(
      this.wasm.mk_mesh_add_face(this.handle, selection.byteOffset, selection.length, material),
    );
  }

  removeFace(f: number): void {
    if (this.isDisposed) return;
    this.wasm.mk_mesh_remove_face(this.handle, f);
  }

  findHalf(a: number, b: number): number {
    if (this.isDisposed) return -1;
    return this.wasm.mk_mesh_find_half(this.handle, a, b);
  }

  setCorner(name: KernelCornerChannelName, h: number, value: ArrayLike<number>): void {
    if (this.isDisposed) return;
    const id = KERNEL_CORNER_CHANNELS.indexOf(name);
    if (id < 0) return;
    const dim = name === 'color' ? 4 : name === 'domain' ? 3 : 2;
    const ptr = this.wasm.mk_scratch_ensure(dim * 4);
    const f32 = new Float32Array(this.wasm.memory.buffer, ptr, dim);
    for (let i = 0; i < dim; i++) f32[i] = value[i] ?? 0;
    this.wasm.mk_mesh_set_corner(this.handle, id, h, ptr, dim);
    this.trackBuffer();
  }

  deleteChannel(name: KernelCornerChannelName): void {
    if (this.isDisposed) return;
    const id = KERNEL_CORNER_CHANNELS.indexOf(name);
    if (id < 0) return;
    const fn = (
      this.wasm as {
        readonly mk_mesh_delete_channel?: (handle: bigint, channelId: number) => number;
      }
    ).mk_mesh_delete_channel;
    if (fn !== undefined) {
      fn(this.handle, id);
      this.trackBuffer();
    }
  }

  internTag(name: string, create: boolean): number {
    if (this.isDisposed) return -1;
    const { ptr, len } = writeStringScratch(this.wasm, name);
    const res = this.wasm.mk_mesh_intern_tag(this.handle, ptr, len, create ? 1 : 0);
    this.trackBuffer();
    return res;
  }

  internLabel(name: string): number {
    if (this.isDisposed) return 0;
    const { ptr, len } = writeStringScratch(this.wasm, name);
    return this.wasm.mk_mesh_intern_label(this.handle, ptr, len);
  }

  internRole(name: string): number {
    if (this.isDisposed) return 0;
    const { ptr, len } = writeStringScratch(this.wasm, name);
    return this.wasm.mk_mesh_intern_role(this.handle, ptr, len);
  }

  internMaterial(name: string): number {
    if (this.isDisposed) return 0;
    const { ptr, len } = writeStringScratch(this.wasm, name);
    return this.wasm.mk_mesh_intern_material(this.handle, ptr, len);
  }

  box(options: {
    readonly size: readonly [number, number, number];
    readonly segments?: readonly [number, number, number];
    readonly center?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const [sx, sy, sz] = options.size;
    const [nx, ny, nz] = options.segments ?? [1, 1, 1];
    const [cx, cy, cz] = options.center ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_box(
        this.handle,
        sx,
        sy,
        sz,
        nx,
        ny,
        nz,
        cx,
        cy,
        cz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  plane(options: {
    readonly width: number;
    readonly height: number;
    readonly widthSegments?: number;
    readonly heightSegments?: number;
    readonly center?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const [cx, cy, cz] = options.center ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_plane(
        this.handle,
        options.width,
        options.height,
        options.widthSegments ?? 1,
        options.heightSegments ?? 1,
        cx,
        cy,
        cz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  /** Evaluate FXSL v1 selector bytes directly in Rust and return matched IDs in ascending order. */
  evalFxsl(fxslBytes: Uint8Array, checkCardinality = true): KernelResult<Int32Array> {
    if (this.isDisposed) return this.disposedError();
    const input = stageInput(this.wasm, Uint8Array, fxslBytes, 8);
    const base = input.byteOffset - 8;
    const status = this.wasm.mk_mesh_eval_fxsl(
      this.handle,
      input.byteOffset,
      input.length,
      checkCardinality ? 1 : 0,
      base,
    );
    this.trackBuffer();
    if (status !== 0) return err(readKernelError(this.wasm));
    const meta = new Uint32Array(this.wasm.memory.buffer, base, 2);
    const ptr = meta[0] ?? 0;
    const count = meta[1] ?? 0;
    return ok(
      count > 0 ? new Int32Array(this.wasm.memory.buffer, ptr, count).slice() : new Int32Array(0),
    );
  }

  translate(
    faces: ArrayLike<number>,
    delta: readonly [number, number, number],
  ): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const status = this.wasm.mk_mesh_translate(
      this.handle,
      selection.byteOffset,
      selection.length,
      delta[0],
      delta[1],
      delta[2],
    );
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  scale(
    faces: ArrayLike<number>,
    factors: readonly [number, number, number],
    pivot?: readonly [number, number, number],
  ): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const status = this.wasm.mk_mesh_scale(
      this.handle,
      selection.byteOffset,
      selection.length,
      factors[0],
      factors[1],
      factors[2],
      pivot === undefined ? 0 : 1,
      pivot?.[0] ?? 0,
      pivot?.[1] ?? 0,
      pivot?.[2] ?? 0,
    );
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  rotate(
    faces: ArrayLike<number>,
    axis: 'x' | 'y' | 'z',
    degrees: number,
    pivot?: readonly [number, number, number],
  ): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const axisId = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const status = this.wasm.mk_mesh_rotate(
      this.handle,
      selection.byteOffset,
      selection.length,
      axisId,
      degrees,
      pivot === undefined ? 0 : 1,
      pivot?.[0] ?? 0,
      pivot?.[1] ?? 0,
      pivot?.[2] ?? 0,
    );
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  tagFaces(faces: ArrayLike<number>, name: string): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const result = this.setFaceString(this.wasm.mk_mesh_tag_faces, faces, name);
    this.trackBuffer();
    return result;
  }

  setMaterial(faces: ArrayLike<number>, slot: string): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    return this.setFaceString(this.wasm.mk_mesh_set_material, faces, slot);
  }

  private setFaceString(
    operation: ModelingKernelWasmExports['mk_mesh_tag_faces'],
    faces: ArrayLike<number>,
    value: string,
  ): KernelResult<void> {
    const encoded = textEncoder.encode(value);
    const selection = stageInput(this.wasm, Int32Array, faces, 0, Math.max(1, encoded.byteLength));
    const ptr = selection.byteOffset + selection.byteLength;
    new Uint8Array(this.wasm.memory.buffer, ptr, encoded.byteLength).set(encoded);
    const status = operation(
      this.handle,
      selection.byteOffset,
      selection.length,
      ptr,
      encoded.byteLength,
    );
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  markEdges(edges: ArrayLike<number>, flag: number, enable = true): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, edges);
    const status = this.wasm.mk_mesh_mark_edges(
      this.handle,
      selection.byteOffset,
      selection.length,
      flag,
      enable ? 1 : 0,
    );
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  private applyFaceRegion(
    operation: ModelingKernelWasmExports['mk_mesh_extrude'],
    faces: ArrayLike<number>,
    amount: number,
    options: { readonly region?: KernelRegionMode; readonly label?: number },
  ): number {
    const selection = stageInput(this.wasm, Int32Array, faces, 8);
    const base = selection.byteOffset - 8;
    const status = operation(
      this.handle,
      selection.byteOffset,
      selection.length,
      amount,
      regionModeId(options.region ?? 'merged'),
      options.label ?? 0,
      base,
    );
    this.trackBuffer();
    return status === 0 ? base : -1;
  }

  extrude(
    faces: ArrayLike<number>,
    options: {
      readonly distance: number;
      readonly region?: KernelRegionMode;
      readonly label?: number;
    },
  ): KernelResult<{ readonly top: number; readonly side: number }> {
    if (this.isDisposed) return this.disposedError();
    const base = this.applyFaceRegion(this.wasm.mk_mesh_extrude, faces, options.distance, options);
    if (base < 0) return err(readKernelError(this.wasm));
    const counts = new Uint32Array(this.wasm.memory.buffer, base, 2);
    return ok({ top: counts[0] ?? 0, side: counts[1] ?? 0 });
  }

  inset(
    faces: ArrayLike<number>,
    options: {
      readonly thickness: number;
      readonly region?: KernelRegionMode;
      readonly label?: number;
    },
  ): KernelResult<{ readonly inner: number; readonly rim: number }> {
    if (this.isDisposed) return this.disposedError();
    const base = this.applyFaceRegion(this.wasm.mk_mesh_inset, faces, options.thickness, options);
    if (base < 0) return err(readKernelError(this.wasm));
    const counts = new Uint32Array(this.wasm.memory.buffer, base, 2);
    return ok({ inner: counts[0] ?? 0, rim: counts[1] ?? 0 });
  }

  subdivide(
    faces: ArrayLike<number>,
    options: {
      readonly levels: number;
      readonly scheme?: KernelSubdivisionScheme;
      readonly boundary?: KernelSubdivisionBoundary;
      readonly creaseSharpness?: number;
      readonly faceBudget?: number;
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    return this.countResult(
      this.wasm.mk_mesh_subdivide(
        this.handle,
        selection.byteOffset,
        selection.length,
        options.levels,
        options.scheme === 'simple' ? 1 : 0,
        options.boundary === 'edgeOnly' ? 0 : 1,
        options.creaseSharpness ?? Number.POSITIVE_INFINITY,
        options.faceBudget ?? 500_000,
      ),
    );
  }

  offset(
    faces: ArrayLike<number>,
    options: {
      readonly distance: number;
      readonly region?: KernelRegionMode;
      readonly label?: number;
    },
  ): KernelResult<{ readonly top: number; readonly side: number }> {
    if (this.isDisposed) return this.disposedError();
    const base = this.applyFaceRegion(this.wasm.mk_mesh_offset, faces, options.distance, options);
    if (base < 0) return err(readKernelError(this.wasm));
    const counts = new Uint32Array(this.wasm.memory.buffer, base, 2);
    return ok({ top: counts[0] ?? 0, side: counts[1] ?? 0 });
  }

  mirror(axis: 'x' | 'y' | 'z', weldDistance = 1e-5): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const axisId = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    return this.countResult(this.wasm.mk_mesh_mirror(this.handle, axisId, weldDistance));
  }

  weld(distance: number): KernelResult<{ readonly merged: number; readonly collapsed: number }> {
    if (this.isDisposed) return this.disposedError();
    const base = this.wasm.mk_scratch_ensure(8);
    const status = this.wasm.mk_mesh_weld(this.handle, distance, base);
    this.trackBuffer();
    if (status !== 0) return err(readKernelError(this.wasm));
    const counts = new Uint32Array(this.wasm.memory.buffer, base, 2);
    return ok({ merged: counts[0] ?? 0, collapsed: counts[1] ?? 0 });
  }

  flipFaces(faces: ArrayLike<number>): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    return this.countResult(
      this.wasm.mk_mesh_flip(this.handle, selection.byteOffset, selection.length),
    );
  }

  deleteFaces(faces: ArrayLike<number>): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    return this.countResult(
      this.wasm.mk_mesh_delete(this.handle, selection.byteOffset, selection.length),
    );
  }

  projectUv(
    faces: ArrayLike<number>,
    options: {
      readonly mode: 'box' | 'planar' | 'cylinder';
      readonly axis?: 'x' | 'y' | 'z';
      readonly scale: number;
      readonly channel?: 'uv0' | 'uv1';
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const modeId = options.mode === 'box' ? 0 : options.mode === 'planar' ? 1 : 2;
    const axisId = options.axis === 'x' ? 0 : options.axis === 'z' ? 2 : 1;
    const chId = options.channel === 'uv1' ? 1 : 0;
    return this.countResult(
      this.wasm.mk_mesh_uv_project(
        this.handle,
        selection.byteOffset,
        selection.length,
        modeId,
        axisId,
        options.scale,
        chId,
      ),
    );
  }

  unwrapUv(
    faces: ArrayLike<number>,
    options: {
      readonly seams?: 'marked' | 'sharp';
      readonly channel?: 'uv0' | 'uv1';
    } = {},
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const seamId = options.seams === 'sharp' ? 1 : 0;
    const chId = options.channel === 'uv1' ? 1 : 0;
    return this.countResult(
      this.wasm.mk_mesh_uv_unwrap(
        this.handle,
        selection.byteOffset,
        selection.length,
        seamId,
        chId,
      ),
    );
  }

  packUv(
    faces: ArrayLike<number>,
    options: {
      readonly resolution: number;
      readonly paddingTexels: number;
      readonly normalize?: boolean;
      readonly rotate?: boolean;
      readonly channel?: 'uv0' | 'uv1';
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const chId = options.channel === 'uv1' ? 1 : 0;
    return this.countResult(
      this.wasm.mk_mesh_uv_pack(
        this.handle,
        selection.byteOffset,
        selection.length,
        options.resolution,
        options.paddingTexels,
        options.normalize === false ? 0 : 1,
        options.rotate === false ? 0 : 1,
        chId,
      ),
    );
  }

  cylinder(options: {
    readonly radiusTop: number;
    readonly radiusBottom: number;
    readonly height: number;
    readonly radialSegments: number;
    readonly heightSegments?: number;
    readonly openEnded?: boolean;
    readonly center?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const [cx, cy, cz] = options.center ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_cylinder(
        this.handle,
        options.radiusTop,
        options.radiusBottom,
        options.height,
        options.radialSegments,
        options.heightSegments ?? 1,
        options.openEnded ? 1 : 0,
        cx,
        cy,
        cz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  sphere(options: {
    readonly radius: number;
    readonly widthSegments: number;
    readonly heightSegments: number;
    readonly center?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const [cx, cy, cz] = options.center ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_sphere(
        this.handle,
        options.radius,
        options.widthSegments,
        options.heightSegments,
        cx,
        cy,
        cz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  torus(options: {
    readonly radius: number;
    readonly tube: number;
    readonly radialSegments: number;
    readonly tubularSegments: number;
    readonly angle?: number;
    readonly center?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const [cx, cy, cz] = options.center ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_torus(
        this.handle,
        options.radius,
        options.tube,
        options.radialSegments,
        options.tubularSegments,
        options.angle ?? 360,
        cx,
        cy,
        cz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  revolve(options: {
    readonly points: readonly (readonly [number, number])[];
    readonly segments: number;
    readonly angle?: number;
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const bytes = options.points.length * 16;
    const ptr = this.wasm.mk_scratch_ensure(Math.max(16, bytes + 8));
    const aligned = ((ptr + 7) & ~7) >>> 0;
    const view = new Float64Array(this.wasm.memory.buffer, aligned, options.points.length * 2);
    for (let i = 0; i < options.points.length; i++) {
      const p = options.points[i];
      view[i * 2] = p?.[0] ?? 0;
      view[i * 2 + 1] = p?.[1] ?? 0;
    }
    return this.countResult(
      this.wasm.mk_mesh_revolve(
        this.handle,
        aligned,
        options.points.length,
        options.segments,
        options.angle ?? 360,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  appendMesh(
    source: RustEditMesh,
    options: {
      readonly translate?: readonly [number, number, number];
      readonly label?: number;
      readonly tag?: number;
    } = {},
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const invalid = this.checkOperand(source, 'source');
    if (invalid) return invalid;
    const [tx, ty, tz] = options.translate ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_append(
        this.handle,
        source.handle,
        tx,
        ty,
        tz,
        options.label ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  arrayFaces(
    faces: ArrayLike<number>,
    options:
      | {
          readonly kind: 'linear';
          readonly count: number;
          readonly offset: readonly [number, number, number];
          readonly prefix: string;
          readonly label?: number;
          readonly tag?: number;
        }
      | {
          readonly kind: 'radial';
          readonly count: number;
          readonly axis: readonly [number, number, number];
          readonly angle?: number;
          readonly center?: readonly [number, number, number];
          readonly prefix: string;
          readonly label?: number;
          readonly tag?: number;
        },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const prefBytes = textEncoder.encode(options.prefix);
    const selection = stageInput(
      this.wasm,
      Int32Array,
      faces,
      0,
      Math.max(1, prefBytes.byteLength),
    );
    const prefPtr = selection.byteOffset + selection.byteLength;
    new Uint8Array(this.wasm.memory.buffer, prefPtr, prefBytes.byteLength).set(prefBytes);

    const isLinear = options.kind === 'linear';
    const [vx, vy, vz] = isLinear ? options.offset : options.axis;
    const [cx, cy, cz] = isLinear ? [0, 0, 0] : (options.center ?? [0, 0, 0]);
    const angleDeg = isLinear ? 360 : (options.angle ?? 360);
    return this.countResult(
      this.wasm.mk_mesh_array(
        this.handle,
        selection.byteOffset,
        selection.length,
        isLinear ? 0 : 1,
        options.count,
        vx,
        vy,
        vz,
        angleDeg,
        cx,
        cy,
        cz,
        prefPtr,
        prefBytes.byteLength,
        options.label ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  fillHoles(
    edges: ArrayLike<number>,
    options: { readonly material?: number; readonly label?: number; readonly tag?: number } = {},
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, edges);
    return this.countResult(
      this.wasm.mk_mesh_fill_holes(
        this.handle,
        selection.byteOffset,
        selection.length,
        options.material ?? -1,
        options.label ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  taper(
    faces: ArrayLike<number>,
    options: {
      readonly axis: 'x' | 'y' | 'z';
      readonly factor: number;
      readonly axes?: readonly ('x' | 'y' | 'z')[];
      readonly range?: readonly [number, number];
      readonly origin?: readonly [number, number, number];
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const axisId = options.axis === 'x' ? 0 : options.axis === 'y' ? 1 : 2;
    let axesMask = 0;
    if (options.axes !== undefined) {
      for (const ax of options.axes) axesMask |= 1 << (ax === 'x' ? 0 : ax === 'y' ? 1 : 2);
    }
    const [r0, r1] = options.range ?? [0, 0];
    const [ox, oy, oz] = options.origin ?? [0, 0, 0];
    return this.countResult(
      this.wasm.mk_mesh_taper(
        this.handle,
        selection.byteOffset,
        selection.length,
        axisId,
        options.factor,
        axesMask,
        options.range !== undefined ? 1 : 0,
        r0,
        r1,
        options.origin !== undefined ? 1 : 0,
        ox,
        oy,
        oz,
      ),
    );
  }

  sweepPolyline(options: {
    readonly profile: readonly (readonly [number, number])[];
    readonly path: readonly (readonly [number, number, number])[];
    readonly caps?: boolean;
    readonly sharpAngle?: number;
    readonly up?: readonly [number, number, number];
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  }): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const profF64 = options.profile.length * 2;
    const pathF64 = options.path.length * 3;
    const base = this.wasm.mk_scratch_ensure((profF64 + pathF64) * 8 + 16);
    const aligned = ((base + 7) & ~7) >>> 0;
    const profView = new Float64Array(this.wasm.memory.buffer, aligned, profF64);
    for (let i = 0; i < options.profile.length; i++) {
      const p = options.profile[i];
      profView[i * 2] = p?.[0] ?? 0;
      profView[i * 2 + 1] = p?.[1] ?? 0;
    }
    const pathPtr = aligned + profF64 * 8;
    const pathView = new Float64Array(this.wasm.memory.buffer, pathPtr, pathF64);
    for (let i = 0; i < options.path.length; i++) {
      const p = options.path[i];
      pathView[i * 3] = p?.[0] ?? 0;
      pathView[i * 3 + 1] = p?.[1] ?? 0;
      pathView[i * 3 + 2] = p?.[2] ?? 0;
    }
    const [ux, uy, uz] = options.up ?? [0, 1, 0];
    return this.countResult(
      this.wasm.mk_mesh_sweep_polyline(
        this.handle,
        aligned,
        options.profile.length,
        pathPtr,
        options.path.length,
        options.caps === false ? 0 : 1,
        options.sharpAngle ?? 40,
        ux,
        uy,
        uz,
        options.label ?? 0,
        options.material ?? 0,
        options.tag ?? -1,
      ),
    );
  }

  panelLinePlane(
    faces: ArrayLike<number>,
    options: {
      readonly point: readonly [number, number, number];
      readonly normal: readonly [number, number, number];
      readonly width: number;
      readonly depth: number;
      readonly material?: number;
      readonly label?: number;
      readonly tag?: number;
      readonly tolerance?: number;
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const [px, py, pz] = options.point;
    const [nx, ny, nz] = options.normal;
    return this.countResult(
      this.wasm.mk_mesh_panel_line_plane(
        this.handle,
        selection.byteOffset,
        selection.length,
        px,
        py,
        pz,
        nx,
        ny,
        nz,
        options.width,
        options.depth,
        options.material ?? -1,
        options.label ?? 0,
        options.tag ?? -1,
        options.tolerance ?? 1e-5,
      ),
    );
  }

  /**
   * Whether `bevel` reproduces the reference operator for this input (the kernel's bevel
   * domain, stated in `ops/bevel.rs`). Inputs the reference rejects count as inside: `bevel`
   * then reports the same error. The mesh is not changed.
   */
  bevelInDomain(
    edges: ArrayLike<number>,
    options: {
      readonly width: number;
      readonly segments: number;
      readonly material?: number;
      readonly tolerance: number;
    },
  ): KernelResult<boolean> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, edges);
    const rc = this.wasm.mk_mesh_bevel_in_domain(
      this.handle,
      selection.byteOffset,
      selection.length,
      options.width,
      options.segments,
      options.material ?? -1,
      options.tolerance,
    );
    this.trackBuffer();
    return rc < 0 ? err(readKernelError(this.wasm)) : ok(rc === 1);
  }

  /** Bevel edges inside the kernel's bevel domain (`bevelInDomain`); outside it is an error. */
  bevel(
    edges: ArrayLike<number>,
    options: {
      readonly width: number;
      readonly segments: number;
      readonly material?: number;
      readonly label?: number;
      readonly tag?: number;
      readonly tolerance: number;
    },
  ): KernelResult<{ readonly bevel: number; readonly corner: number }> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, edges, 8);
    const base = selection.byteOffset - 8;
    const rc = this.wasm.mk_mesh_bevel(
      this.handle,
      selection.byteOffset,
      selection.length,
      options.width,
      options.segments,
      options.material ?? -1,
      options.label ?? 0,
      options.tag ?? -1,
      options.tolerance,
      base,
    );
    this.trackBuffer();
    this.memoryGeneration++;
    if (rc !== 0) return err(readKernelError(this.wasm));
    const counts = new Uint32Array(this.wasm.memory.buffer, base, 2);
    return ok({ bevel: counts[0] ?? 0, corner: counts[1] ?? 0 });
  }

  booleanOp(
    tool: RustEditMesh,
    op: 'union' | 'difference' | 'intersection',
    eps = 1e-5,
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const invalid = this.checkOperand(tool, 'tool');
    if (invalid) return invalid;
    const opId = op === 'union' ? 0 : op === 'difference' ? 1 : 2;
    const n = this.wasm.mk_mesh_boolean(this.handle, tool.handle, opId, eps);
    this.trackBuffer();
    this.memoryGeneration++;
    return n < 0 ? err(readKernelError(this.wasm)) : ok(n);
  }

  autoUv(
    faces: ArrayLike<number>,
    options: {
      readonly maxNormalDeviation?: number;
      readonly respectSharp?: boolean;
      readonly resolution: number;
      readonly paddingTexels: number;
      readonly rotate?: boolean;
      readonly channel?: 'uv0' | 'uv1';
    },
  ): KernelResult<number> {
    if (this.isDisposed) return this.disposedError();
    const selection = stageInput(this.wasm, Int32Array, faces);
    const chId = options.channel === 'uv1' ? 1 : 0;
    return this.countResult(
      this.wasm.mk_mesh_uv_auto(
        this.handle,
        selection.byteOffset,
        selection.length,
        options.maxNormalDeviation ?? 45,
        options.respectSharp === false ? 0 : 1,
        options.resolution,
        options.paddingTexels,
        options.rotate === false ? 0 : 1,
        chId,
      ),
    );
  }

  /** Export directly to engine-agnostic `RawMeshData` (zero FXEM round-trip). */
  toRawMeshData(outputMode: OutputMode = 'interleaved'): KernelResult<RawMeshData> {
    if (this.isDisposed) return this.disposedError();
    const status = this.wasm.mk_mesh_build_render(this.handle, outputModeId(outputMode));
    this.trackBuffer();
    if (status !== 0) return err(readKernelError(this.wasm));

    return readBuiltMesh(this.wasm, this.handle, 'mesh', outputMode);
  }

  clone(): KernelResult<RustEditMesh> {
    if (this.isDisposed) return this.disposedError();
    const h = this.wasm.mk_mesh_clone(this.handle);
    this.trackBuffer();
    if (h === 0n) return err(readKernelError(this.wasm));
    return ok(new RustEditMesh(this.wasm, h));
  }

  private checkOperand(other: RustEditMesh, name: string): KernelResult<never> | undefined {
    if (other.isDisposed)
      return err(new KernelError('kernel-invalid-handle', name, `${name} EditMesh is disposed`));
    if (other.wasm !== this.wasm)
      return err(
        new KernelError('kernel-invalid-handle', name, 'meshes belong to different WASM instances'),
      );
    return undefined;
  }

  assignFrom(source: RustEditMesh): KernelResult<void> {
    if (this.isDisposed) return this.disposedError();
    const invalid = this.checkOperand(source, 'source');
    if (invalid) return invalid;
    const status = this.wasm.mk_mesh_assign(this.handle, source.handle);
    this.trackBuffer();
    this.memoryGeneration++;
    return status === 0 ? ok(undefined) : err(readKernelError(this.wasm));
  }

  dispose(): void {
    if (this.isDisposedState) return;
    this.isDisposedState = true;
    meshLeakRegistry?.unregister(this);
    this.wasm.mk_mesh_dispose(this.handle);
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/** Create a retained Rust WASM `EditMesh`. Fails closed if WASM has not been initialized. */
export function createRustEditMesh(): KernelResult<RustEditMesh> {
  let wasm: ModelingKernelWasmExports | undefined;
  try {
    wasm = ensureModelingKernelWasm();
  } catch (error) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        `Could not load the packaged Rust WASM modeling kernel: ${String(error)}`,
      ),
    );
  }
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        'Rust WASM modeling kernel is not initialized; await loadModelingKernel() first',
      ),
    );
  }
  const handle = wasm.mk_mesh_create();
  if (handle === 0n) return err(readKernelError(wasm));
  return ok(new RustEditMesh(wasm, handle));
}

/** Number of currently live Rust WASM EditMesh handles (for leak detection in tests). */
export function liveRustMeshCount(): number {
  return getModelingKernelWasm()?.mk_live_meshes() ?? 0;
}
