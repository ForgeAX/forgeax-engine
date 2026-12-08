import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import { ATTRIBUTE_FORMATS, CANONICAL_ATTRIBUTE_KEYS } from './layout';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';
import { RustImageBuffer } from './surface';
import { overlapsScratch, type ScratchArray, stageInput, stageReadOnlyChannels } from './wasm-io';

const textEncoder = new TextEncoder();

function requireWasm(): KernelResult<ModelingKernelWasmExports> {
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
      ),
    );
  }
  return ok(wasm);
}

function requireBundledWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  return requireWasm();
}

export interface KernelUvProjection {
  readonly mode: 'box' | 'planar' | 'cylinder';
  readonly axis?: 'x' | 'y' | 'z';
  readonly channel?: 'uv0' | 'uv1';
  readonly scale: number;
}

function projectionCodes(options: KernelUvProjection): [mode: number, axis: number] {
  const mode = options.mode === 'box' ? 0 : options.mode === 'planar' ? 1 : 2;
  const axis = options.axis === 'x' ? 0 : options.axis === 'z' ? 2 : 1;
  return [mode, axis];
}

export function projectUvLoops(
  points: Float64Array,
  endOfFace: Uint32Array,
  options: KernelUvProjection,
  tolerance: number,
): KernelResult<{ readonly corners: Float32Array; readonly flat: number }> {
  if (points.length % 3 !== 0) {
    return err(
      new KernelError('kernel-invalid-value', 'points', 'expected packed XYZ coordinates'),
    );
  }
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const count = points.length / 3;
  const size = points.byteLength + endOfFace.byteLength + count * 8;
  const ptr = ((wasm.mk_scratch_ensure(size + 8) + 7) & ~7) >>> 0;
  const ends = ptr + points.byteLength;
  const output = ends + endOfFace.byteLength;
  new Float64Array(wasm.memory.buffer, ptr, points.length).set(points);
  new Uint32Array(wasm.memory.buffer, ends, endOfFace.length).set(endOfFace);
  const [mode, axis] = projectionCodes(options);
  const flat = wasm.mk_project_uv_loops(
    ptr,
    count,
    ends,
    endOfFace.length,
    output,
    mode,
    axis,
    options.scale,
    tolerance,
  );
  if (flat < 0) return err(readKernelError(wasm));
  return ok({ corners: new Float32Array(wasm.memory.buffer, output, count * 2).slice(), flat });
}

const CHANNEL_IDS: Record<string, number> = {
  uv0: 0,
  uv1: 1,
  uv2: 2,
  uv3: 3,
  uv4: 4,
  uv5: 5,
  uv6: 6,
  uv7: 7,
  color: 8,
};

export function align4(n: number): number {
  return (n + 3) & ~3;
}

type ScratchArrayType = {
  readonly BYTES_PER_ELEMENT: number;
  new (buffer: ArrayBufferLike, offset: number, length: number): ScratchArray;
};

function writeScratch(
  View: ScratchArrayType,
  wasm: ModelingKernelWasmExports,
  ptr: number,
  values: ArrayLike<number>,
): void {
  const view = new View(wasm.memory.buffer, ptr, values.length);
  if (ArrayBuffer.isView(values) && values.buffer !== view.buffer && values.length !== 0) {
    view.set(values);
  } else {
    for (let i = 0; i < values.length; i++) view[i] = values[i] ?? 0;
  }
}

function packBakeEncoding(options: {
  readonly encoding?: {
    readonly heightRange: readonly [number, number];
    readonly positionBounds: {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    };
  };
  readonly thicknessRays?: number;
  readonly thicknessDistance?: number;
  readonly edgeWearRange?: readonly [number, number];
  readonly cavityRange?: readonly [number, number];
}): number[] {
  const { encoding } = options;
  return [
    ...(encoding?.heightRange ?? [Number.NaN, 0]),
    ...(encoding?.positionBounds.min ?? [Number.NaN, 0, 0]),
    ...(encoding?.positionBounds.max ?? [0, 0, 0]),
    options.thicknessRays ?? 0,
    options.thicknessDistance ?? 0,
    ...(options.edgeWearRange ?? [Number.NaN, 0]),
    ...(options.cavityRange ?? [Number.NaN, 0]),
  ];
}

export function readI32Slice(arr: Int32Array, offset: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(arr[offset + i] ?? 0);
  return out;
}

export function readF64Tuples3(
  arr: Float64Array,
  offset: number,
  count: number,
): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const base = offset + i * 3;
    out.push([arr[base] ?? 0, arr[base + 1] ?? 0, arr[base + 2] ?? 0]);
  }
  return out;
}

function writeU8(wasm: ModelingKernelWasmExports, ptr: number, values: ArrayLike<number>): void {
  writeScratch(Uint8Array, wasm, ptr, values);
}

export function writeI32(
  wasm: ModelingKernelWasmExports,
  ptr: number,
  values: ArrayLike<number>,
): void {
  writeScratch(Int32Array, wasm, ptr, values);
}

export function writeU32(
  wasm: ModelingKernelWasmExports,
  ptr: number,
  values: ArrayLike<number>,
): void {
  writeScratch(Uint32Array, wasm, ptr, values);
}

function writeF32(wasm: ModelingKernelWasmExports, ptr: number, values: ArrayLike<number>): void {
  writeScratch(Float32Array, wasm, ptr, values);
}

export function writeF64(
  wasm: ModelingKernelWasmExports,
  ptr: number,
  values: ArrayLike<number>,
): void {
  writeScratch(Float64Array, wasm, ptr, values);
}

export function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

// =========================================================================
// 1. Atlas Dilation & High-to-Low Bake Atoms
// =========================================================================

export interface RustAtlasBleedReport {
  readonly levels: readonly number[];
  readonly protectMip: number;
  readonly protectedBleed: number;
  readonly pass: boolean;
}

// The native index allocator is available on every supported WASM revision and supplies a
// separate contiguous word buffer. Keep the ordinary reusable scratch at its original address
// while mutating caller views that might point into it.
function withIndependentAtlasScratch<T>(
  wasm: ModelingKernelWasmExports,
  bytes: number,
  run: (base: number) => KernelResult<T>,
): KernelResult<T> {
  const header = wasm.mk_scratch_ensure(4);
  const saved = new Uint32Array(wasm.memory.buffer, header, 1)[0] as number;
  const words = Math.ceil(bytes / 4);
  let handle = 0n;
  try {
    let address: number;
    try {
      // The historical ABI declares a position channel before allocating any index storage.
      const layout = new Uint8Array(wasm.memory.buffer, header, 2);
      layout[0] = CANONICAL_ATTRIBUTE_KEYS.indexOf('position');
      layout[1] = ATTRIBUTE_FORMATS.indexOf('float32x3');
      handle = wasm.mk_builder_create(header, 1, 1, 0, words);
      if (handle === 0n || wasm.mk_builder_alloc_indices(handle, words, header) < 0)
        return err(readKernelError(wasm));
      address = new Uint32Array(wasm.memory.buffer, header, 1)[0] as number;
    } finally {
      new Uint32Array(wasm.memory.buffer, header, 1)[0] = saved;
    }
    return run(address);
  } finally {
    if (handle !== 0n) wasm.mk_builder_dispose(handle);
  }
}

export function dilateAtlasRust(options: {
  readonly width: number;
  readonly height: number;
  readonly wrapU?: boolean;
  readonly wrapV?: boolean;
  readonly gutter: number;
  readonly protectMip?: number;
  readonly buffers: readonly Float32Array[];
  readonly categorical: readonly boolean[];
  readonly covered: Uint8Array;
  readonly owner: Int32Array;
  readonly frame: Int32Array;
}): KernelResult<RustAtlasBleedReport> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const { width, height, buffers, categorical, covered, owner, frame } = options;
  const texels = width * height;
  const nBufs = buffers.length;
  const rgbaBytes = nBufs * texels * 16;
  const catBytes = align4(nBufs);
  const covBytes = align4(texels);
  const ownerBytes = texels * 4;
  const frameBytes = texels * 4;
  const metaBytes = 20 * 4;
  const bytes = rgbaBytes + catBytes + covBytes + ownerBytes + frameBytes + metaBytes;
  let native: Map<ScratchArray, { offset: number; count: number }> | undefined;
  const memory = wasm.memory.buffer;
  const scratch = wasm.mk_scratch_ensure(0);
  let overlaps = false;
  const capture = (view: ScratchArray) => {
    if (view.buffer !== memory) return;
    native ??= new Map();
    native.set(view, { offset: view.byteOffset, count: view.length });
    overlaps ||= overlapsScratch(view.byteOffset, view.byteLength, scratch, bytes);
  };
  capture(covered);
  capture(owner);
  capture(frame);
  for (const buffer of buffers) if (buffer) capture(buffer);
  const live = <T extends ScratchArray>(view: T): T => {
    if (view.byteLength > 0 || !native) return view;
    const source = native.get(view);
    if (!source) return view;
    const View = view.constructor as {
      new (buffer: ArrayBuffer, offset: number, length: number): T;
    };
    return new View(wasm.memory.buffer, source.offset, source.count);
  };
  const run = (base: number): KernelResult<RustAtlasBleedReport> => {
    const rgbaPtr = base;
    const catPtr = rgbaPtr + rgbaBytes;
    const covPtr = catPtr + catBytes;
    const ownerPtr = covPtr + covBytes;
    const framePtr = ownerPtr + ownerBytes;
    const metaPtr = framePtr + frameBytes;

    for (let i = 0; i < nBufs; i++) {
      const b = buffers[i];
      if (b !== undefined) {
        new Float32Array(wasm.memory.buffer, rgbaPtr + i * texels * 16, texels * 4).set(live(b));
      }
    }
    const categories = new Uint8Array(wasm.memory.buffer, catPtr, categorical.length);
    for (let i = 0; i < categorical.length; i++) categories[i] = categorical[i] ? 1 : 0;
    writeScratch(Uint8Array, wasm, covPtr, live(covered));
    writeScratch(Int32Array, wasm, ownerPtr, live(owner));
    writeScratch(Int32Array, wasm, framePtr, live(frame));

    const st = wasm.mk_atlas_dilate(
      width,
      height,
      options.wrapU ? 1 : 0,
      options.wrapV ? 1 : 0,
      options.gutter,
      options.protectMip ?? -1,
      nBufs,
      rgbaPtr,
      catPtr,
      covPtr,
      ownerPtr,
      framePtr,
      metaPtr,
    );
    if (st !== 0) return err(readKernelError(wasm));

    for (let i = 0; i < nBufs; i++) {
      const b = buffers[i];
      if (b)
        live(b).set(new Float32Array(wasm.memory.buffer, rgbaPtr + i * texels * 16, texels * 4));
    }
    live(covered).set(new Uint8Array(wasm.memory.buffer, covPtr, texels));
    live(owner).set(new Int32Array(wasm.memory.buffer, ownerPtr, texels));

    const meta = new Uint32Array(wasm.memory.buffer, metaPtr, 20);
    const levelCount = Math.min(16, meta[3] ?? 0);
    const levels: number[] = [];
    for (let i = 0; i < levelCount; i++) levels.push(meta[4 + i] ?? 0);
    return ok({
      protectMip: meta[0] ?? 0,
      protectedBleed: meta[1] ?? 0,
      pass: (meta[2] ?? 0) !== 0,
      levels,
    });
  };
  return overlaps
    ? withIndependentAtlasScratch(wasm, bytes, run)
    : run(wasm.mk_scratch_ensure(bytes));
}

interface BakeGeometry {
  readonly basePos: Float64Array;
  readonly baseNorm: Float64Array;
  readonly baseIdx: Uint32Array;
  readonly detailPos: Float64Array;
  readonly detailIdx: Uint32Array;
}

/** A geometry input can already live in the native arena, or be shared by both sides of a bake. */
function stageBakeGeometry(
  wasm: ModelingKernelWasmExports,
  geometry: BakeGeometry,
  extra: readonly (readonly [name: string, value: ScratchArray | undefined, count: number])[],
  tailBytes: number,
) {
  const { basePos, baseNorm, baseIdx, detailPos, detailIdx } = geometry;
  const fields: ScratchArray[] = [basePos, baseIdx, detailPos, detailIdx];
  for (const [name, field, count] of [
    ['baseNorm', baseNorm, Math.trunc(basePos.length / 3) * 3] as const,
    ...extra,
  ]) {
    if (!field) continue;
    if (field.length < count)
      return err(
        new KernelError(
          'kernel-invalid-value',
          name,
          `expected at least ${count} elements, got ${field.length}`,
        ),
      );
    fields.push(field);
  }
  const { span, tail } = stageReadOnlyChannels(wasm, fields, tailBytes);
  const ptr = (field: ScratchArray | undefined) => (field === undefined ? 0 : span(field)[0]);
  return ok({ ptr, tail });
}

export function resolveBakeCageRust(
  options: BakeGeometry & {
    readonly offset?: number;
    readonly maxRay?: number;
    readonly dirMode?: 'averaged' | 'shading' | 'face' | 'blend';
    readonly blendDistance?: number;
  },
): KernelResult<{
  readonly offset: number;
  readonly maxRay: number;
  readonly diagonal: number;
  readonly steepFraction: number;
}> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const bv = options.basePos.length / 3;
  const bt = options.baseIdx.length / 3;
  const dv = options.detailPos.length / 3;
  const dt = options.detailIdx.length / 3;
  const staged = stageBakeGeometry(wasm, options, [], 32);
  if (!staged.ok) return staged;
  const { ptr, tail: outPtr } = staged.value;
  const dm =
    options.dirMode === 'shading'
      ? 1
      : options.dirMode === 'face'
        ? 2
        : options.dirMode === 'blend'
          ? 3
          : 0;
  const st = wasm.mk_bake_resolve_cage(
    ptr(options.basePos),
    bv,
    ptr(options.baseNorm),
    ptr(options.baseIdx),
    bt,
    ptr(options.detailPos),
    dv,
    ptr(options.detailIdx),
    dt,
    options.offset ?? -1,
    options.maxRay ?? -1,
    dm,
    options.blendDistance ?? 0.05,
    outPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  const out = new Float64Array(wasm.memory.buffer, outPtr, 4);
  return ok({
    offset: out[0] ?? 0,
    maxRay: out[1] ?? 0,
    diagonal: out[2] ?? 0,
    steepFraction: out[3] ?? 0,
  });
}

export const RUST_BAKE_MAP_KINDS = {
  normal: 0,
  normalObject: 1,
  ao: 2,
  height: 3,
  position: 4,
  curvature: 5,
  edgeWear: 6,
  cavity: 7,
  ormh: 8,
  baseColor: 9,
  emissive: 10,
  materialId: 11,
  thickness: 12,
  opacity: 13,
} as const;

export type RustBakeMapKindName = keyof typeof RUST_BAKE_MAP_KINDS;

export interface RustBakeCorrespondCounters {
  readonly rayHits: number;
  readonly primary: number;
  readonly rescued: number;
  readonly extended: number;
  readonly nearest: number;
  readonly missed: number;
  readonly clipped: number;
  readonly coveredTexels: number;
}

const correspondLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports; handle: bigint }>((entry) => {
        entry.wasm.mk_bake_correspond_dispose(entry.handle);
      })
    : undefined;

interface BakeSlotInput {
  readonly baseColor: readonly [number, number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly emissive: readonly [number, number, number];
  readonly materialId?: readonly [number, number, number];
}

function packBakeSlots(slots: readonly BakeSlotInput[], stride: number): Float32Array {
  const slotArr = new Float32Array(slots.length * stride);
  for (const [i, slot] of slots.entries()) {
    const at = i * stride;
    slotArr.set(slot.baseColor, at);
    slotArr[at + 4] = slot.roughness;
    slotArr[at + 5] = slot.metallic;
    slotArr.set(slot.emissive, at + 6);
    if (stride === 12) slotArr.set(slot.materialId ?? [Number.NaN, 0, 0], at + 9);
  }
  return slotArr;
}

function collectEvaluatedImages(
  wasm: ModelingKernelWasmExports,
  outHPtr: number,
  maps: readonly RustBakeMapKindName[],
  width: number,
  height: number,
): Record<string, RustImageBuffer> {
  const handles = new BigUint64Array(wasm.memory.buffer, outHPtr, maps.length);
  const images: Record<string, RustImageBuffer> = {};
  for (let i = 0; i < maps.length; i++) {
    const mapName = maps[i];
    const handle = handles[i];
    if (mapName !== undefined && handle !== undefined) {
      images[mapName] = new RustImageBuffer(wasm, handle, width, height, 4);
    }
  }
  return images;
}

function readBakeEvaluationResult(
  wasm: ModelingKernelWasmExports,
  outHPtr: number,
  outRPtr: number,
  maps: readonly RustBakeMapKindName[],
  width: number,
  height: number,
) {
  const ranges = new Float32Array(wasm.memory.buffer, outRPtr, 9);
  const r = (idx: number, fallback: number) => ranges[idx] ?? fallback;
  return {
    images: collectEvaluatedImages(wasm, outHPtr, maps, width, height),
    curvatureRange: r(0, 1),
    heightRange: [r(1, -0.1), r(2, 0.1)] as const,
    positionBounds: {
      min: [r(3, 0), r(4, 0), r(5, 0)] as const,
      max: [r(6, 1), r(7, 1), r(8, 1)] as const,
    },
  };
}

function packBakeGroups(
  wasm: ModelingKernelWasmExports,
  gpPtr: number,
  groups: readonly {
    readonly offset: number;
    readonly maxRay: number;
    readonly diagonal: number;
    readonly dirMode?: number;
    readonly clipCheck?: boolean;
  }[],
): void {
  const gp = new Float64Array(wasm.memory.buffer, gpPtr, Math.max(1, groups.length) * 5);
  for (let g = 0; g < gp.length / 5; g++) {
    const gr = groups[g];
    if (gr === undefined) {
      gp.fill(0, g * 5, g * 5 + 5);
      continue;
    }
    gp[g * 5] = gr.offset;
    gp[g * 5 + 1] = gr.maxRay;
    gp[g * 5 + 2] = gr.diagonal;
    gp[g * 5 + 3] = gr.dirMode ?? 0;
    gp[g * 5 + 4] = gr.clipCheck !== false ? 1 : 0;
  }
}

export class RustBakeCorrespondence {
  private handle: bigint;
  private disposed = false;
  private readonly unregisterToken = {};

  constructor(
    private readonly wasm: ModelingKernelWasmExports,
    handle: bigint,
    public readonly width: number,
    public readonly height: number,
    public readonly counters: RustBakeCorrespondCounters,
  ) {
    this.handle = handle;
    correspondLeakRegistry?.register(this, { wasm, handle }, this.unregisterToken);
  }

  evaluate(options: {
    readonly maps: readonly RustBakeMapKindName[];
    readonly slots?: readonly BakeSlotInput[];
    readonly gutter?: number;
    readonly aoSamples?: number;
    readonly aoCone?: number;
    readonly aoDistance?: number;
    readonly thicknessRays?: number;
    readonly thicknessDistance?: number;
    readonly edgeWearRange?: readonly [number, number];
    readonly cavityRange?: readonly [number, number];
    readonly encoding?: {
      readonly heightRange: readonly [number, number];
      readonly positionBounds: {
        readonly min: readonly [number, number, number];
        readonly max: readonly [number, number, number];
      };
    };
    readonly aoBias?: number;
    readonly aoAttenuation?: 'linear' | 'none';
    readonly filter?: 'bspline' | 'none';
  }): KernelResult<{
    readonly images: Readonly<Record<string, RustImageBuffer>>;
    readonly curvatureRange: number;
    readonly heightRange: readonly [number, number];
    readonly positionBounds: {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    };
  }> {
    if (this.disposed) {
      return err(new KernelError('kernel-invalid-handle', 'correspond', 'handle is disposed'));
    }
    const { maps, slots = [], encoding } = options;
    const sampling =
      (options.filter === 'bspline' ? 1 : 0) | (options.aoAttenuation === 'linear' ? 2 : 0);
    if (sampling !== 0 && typeof this.wasm.mk_bake_correspond_eval_with_sampling !== 'function') {
      return err(
        new KernelError(
          'kernel-capability-unavailable',
          'sampling',
          'requires the bake sampling export',
        ),
      );
    }
    const extended =
      sampling !== 0 ||
      encoding !== undefined ||
      slots.some((slot) => slot.materialId !== undefined);
    const stride = extended ? 12 : 9;
    const mapsBytes = align4(maps.length);
    const slotsBytes = Math.max(4, slots.length * stride * 4);
    const outHBytes = align8(maps.length * 8 + 8);
    const base = align8(
      this.wasm.mk_scratch_ensure(mapsBytes + slotsBytes + outHBytes + (9 + 14) * 4 + 16),
    );
    writeScratch(
      Uint8Array,
      this.wasm,
      base,
      maps.map((m) => RUST_BAKE_MAP_KINDS[m]),
    );
    const slotsPtr = base + mapsBytes;
    writeScratch(Float32Array, this.wasm, slotsPtr, packBakeSlots(slots, stride));
    const outHPtr = align8(slotsPtr + slotsBytes);
    const outRPtr = outHPtr + outHBytes;
    const args = [
      this.handle,
      base,
      maps.length,
      slotsPtr,
      slots.length,
      options.gutter ?? 8,
      options.aoSamples ?? 16,
      options.aoCone ?? 0.0,
      options.aoDistance ?? 0.0,
      options.aoBias ?? 1e-4,
      outHPtr,
      outRPtr,
    ] as const;
    let st: number;
    if (extended) {
      const encodingPtr = outRPtr + 9 * 4;
      writeF32(this.wasm, encodingPtr, packBakeEncoding(options));
      st =
        sampling === 0
          ? this.wasm.mk_bake_correspond_eval_with_encoding(...args, encodingPtr)
          : this.wasm.mk_bake_correspond_eval_with_sampling(...args, encodingPtr, sampling);
    } else {
      st = this.wasm.mk_bake_correspond_eval(...args);
    }
    if (st !== 0) return err(readKernelError(this.wasm));
    return ok(readBakeEvaluationResult(this.wasm, outHPtr, outRPtr, maps, this.width, this.height));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    correspondLeakRegistry?.unregister(this.unregisterToken);
    this.wasm.mk_bake_correspond_dispose(this.handle);
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

export function bakeCorrespondRust(
  options: BakeGeometry & {
    readonly width: number;
    readonly height: number;
    readonly samplesPerAxis?: number;
    readonly baseTan: Float32Array;
    readonly baseUv: Float32Array;
    readonly baseTriGroup?: Int32Array;
    readonly baseTriIsland?: Int32Array;
    readonly detailNorm?: Float64Array;
    readonly detailTriGroup?: Int32Array;
    readonly detailTriSlot?: Int32Array;
    readonly detailFloater?: Uint8Array;
    readonly groups: readonly {
      readonly offset: number;
      readonly maxRay: number;
      readonly diagonal: number;
      readonly dirMode?: number;
      readonly clipCheck?: boolean;
    }[];
  },
): KernelResult<RustBakeCorrespondence> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const bv = options.basePos.length / 3;
  const bt = options.baseIdx.length / 3;
  const dv = options.detailPos.length / 3;
  const dt = options.detailIdx.length / 3;
  const ng = Math.max(1, options.groups.length);

  const groupsBytes = ng * 5 * 8;
  const staged = stageBakeGeometry(
    wasm,
    options,
    [
      ['baseTan', options.baseTan, Math.trunc(bv) * 4],
      ['baseUv', options.baseUv, Math.trunc(bv) * 2],
      ['baseTriGroup', options.baseTriGroup, Math.trunc(bt)],
      ['baseTriIsland', options.baseTriIsland, Math.trunc(bt)],
      ['detailNorm', options.detailNorm, Math.trunc(dv) * 3],
      ['detailTriGroup', options.detailTriGroup, Math.trunc(dt)],
      ['detailTriSlot', options.detailTriSlot, Math.trunc(dt)],
      ['detailFloater', options.detailFloater, Math.trunc(dt)],
    ],
    groupsBytes + 32,
  );
  if (!staged.ok) return staged;
  const { ptr, tail: gpPtr } = staged.value;
  packBakeGroups(wasm, gpPtr, options.groups);
  const outCntPtr = gpPtr + groupsBytes;

  const h = wasm.mk_bake_correspond(
    options.width,
    options.height,
    options.samplesPerAxis ?? 1,
    ptr(options.basePos),
    bv,
    ptr(options.baseNorm),
    ptr(options.baseTan),
    ptr(options.baseUv),
    ptr(options.baseIdx),
    bt,
    ptr(options.baseTriGroup),
    ptr(options.baseTriIsland),
    ptr(options.detailPos),
    dv,
    ptr(options.detailNorm),
    ptr(options.detailIdx),
    dt,
    ptr(options.detailTriGroup),
    ptr(options.detailTriSlot),
    ptr(options.detailFloater),
    options.groups.length,
    gpPtr,
    outCntPtr,
  );
  if (h === 0n) return err(readKernelError(wasm));
  const c = new Uint32Array(wasm.memory.buffer, outCntPtr, 8);
  const cnt = (idx: number) => c[idx] ?? 0;
  return ok(
    new RustBakeCorrespondence(wasm, h, options.width, options.height, {
      rayHits: cnt(0),
      primary: cnt(1),
      rescued: cnt(2),
      extended: cnt(3),
      nearest: cnt(4),
      missed: cnt(5),
      clipped: cnt(6),
      coveredTexels: cnt(7),
    }),
  );
}

// =========================================================================
// 2. EditMesh Extended Operators (Roles/Cleanup/Remesh/Voxel/Lowpoly/Cut/Deform/UV/Skin/Query)
// =========================================================================

export function packPreserveConstraints(c?: {
  readonly boundary?: boolean | 'pin';
  readonly sharp?: boolean | 'pin';
  readonly seam?: boolean | 'pin';
  readonly uvSeams?: boolean | 'pin';
  readonly material?: boolean | 'pin';
  readonly materials?: boolean | 'pin';
  readonly label?: boolean | 'pin';
  readonly labels?: boolean | 'pin';
}): number {
  const lv = (v: boolean | 'pin' | undefined) => (v === false ? 0 : v === 'pin' ? 2 : 1);
  return (
    lv(c?.boundary) |
    (lv(c?.sharp) << 2) |
    (lv(c?.uvSeams ?? c?.seam) << 4) |
    (lv(c?.materials ?? c?.material) << 6) |
    (lv(c?.labels ?? c?.label) << 8)
  );
}

function completedEdit(mesh: RustEditMesh, count: number): KernelResult<number> {
  mesh.syncAfterExternalWrite();
  return count >= 0 ? ok(count) : err(readKernelError(mesh.wasm));
}

export type ModelingIntent =
  | { readonly kind: 'role'; readonly role: 'form' | 'detail' | 'tool' }
  | { readonly kind: 'float' | 'seam'; readonly enabled: boolean }
  | { readonly kind: 'crease'; readonly sharpness: number };

export function editModelingIntent(flags: Uint8Array, edit: ModelingIntent): KernelResult<void> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  let kind: number;
  let value: number;
  switch (edit.kind) {
    case 'role':
      kind = 0;
      value = ['form', 'detail', 'tool'].indexOf(edit.role);
      break;
    case 'float':
    case 'seam':
      kind = edit.kind === 'float' ? 1 : 2;
      value = edit.enabled ? 1 : 0;
      break;
    case 'crease':
      kind = 3;
      value = typeof edit.sharpness === 'number' ? edit.sharpness : NaN;
      break;
  }
  const ptr = wasm.mk_scratch_ensure(Math.max(1, flags.length));
  const scratch = new Uint8Array(wasm.memory.buffer, ptr, flags.length);
  scratch.set(flags);
  if (wasm.mk_edit_intent(ptr, flags.length, kind, value) < 0) return err(readKernelError(wasm));
  flags.set(scratch);
  return ok(undefined);
}

export function rustExtMarkPartRole(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  role: 'form' | 'detail' | 'tool',
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const rid = role === 'detail' ? 1 : role === 'tool' ? 2 : 0;
  const r = wasm.mk_mesh_mark_part_role(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    rid,
  );
  return completedEdit(mesh, r);
}

export function rustExtMarkFloat(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  floating: boolean,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const r = wasm.mk_mesh_mark_float(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    floating ? 1 : 0,
  );
  return completedEdit(mesh, r);
}

export function rustExtMarkCrease(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  sharpness: number,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, edges);
  const r = wasm.mk_mesh_mark_crease(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    sharpness,
  );
  return completedEdit(mesh, r);
}

export function rustExtOrient(mesh: RustEditMesh, faces: ArrayLike<number>): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const r = wasm.mk_mesh_orient(mesh.rawHandle, selection.byteOffset, selection.length);
  return completedEdit(mesh, r);
}

export function rustExtOrientReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<{ flipped: number; openComponents: number }> {
  const wasm = mesh.wasm;
  const inputBytes = faces.length * 4;
  const ptr = align4(wasm.mk_scratch_ensure(inputBytes + 8));
  const output = ptr + inputBytes;
  writeI32(wasm, ptr, faces);
  const result = completedEdit(
    mesh,
    wasm.mk_mesh_orient_report(mesh.rawHandle, ptr, faces.length, output),
  );
  if (!result.ok) return result;
  const count = new Uint32Array(wasm.memory.buffer, output, 1);
  return ok({ flipped: result.value, openComponents: count[0] as number });
}

export function triangulatePolygonLoop(
  points: readonly (readonly [number, number, number])[],
): KernelResult<number[] | undefined> {
  if (points.length < 3) return ok(undefined);
  if (points.length === 3) return ok([0, 1, 2]);
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const inputBytes = points.length * 24;
  const outputBytes = (points.length - 2) * 12;
  const ptr = ((wasm.mk_scratch_ensure(inputBytes + outputBytes + 8) + 7) & ~7) >>> 0;
  const output = ptr + inputBytes;
  const xyz = new Float64Array(wasm.memory.buffer, ptr, points.length * 3);
  for (const [i, point] of points.entries()) xyz.set(point, i * 3);
  const written = wasm.mk_triangulate_loop(ptr, points.length, output);
  return ok(
    written === 0 ? undefined : Array.from(new Uint32Array(wasm.memory.buffer, output, written)),
  );
}

export function rustExtTriangulateReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<{ triangulated: number; triangles: number }> {
  const wasm = mesh.wasm;
  const inputBytes = faces.length * 4;
  const ptr = align4(wasm.mk_scratch_ensure(inputBytes + 12));
  const output = ptr + inputBytes;
  writeI32(wasm, ptr, faces);
  const result = completedEdit(
    mesh,
    wasm.mk_mesh_triangulate_report(mesh.rawHandle, ptr, faces.length, output),
  );
  const counts = new Int32Array(wasm.memory.buffer, output, 2);
  if (result.ok) return ok({ triangulated: counts[0] as number, triangles: result.value });
  const face = counts[1] as number;
  if (result.error.code !== 'kernel-degenerate' || face < 0) return result;
  const { code, field, reason } = result.error;
  return err(new KernelError(code, field, reason, { face }));
}

export function rustExtTriangulate(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const r = wasm.mk_mesh_triangulate(mesh.rawHandle, selection.byteOffset, selection.length);
  return completedEdit(mesh, r);
}

export function rustExtDissolve(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
): KernelResult<{ readonly dissolved: number; readonly merged: number }> {
  const wasm = mesh.wasm;
  const selected = stageInput(wasm, Int32Array, edges, 8);
  const base = selected.byteOffset - 8;
  const r = wasm.mk_mesh_dissolve(mesh.rawHandle, selected.byteOffset, selected.length, base);
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 2);
  return ok({ dissolved: out[0] ?? 0, merged: out[1] ?? 0 });
}

export function rustExtDissolveReport(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  tolerance: number,
): KernelResult<{
  readonly dissolvedEdges: number;
  readonly merged: number;
  readonly swept: number;
  readonly sweptSharp: number;
  readonly bent: number;
}> {
  const wasm = mesh.wasm;
  const base = wasm.mk_scratch_ensure(20 + Math.max(4, edges.length * 4));
  writeI32(wasm, base + 20, edges);
  const r = wasm.mk_mesh_dissolve_report(mesh.rawHandle, base + 20, edges.length, tolerance, base);
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 5);
  return ok({
    dissolvedEdges: out[0] ?? 0,
    merged: out[1] ?? 0,
    swept: out[2] ?? 0,
    sweptSharp: out[3] ?? 0,
    bent: out[4] ?? 0,
  });
}

export function rustExtSplitEdges(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, edges);
  const r = wasm.mk_mesh_split_edges(mesh.rawHandle, selection.byteOffset, selection.length);
  return completedEdit(mesh, r);
}

export function rustExtSplitEdgesReport(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
): KernelResult<{ readonly splitVertices: number; readonly joinedEdges: number }> {
  const wasm = mesh.wasm;
  const base = wasm.mk_scratch_ensure(8 + Math.max(4, edges.length * 4));
  writeI32(wasm, base + 8, edges);
  const r = wasm.mk_mesh_split_edges_report(mesh.rawHandle, base + 8, edges.length, base);
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 2);
  return ok({ splitVertices: out[0] ?? 0, joinedEdges: out[1] ?? 0 });
}

export function rustExtWeldReport(
  mesh: RustEditMesh,
  distance: number,
  maxSites = 32,
): KernelResult<{
  readonly merged: number;
  readonly collapsed: number;
  readonly sites: readonly {
    readonly at: readonly [number, number, number];
    readonly deviation: number;
  }[];
}> {
  const wasm = mesh.wasm;
  const base = align8(wasm.mk_scratch_ensure(16 + maxSites * 32 + 8));
  const sitesPtr = base + 16;
  const r = wasm.mk_mesh_weld_report(mesh.rawHandle, distance, base, sitesPtr, maxSites);
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const counts = new Uint32Array(wasm.memory.buffer, base, 3);
  const merged = counts[0] ?? 0;
  const collapsed = counts[1] ?? 0;
  const siteCount = counts[2] ?? 0;
  const raw = new Float64Array(wasm.memory.buffer, sitesPtr, siteCount * 4);
  const sites: { readonly at: readonly [number, number, number]; readonly deviation: number }[] =
    [];
  for (let i = 0; i < siteCount; i++) {
    sites.push({
      at: [raw[i * 4] ?? 0, raw[i * 4 + 1] ?? 0, raw[i * 4 + 2] ?? 0],
      deviation: raw[i * 4 + 3] ?? 0,
    });
  }
  return ok({ merged, collapsed, sites });
}

export function rustExtCleanupPlanar(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  tolerance: number,
): KernelResult<{ readonly mergedGroups: number; readonly removedVertices: number }> {
  const wasm = mesh.wasm;
  const selected = stageInput(wasm, Int32Array, faces, 8);
  const base = selected.byteOffset - 8;
  const r = wasm.mk_mesh_cleanup_planar(
    mesh.rawHandle,
    selected.byteOffset,
    selected.length,
    tolerance,
    base,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 2);
  return ok({ mergedGroups: out[0] ?? 0, removedVertices: out[1] ?? 0 });
}

export function rustExtCleanupQuads(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  maxAngleDeg = 15,
  maxPlanarity = 0.02,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const r = wasm.mk_mesh_cleanup_quads(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    maxAngleDeg,
    maxPlanarity,
  );
  return completedEdit(mesh, r);
}

export function rustExtCleanupSlivers(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  width: number,
  tolerance: number,
): KernelResult<{ readonly removed: number; readonly kept: number }> {
  const wasm = mesh.wasm;
  const selected = stageInput(wasm, Int32Array, faces, 8);
  const base = selected.byteOffset - 8;
  const r = wasm.mk_mesh_cleanup_slivers(
    mesh.rawHandle,
    selected.byteOffset,
    selected.length,
    width,
    tolerance,
    base,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 2);
  return ok({ removed: out[0] ?? 0, kept: out[1] ?? 0 });
}

export function rustExtResolveTJunctions(
  mesh: RustEditMesh,
  distance: number,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const r = wasm.mk_mesh_resolve_t_junctions(mesh.rawHandle, distance);
  return completedEdit(mesh, r);
}

export interface RustCleanupQuadsReport {
  readonly paired: number;
  readonly quads: number;
  readonly triangles: number;
  readonly polygons: number;
  readonly quadAreaRatio: number;
  readonly planarityP99: number;
  readonly regularValence: number;
  readonly highValence: number;
}

export function rustExtCleanupQuadsReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  maxAngleDeg = 15,
  maxPlanarity = 0.02,
): KernelResult<RustCleanupQuadsReport> {
  const wasm = mesh.wasm;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const outFBytes = align8(3 * 8);
  const outIBytes = align8(5 * 4);
  const base = align8(wasm.mk_scratch_ensure(fBytes + outFBytes + outIBytes + 24));
  writeI32(wasm, base, faces);
  const outFPtr = base + fBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_cleanup_quads_report(
    mesh.rawHandle,
    base,
    faces.length,
    maxAngleDeg,
    maxPlanarity,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, 3);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 5);
  return ok({
    paired: iv[0] ?? 0,
    quads: iv[1] ?? 0,
    triangles: iv[2] ?? 0,
    polygons: iv[3] ?? 0,
    highValence: iv[4] ?? 0,
    quadAreaRatio: f[0] ?? 0,
    planarityP99: f[1] ?? 0,
    regularValence: f[2] ?? 1,
  });
}

export interface RustRepairSite {
  readonly at: readonly [number, number, number];
  readonly deviation: number;
}

export interface RustCleanupSliversReport {
  readonly found: number;
  readonly changed: number;
  readonly keptCount: number;
  readonly keptFaces: readonly number[];
  readonly keptAt: readonly (readonly [number, number, number])[];
  readonly sites: readonly RustRepairSite[];
}

export function rustExtCleanupSliversReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  width: number,
  tolerance = 1e-5,
): KernelResult<RustCleanupSliversReport> {
  const MAX_SITES = 32;
  const wasm = mesh.wasm;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const outFBytes = align8(MAX_SITES * 7 * 8);
  const outIBytes = align8((5 + MAX_SITES) * 4);
  const base = align8(wasm.mk_scratch_ensure(fBytes + outFBytes + outIBytes + 24));
  writeI32(wasm, base, faces);
  const outFPtr = base + fBytes;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_cleanup_slivers_report(
    mesh.rawHandle,
    base,
    faces.length,
    width,
    tolerance,
    outFPtr,
    outIPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, MAX_SITES * 7);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 5 + MAX_SITES);
  const siteCount = Math.min(MAX_SITES, iv[3] ?? 0);
  const keptLen = Math.min(MAX_SITES, iv[4] ?? 0);
  const sites: RustRepairSite[] = [];
  for (let i = 0; i < siteCount; i++) {
    sites.push({
      at: [f[i * 4] ?? 0, f[i * 4 + 1] ?? 0, f[i * 4 + 2] ?? 0],
      deviation: f[i * 4 + 3] ?? 0,
    });
  }
  const keptFaces: number[] = [];
  const keptAt: [number, number, number][] = [];
  const keptBase = MAX_SITES * 4;
  for (let i = 0; i < keptLen; i++) {
    keptFaces.push(iv[5 + i] ?? 0);
    keptAt.push([
      f[keptBase + i * 3] ?? 0,
      f[keptBase + i * 3 + 1] ?? 0,
      f[keptBase + i * 3 + 2] ?? 0,
    ]);
  }
  return ok({
    found: iv[0] ?? 0,
    changed: iv[1] ?? 0,
    keptCount: iv[2] ?? 0,
    keptFaces,
    keptAt,
    sites,
  });
}

export interface RustResolveTJunctionsReport {
  readonly changed: number;
  readonly boundaryEdges: number;
  readonly sites: readonly RustRepairSite[];
}

export function rustExtResolveTJunctionsReport(
  mesh: RustEditMesh,
  distance: number,
): KernelResult<RustResolveTJunctionsReport> {
  const MAX_SITES = 32;
  const wasm = mesh.wasm;
  const outFBytes = align8(MAX_SITES * 4 * 8);
  const outIBytes = align8(3 * 4);
  const base = align8(wasm.mk_scratch_ensure(outFBytes + outIBytes + 24));
  const outFPtr = base;
  const outIPtr = outFPtr + outFBytes;
  const r = wasm.mk_mesh_resolve_t_junctions_report(mesh.rawHandle, distance, outFPtr, outIPtr);
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, MAX_SITES * 4);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 3);
  const siteCount = Math.min(MAX_SITES, iv[2] ?? 0);
  const sites: RustRepairSite[] = [];
  for (let i = 0; i < siteCount; i++) {
    sites.push({
      at: [f[i * 4] ?? 0, f[i * 4 + 1] ?? 0, f[i * 4 + 2] ?? 0],
      deviation: f[i * 4 + 3] ?? 0,
    });
  }
  return ok({
    changed: iv[0] ?? 0,
    boundaryEdges: iv[1] ?? 0,
    sites,
  });
}

export function rustExtSimplify(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly targetFaces?: number;
    readonly maxError?: number;
    readonly constraintBits?: number;
    readonly silhouetteEyes?: readonly (readonly [number, number, number])[];
    readonly silhouetteWeight?: number;
  },
): KernelResult<{ readonly triangles: number; readonly maxError: number }> {
  const wasm = mesh.wasm;
  const eyes = options.silhouetteEyes ?? [];
  const eBytes = Math.max(8, eyes.length * 24);
  const selection = stageInput(wasm, Int32Array, faces, 0, eBytes + 16);
  const ePtr = align8(selection.byteOffset + Math.max(4, selection.byteLength));
  const coords = new Float64Array(wasm.memory.buffer, ePtr, eyes.length * 3);
  for (const [i, eye] of eyes.entries()) coords.set(eye, i * 3);
  const outErrPtr = ePtr + eBytes;
  const tris = wasm.mk_mesh_simplify(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    options.targetFaces ?? -1,
    options.maxError ?? -1,
    options.constraintBits ?? packPreserveConstraints(),
    eyes.length > 0 ? ePtr : 0,
    eyes.length,
    options.silhouetteWeight ?? 0,
    outErrPtr,
  );
  mesh.syncAfterExternalWrite();
  if (tris < 0) return err(readKernelError(wasm));
  const errArr = new Float64Array(wasm.memory.buffer, outErrPtr, 1);
  return ok({ triangles: tris, maxError: errArr[0] ?? 0 });
}

export function rustExtRemesh(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly targetEdgeLength: number;
    readonly iterations?: number;
    readonly smoothWeight?: number;
    readonly constraintBits?: number;
  },
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const r = wasm.mk_mesh_remesh(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    options.targetEdgeLength,
    options.iterations ?? 5,
    options.smoothWeight ?? 0.5,
    options.constraintBits ?? packPreserveConstraints(),
  );
  return completedEdit(mesh, r);
}

export function rustExtLowpoly(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly targetFaces: number;
    readonly hardAngle?: number;
    readonly maxError?: number;
    readonly rolesFormOnly?: boolean;
    readonly autoUv?: boolean;
    readonly uvResolution?: number;
    readonly uvPadding?: number;
    readonly preserveGroups?: boolean;
    readonly groupPrefix?: string;
    readonly tolerance?: number;
  },
): KernelResult<{
  readonly triangles: number;
  readonly quads: number;
  readonly components: number;
  readonly charts: number;
  readonly usedVoxelFallback: boolean;
}> {
  const wasm = mesh.wasm;
  const pref = textEncoder.encode(options.groupPrefix ?? 'part_');
  const pBytes = align4(Math.max(4, pref.byteLength));
  const selection = stageInput(wasm, Int32Array, faces, 0, pBytes + 32);
  const pPtr = selection.byteOffset + Math.max(4, selection.byteLength);
  writeScratch(Uint8Array, wasm, pPtr, pref);
  const outPtr = pPtr + pBytes;
  const r = wasm.mk_mesh_lowpoly(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    options.targetFaces,
    options.hardAngle ?? 40,
    options.maxError ?? -1,
    options.rolesFormOnly ? 1 : 0,
    options.autoUv !== false ? 1 : 0,
    options.uvResolution ?? 512,
    options.uvPadding ?? 4,
    options.preserveGroups !== false ? 1 : 0,
    pPtr,
    pref.byteLength,
    options.tolerance ?? 1e-5,
    outPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, outPtr, 5);
  return ok({
    triangles: out[0] ?? 0,
    quads: out[1] ?? 0,
    components: out[2] ?? 0,
    charts: out[3] ?? 0,
    usedVoxelFallback: (out[4] ?? 0) !== 0,
  });
}

export interface RustVoxelFieldReport {
  readonly bytes: Uint8Array;
  readonly parts: number;
  readonly insideSamples: number;
  readonly dims: readonly [number, number, number];
  readonly workSpent: number;
}

export function rustExtVoxelBuildField(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly voxelSize: number;
    readonly band: number;
    readonly sign: 'winding' | 'parity';
    readonly isUnion: boolean;
    readonly radius: number;
    readonly margin: number;
    readonly workBudget: number;
  },
): KernelResult<RustVoxelFieldReport> {
  const wasm = mesh.wasm;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const outFBytes = align8(8);
  const outIBytes = align8(5 * 4);
  const base = align8(wasm.mk_scratch_ensure(fBytes + outFBytes + outIBytes + 24));
  writeI32(wasm, base, faces);
  const outFPtr = base + fBytes;
  const outIPtr = outFPtr + outFBytes;
  const st = wasm.mk_voxel_build_field(
    mesh.rawHandle,
    base,
    faces.length,
    options.voxelSize,
    options.band,
    options.sign === 'parity' ? 1 : 0,
    options.isUnion ? 1 : 0,
    options.radius,
    options.margin,
    options.workBudget,
    outFPtr,
    outIPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, 1);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 5);
  const blobPtr = wasm.mk_last_blob_ptr();
  const blobLen = wasm.mk_last_blob_len();
  const bytes = new Uint8Array(wasm.memory.buffer, blobPtr, blobLen).slice();
  return ok({
    bytes,
    parts: iv[0] ?? 1,
    insideSamples: iv[1] ?? 0,
    dims: [iv[2] ?? 0, iv[3] ?? 0, iv[4] ?? 0],
    workSpent: f[0] ?? 0,
  });
}

export interface RustVoxelSurfaceReport {
  readonly sourceFaces: Int32Array;
  readonly features: number;
  readonly volume: number;
  readonly workSpent: number;
}

export function rustExtVoxelSurfaceNets(
  fxsdBytes: Uint8Array,
  outMesh: RustEditMesh,
  options: {
    readonly sourceMesh?: RustEditMesh;
    readonly sourceFaces?: ArrayLike<number>;
    readonly iso: number;
    readonly smooth: number;
    readonly sharp: boolean;
    readonly workBudget: number;
  },
): KernelResult<RustVoxelSurfaceReport> {
  const wasm = outMesh.wasm;
  const srcFaces = options.sourceFaces ?? [];
  const fxsdBytesAligned = align8(Math.max(8, fxsdBytes.byteLength));
  const sfBytes = align8(Math.max(4, srcFaces.length * 4));
  const outFBytes = align8(2 * 8);
  const outIBytes = align8(4);
  const base = align8(
    wasm.mk_scratch_ensure(fxsdBytesAligned + sfBytes + outFBytes + outIBytes + 32),
  );
  let cursor = base;
  const fxsdPtr = cursor;
  writeU8(wasm, fxsdPtr, fxsdBytes);
  cursor += fxsdBytesAligned;
  const sfPtr = cursor;
  if (srcFaces.length > 0) writeI32(wasm, sfPtr, srcFaces);
  cursor += sfBytes;
  const outFPtr = cursor;
  cursor += outFBytes;
  const outIPtr = cursor;
  const st = wasm.mk_voxel_surface_nets(
    fxsdPtr,
    fxsdBytes.byteLength,
    options.sourceMesh !== undefined ? options.sourceMesh.rawHandle : 0n,
    srcFaces.length > 0 ? sfPtr : 0,
    srcFaces.length,
    outMesh.rawHandle,
    options.iso,
    options.smooth,
    options.sharp ? 1 : 0,
    options.workBudget,
    outFPtr,
    outIPtr,
  );
  outMesh.syncAfterExternalWrite();
  if (st !== 0) return err(readKernelError(wasm));
  const f = new Float64Array(wasm.memory.buffer, outFPtr, 2);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 1);
  const i32Ptr = wasm.mk_last_i32s_ptr();
  const i32Len = wasm.mk_last_i32s_len();
  const sourceFaces = new Int32Array(wasm.memory.buffer, i32Ptr, i32Len).slice();
  return ok({
    sourceFaces,
    features: iv[0] ?? 0,
    volume: f[0] ?? 0,
    workSpent: f[1] ?? 0,
  });
}

export function rustExtShell(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  thickness: number,
  direction: 'in' | 'out' | 'both' = 'in',
  attr: { readonly label?: number; readonly material?: number; readonly tag?: number } = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces);
  const d = direction === 'out' ? 1 : direction === 'both' ? 0 : -1;
  const r = wasm.mk_mesh_shell(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    thickness,
    d,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtDeformBend(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  axis: number,
  toward: number,
  angleDeg: number,
  range?: readonly [number, number],
  origin?: readonly [number, number, number],
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, verts);
  const r = wasm.mk_mesh_bend(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    axis,
    toward,
    angleDeg,
    range !== undefined ? 1 : 0,
    range?.[0] ?? 0,
    range?.[1] ?? 0,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
  );
  return completedEdit(mesh, r);
}

export function rustExtDeformTwist(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  axis: number,
  angleDeg: number,
  range?: readonly [number, number],
  origin?: readonly [number, number, number],
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, verts);
  const r = wasm.mk_mesh_twist(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    axis,
    angleDeg,
    range !== undefined ? 1 : 0,
    range?.[0] ?? 0,
    range?.[1] ?? 0,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
  );
  return completedEdit(mesh, r);
}

export function rustExtUvOverlaps(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  channel = 'uv0',
): KernelResult<readonly [number, number][]> {
  const wasm = mesh.wasm;
  const cid = CHANNEL_IDS[channel] ?? 0;
  const selection = stageInput(wasm, Int32Array, faces);
  const count = wasm.mk_mesh_uv_overlaps(
    mesh.rawHandle,
    selection.byteOffset,
    selection.length,
    cid,
  );
  if (count < 0) return err(readKernelError(wasm));
  const outPtr = wasm.mk_scratch_ensure(count * 8);
  const view = new Int32Array(wasm.memory.buffer, outPtr, count * 2);
  const pairs: [number, number][] = [];
  for (let i = 0; i < count; i++) pairs.push([view[i * 2] ?? 0, view[i * 2 + 1] ?? 0]);
  return ok(pairs);
}

export function rustExtSkinBind(
  mesh: RustEditMesh,
  bones: readonly {
    readonly root: readonly [number, number, number];
    readonly tips: readonly (readonly [number, number, number])[];
  }[],
  falloff = 4.0,
  gridRes = 24,
): KernelResult<{ readonly joints: Uint16Array; readonly weights: Float32Array }> {
  const wasm = mesh.wasm;
  const vhw = mesh.counts().vertexHighWater;
  const totalTips = bones.reduce((s, b) => s + b.tips.length, 0);
  const rootsBytes = bones.length * 24;
  const tipsBytes = align8(Math.max(8, totalTips * 24));
  const tcBytes = align8(Math.max(8, bones.length * 4));
  const ojBytes = align8(Math.max(8, vhw * 4 * 2));
  const owBytes = Math.max(8, vhw * 4 * 4);
  const base = align8(
    wasm.mk_scratch_ensure(rootsBytes + tipsBytes + tcBytes + ojBytes + owBytes + 16),
  );
  const rootsPtr = base;
  const tipsPtr = rootsPtr + rootsBytes;
  const tcPtr = tipsPtr + tipsBytes;
  const ojPtr = tcPtr + tcBytes;
  const owPtr = ojPtr + ojBytes;

  const flatRoots: number[] = [];
  const flatTips: number[] = [];
  const tc: number[] = [];
  for (const b of bones) {
    flatRoots.push(b.root[0], b.root[1], b.root[2]);
    tc.push(b.tips.length);
    for (const t of b.tips) flatTips.push(t[0], t[1], t[2]);
  }
  writeScratch(Float64Array, wasm, rootsPtr, flatRoots);
  writeScratch(Float64Array, wasm, tipsPtr, flatTips);
  writeScratch(Uint32Array, wasm, tcPtr, tc);

  const st = wasm.mk_mesh_skin_bind(
    mesh.rawHandle,
    rootsPtr,
    tipsPtr,
    tcPtr,
    bones.length,
    falloff,
    gridRes,
    ojPtr,
    owPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  return ok({
    joints: new Uint16Array(wasm.memory.buffer, ojPtr, vhw * 4).slice(),
    weights: new Float32Array(wasm.memory.buffer, owPtr, vhw * 4).slice(),
  });
}

export interface RustSkinBindReport {
  readonly joints: Uint16Array;
  readonly weights: Float32Array;
  readonly vertices: number;
  readonly cells: number;
  readonly domainCells: number;
  readonly cellSize: number;
  readonly unreached: number;
  readonly meanInfluences: number;
  readonly maxInfluences: number;
  readonly pruned: number;
  readonly unreachedVerts: readonly number[];
  readonly unreachedPos: readonly (readonly [number, number, number])[];
}

function readSkinBindReport(
  wasm: ModelingKernelWasmExports,
  ojPtr: number,
  owPtr: number,
  outFPtr: number,
  outIPtr: number,
  vc: number,
  maxLoc: number,
): RustSkinBindReport {
  const f = new Float64Array(wasm.memory.buffer, outFPtr, 2 + maxLoc * 3);
  const iv = new Int32Array(wasm.memory.buffer, outIPtr, 7 + maxLoc);
  const outVc = iv[0] ?? vc;
  const unreachedLen = Math.min(maxLoc, iv[6] ?? 0);
  return {
    joints: new Uint16Array(wasm.memory.buffer, ojPtr, outVc * 4).slice(),
    weights: new Float32Array(wasm.memory.buffer, owPtr, outVc * 4).slice(),
    vertices: outVc,
    cells: iv[1] ?? 0,
    domainCells: iv[2] ?? 0,
    cellSize: f[0] ?? 0,
    unreached: iv[3] ?? 0,
    meanInfluences: f[1] ?? 0,
    maxInfluences: iv[4] ?? 0,
    pruned: iv[5] ?? 0,
    unreachedVerts: readI32Slice(iv, 7, unreachedLen),
    unreachedPos: readF64Tuples3(f, 2, unreachedLen),
  };
}

export function rustExtSkinBindReport(
  mesh: RustEditMesh,
  bones: readonly {
    readonly root: readonly [number, number, number];
    readonly tips: readonly (readonly [number, number, number])[];
  }[],
  options: {
    readonly pins?: readonly number[];
    readonly resolution: number;
    readonly stiffness: number;
    readonly smoothing: number;
    readonly smoothingStrength: number;
    readonly maxInfluences: number;
    readonly prune: number;
    readonly workBudget: number;
  },
): KernelResult<RustSkinBindReport> {
  const MAX_LOC = 32;
  const wasm = mesh.wasm;
  const vc = mesh.counts().vertexCount;
  const totalTips = bones.reduce((s, b) => s + b.tips.length, 0);
  const pins = options.pins ?? [];
  const pinPairs = Math.floor(pins.length / 2);
  const rootsBytes = align8(Math.max(8, bones.length * 24));
  const tipsBytes = align8(Math.max(8, totalTips * 24));
  const tcBytes = align8(Math.max(8, bones.length * 4));
  const pinsBytes = align8(Math.max(8, pins.length * 4));
  const ojBytes = align8(Math.max(8, vc * 4 * 2));
  const owBytes = align8(Math.max(8, vc * 4 * 4));
  const outFBytes = align8((2 + MAX_LOC * 3) * 8);
  const outIBytes = align8((7 + MAX_LOC) * 4);
  const base = align8(
    wasm.mk_scratch_ensure(
      rootsBytes + tipsBytes + tcBytes + pinsBytes + ojBytes + owBytes + outFBytes + outIBytes + 32,
    ),
  );
  let cursor = base;
  const rootsPtr = cursor;
  cursor += rootsBytes;
  const tipsPtr = cursor;
  cursor += tipsBytes;
  const tcPtr = cursor;
  cursor += tcBytes;
  const pinsPtr = cursor;
  cursor += pinsBytes;
  const ojPtr = cursor;
  cursor += ojBytes;
  const owPtr = cursor;
  cursor += owBytes;
  const outFPtr = cursor;
  cursor += outFBytes;
  const outIPtr = cursor;

  const flatRoots: number[] = [];
  const flatTips: number[] = [];
  const tc: number[] = [];
  for (const b of bones) {
    flatRoots.push(b.root[0], b.root[1], b.root[2]);
    tc.push(b.tips.length);
    for (const t of b.tips) flatTips.push(t[0], t[1], t[2]);
  }
  writeF64(wasm, rootsPtr, flatRoots);
  if (flatTips.length > 0) writeF64(wasm, tipsPtr, flatTips);
  writeU32(wasm, tcPtr, tc);
  if (pins.length > 0) writeI32(wasm, pinsPtr, pins);

  const st = wasm.mk_mesh_skin_bind_report(
    mesh.rawHandle,
    rootsPtr,
    tipsPtr,
    tcPtr,
    bones.length,
    pinPairs > 0 ? pinsPtr : 0,
    pinPairs,
    options.resolution,
    options.stiffness,
    options.smoothing,
    options.smoothingStrength,
    options.maxInfluences,
    options.prune,
    options.workBudget,
    ojPtr,
    owPtr,
    outFPtr,
    outIPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  return ok(readSkinBindReport(wasm, ojPtr, owPtr, outFPtr, outIPtr, vc, MAX_LOC));
}

export function rustExtQuality(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<{
  readonly vertices: number;
  readonly faces: number;
  readonly boundaryEdges: number;
  readonly nonManifoldEdges: number;
  readonly degenerateFaces: number;
  readonly minEdge: number;
  readonly maxEdge: number;
  readonly maxAspect: number;
}> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, faces, 0, 72, 8);
  const outPtr = align8(selection.byteOffset + Math.max(8, selection.byteLength));
  const st = wasm.mk_mesh_quality(mesh.rawHandle, selection.byteOffset, selection.length, outPtr);
  if (st !== 0) return err(readKernelError(wasm));
  const q = new Float64Array(wasm.memory.buffer, outPtr, 8);
  return ok({
    vertices: q[0] ?? 0,
    faces: q[1] ?? 0,
    boundaryEdges: q[2] ?? 0,
    nonManifoldEdges: q[3] ?? 0,
    degenerateFaces: q[4] ?? 0,
    minEdge: q[5] ?? 0,
    maxEdge: q[6] ?? 0,
    maxAspect: q[7] ?? 0,
  });
}

export interface RustAttrInput {
  readonly label?: number;
  readonly material?: number;
  readonly tag?: number;
}

function runIndexOp(
  mesh: RustEditMesh,
  indices: ArrayLike<number>,
  invoke: (wasm: ModelingKernelWasmExports, ptr: number, len: number) => number,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const selection = stageInput(wasm, Int32Array, indices, 0, 4);
  const r = invoke(wasm, selection.byteOffset, selection.length);
  return completedEdit(mesh, r);
}

export function rustExtCleanupTiling(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  maxAspect = 4,
  maxError = 0.01,
  iterations = 2,
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_cleanup_tiling(mesh.rawHandle, ptr, len, maxAspect, maxError, iterations),
  );
}

export function rustExtVoxelRemesh(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly mode: 'fill' | 'offset';
    readonly distance?: number;
    readonly voxelSize: number;
    readonly band?: number;
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  },
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_voxel_remesh(
      mesh.rawHandle,
      ptr,
      len,
      options.mode === 'offset' ? 1 : 0,
      options.distance ?? 0,
      options.voxelSize,
      options.band ?? 3,
      options.label ?? 0,
      options.material ?? 0,
      options.tag ?? -1,
    ),
  );
}

export function rustExtDuplicate(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  attr: RustAttrInput = {},
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_duplicate(mesh.rawHandle, ptr, len, attr.label ?? 0, attr.tag ?? -1),
  );
}

export function rustExtDisconnect(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_disconnect(mesh.rawHandle, ptr, len),
  );
}

export function rustExtBridge(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  segments = 1,
  attr: RustAttrInput = {},
): KernelResult<number> {
  return runIndexOp(mesh, edges, (wasm, ptr, len) =>
    wasm.mk_mesh_bridge(
      mesh.rawHandle,
      ptr,
      len,
      segments,
      attr.label ?? 0,
      attr.material ?? 0,
      attr.tag ?? -1,
    ),
  );
}

export function rustExtLoopCut(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  cuts = 1,
): KernelResult<number> {
  return runIndexOp(mesh, edges, (wasm, ptr, len) =>
    wasm.mk_mesh_loop_cut(mesh.rawHandle, ptr, len, cuts),
  );
}

export function rustExtLoopCutReport(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  cuts: number,
): KernelResult<{ rings: number; crossed: number }> {
  const wasm = mesh.wasm;
  const inputBytes = edges.length * 4;
  const ptr = align4(wasm.mk_scratch_ensure(inputBytes + 12));
  const output = ptr + inputBytes;
  writeI32(wasm, ptr, edges);
  const result = completedEdit(
    mesh,
    wasm.mk_mesh_loop_cut_report(mesh.rawHandle, ptr, edges.length, cuts, output),
  );
  const counts = new Uint32Array(wasm.memory.buffer, output, 2);
  if (result.ok) return ok({ rings: counts[0] as number, crossed: counts[1] as number });
  const { code, field, reason } = result.error;
  if (field !== 'loopCut') return result;
  const diagnostic = counts[0] as number;
  if (code === 'kernel-precondition')
    return err(new KernelError(code, field, reason, { face: diagnostic }));
  if (code === 'kernel-op-no-effect')
    return err(new KernelError(code, field, reason, { rings: diagnostic }));
  return result;
}

export function rustExtProjectUv(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: KernelUvProjection,
  tolerance: number,
): KernelResult<number> {
  const [mode, axis] = projectionCodes(options);
  return runIndexOp(mesh, faces, (wasm, ptr, count) =>
    wasm.mk_mesh_uv_project_report(
      mesh.rawHandle,
      ptr,
      count,
      mode,
      axis,
      options.scale,
      options.channel === 'uv1' ? 1 : 0,
      tolerance,
    ),
  );
}

export function rustExtPlaneCut(
  mesh: RustEditMesh,
  point: readonly [number, number, number],
  normal: readonly [number, number, number],
  options: {
    readonly positiveOnly?: boolean;
    readonly fillHolesCap?: boolean;
    readonly tolerance?: number;
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  } = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const r = wasm.mk_mesh_plane_cut(
    mesh.rawHandle,
    point[0],
    point[1],
    point[2],
    normal[0],
    normal[1],
    normal[2],
    options.positiveOnly ? 1 : 0,
    options.fillHolesCap ? 1 : 0,
    options.tolerance ?? 1e-5,
    options.label ?? 0,
    options.material ?? 0,
    options.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

function writePolygonPoints(
  wasm: ModelingKernelWasmExports,
  points: readonly (readonly [number, number])[],
): number {
  const ptr = align8(wasm.mk_scratch_ensure(Math.max(16, points.length * 16) + 8));
  const xy = new Float64Array(wasm.memory.buffer, ptr, points.length * 2);
  let offset = 0;
  for (const point of points) {
    xy[offset++] = point[0] ?? 0;
    xy[offset++] = point[1] ?? 0;
  }
  return ptr;
}

export function rustExtHole(
  mesh: RustEditMesh,
  face: number,
  centers: readonly (readonly [number, number])[],
  diameter: number,
  depth: number,
  segments = 16,
  attr: RustAttrInput = {},
  tolerance = 1e-5,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const ptr = writePolygonPoints(wasm, centers);
  const r = wasm.mk_mesh_hole(
    mesh.rawHandle,
    face,
    ptr,
    centers.length,
    diameter,
    depth,
    segments,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
    tolerance,
  );
  return completedEdit(mesh, r);
}

export function rustExtPolygon(
  mesh: RustEditMesh,
  points: readonly (readonly [number, number])[],
  flip = false,
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const ptr = writePolygonPoints(wasm, points);
  const r = wasm.mk_mesh_polygon(
    mesh.rawHandle,
    ptr,
    points.length,
    flip ? 1 : 0,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtPolygon3(
  mesh: RustEditMesh,
  points: readonly (readonly [number, number, number])[],
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const ptr = align8(wasm.mk_scratch_ensure(Math.max(24, points.length * 24) + 8));
  const coordinates = new Float64Array(wasm.memory.buffer, ptr, points.length * 3);
  for (const [i, [x, y, z]] of points.entries()) {
    coordinates[i * 3] = x;
    coordinates[i * 3 + 1] = y;
    coordinates[i * 3 + 2] = z;
  }
  const r = wasm.mk_mesh_polygon3(
    mesh.rawHandle,
    ptr,
    points.length,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtRevolveSurface(
  mesh: RustEditMesh,
  points: readonly (readonly [number, number])[],
  options: {
    readonly segments: number;
    readonly angle?: number;
    readonly startAngle?: number;
    readonly metricUv?: boolean;
    readonly rotateYToZ?: boolean;
    readonly faceRole?: boolean;
    readonly center?: readonly [number, number, number];
  },
  attr: RustAttrInput = {},
): KernelResult<{ readonly side: number; readonly bottom: number; readonly top: number }> {
  const wasm = mesh.wasm;
  const base = align8(wasm.mk_scratch_ensure(16 + Math.max(16, points.length * 16) + 8));
  const ptsPtr = base + 16;
  const f64 = new Float64Array(wasm.memory.buffer, ptsPtr, points.length * 2);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number];
    f64[i * 2] = p[0];
    f64[i * 2 + 1] = p[1];
  }
  const flags =
    (options.metricUv ? 1 : 0) | (options.rotateYToZ ? 2 : 0) | (options.faceRole ? 4 : 0);
  const [cx, cy, cz] = options.center ?? [0, 0, 0];
  const r = wasm.mk_mesh_revolve_surface(
    mesh.rawHandle,
    ptsPtr,
    points.length,
    options.segments,
    options.angle ?? 360,
    options.startAngle ?? 0,
    flags,
    cx,
    cy,
    cz,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
    base,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 3);
  return ok({ side: out[0] ?? 0, bottom: out[1] ?? 0, top: out[2] ?? 0 });
}

export function rustExtExtrudePolygonFull(
  mesh: RustEditMesh,
  points: readonly (readonly [number, number])[],
  loopLens: readonly number[],
  caps: readonly (readonly number[])[],
  options: {
    readonly depth: number;
    readonly steps?: number;
    readonly metricUv?: boolean;
  },
  attr: RustAttrInput = {},
): KernelResult<{
  readonly side: number;
  readonly hole: number;
  readonly top: number;
  readonly bottom: number;
}> {
  const wasm = mesh.wasm;
  let totalCapIdx = 0;
  for (const cap of caps) totalCapIdx += cap.length;
  const ptsBytes = Math.max(16, points.length * 16);
  const loopsBytes = Math.max(4, loopLens.length * 4);
  const capLensBytes = Math.max(4, caps.length * 4);
  const capIdxBytes = Math.max(4, totalCapIdx * 4);
  const base = align8(
    wasm.mk_scratch_ensure(16 + ptsBytes + loopsBytes + capLensBytes + capIdxBytes + 16),
  );
  const ptsPtr = base + 16;
  const loopsPtr = ptsPtr + ptsBytes;
  const capLensPtr = loopsPtr + loopsBytes;
  const capIdxPtr = capLensPtr + capLensBytes;
  const f64 = new Float64Array(wasm.memory.buffer, ptsPtr, points.length * 2);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number];
    f64[i * 2] = p[0];
    f64[i * 2 + 1] = p[1];
  }
  const loopsView = new Int32Array(wasm.memory.buffer, loopsPtr, loopLens.length);
  for (let i = 0; i < loopLens.length; i++) loopsView[i] = loopLens[i] ?? 0;
  const capLensView = new Int32Array(wasm.memory.buffer, capLensPtr, caps.length);
  const capIdxView = new Int32Array(wasm.memory.buffer, capIdxPtr, totalCapIdx);
  let off = 0;
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i] as readonly number[];
    capLensView[i] = cap.length;
    for (let j = 0; j < cap.length; j++) capIdxView[off++] = cap[j] ?? 0;
  }
  const r = wasm.mk_mesh_extrude_polygon_full(
    mesh.rawHandle,
    ptsPtr,
    points.length,
    loopsPtr,
    loopLens.length,
    capLensPtr,
    caps.length,
    capIdxPtr,
    totalCapIdx,
    options.depth,
    options.steps ?? 1,
    options.metricUv ? 1 : 0,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
    base,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 4);
  return ok({
    side: out[0] ?? 0,
    hole: out[1] ?? 0,
    top: out[2] ?? 0,
    bottom: out[3] ?? 0,
  });
}

export function rustExtCone(
  mesh: RustEditMesh,
  radius: number,
  height: number,
  radialSegments = 16,
  openEnded = false,
  center: readonly [number, number, number] = [0, 0, 0],
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const r = wasm.mk_mesh_cone(
    mesh.rawHandle,
    radius,
    height,
    radialSegments,
    openEnded ? 1 : 0,
    center[0],
    center[1],
    center[2],
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtExtrudePolygon(
  mesh: RustEditMesh,
  points: readonly (readonly [number, number])[],
  depth: number,
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const ptr = writePolygonPoints(wasm, points);
  const r = wasm.mk_mesh_extrude_polygon(
    mesh.rawHandle,
    ptr,
    points.length,
    depth,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtLoft(
  mesh: RustEditMesh,
  sections: readonly (readonly (readonly [number, number, number])[])[],
  capped = true,
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const flatPts: number[] = [];
  const lens: number[] = [];
  for (const ring of sections) {
    lens.push(ring.length);
    for (const p of ring) flatPts.push(p[0], p[1], p[2]);
  }
  const pBytes = align8(Math.max(8, flatPts.length * 8));
  const lBytes = Math.max(4, lens.length * 4);
  const pPtr = align8(wasm.mk_scratch_ensure(pBytes + lBytes + 8));
  const lPtr = pPtr + pBytes;
  writeScratch(Float64Array, wasm, pPtr, flatPts);
  writeScratch(Uint32Array, wasm, lPtr, lens);
  const r = wasm.mk_mesh_loft(
    mesh.rawHandle,
    pPtr,
    lPtr,
    sections.length,
    capped ? 1 : 0,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export interface RustTubePlan {
  readonly rows: readonly (readonly (readonly [number, number, number])[])[];
  readonly closed: boolean;
  readonly caps: boolean;
  readonly u: readonly number[];
  readonly v: readonly number[];
  readonly sharpColumn: (span: number, column: number) => boolean;
  readonly sharpRows: readonly boolean[];
  readonly capUv: (row: number, column: number) => readonly [number, number];
}

/** Bulk-emit validated authoring rows in the editable mesh. */
export function rustBuildTube(
  mesh: RustEditMesh,
  plan: RustTubePlan,
  tolerance: number,
  attr: RustAttrInput,
): KernelResult<number> {
  const { rows, closed, caps, u, v } = plan;
  const columns = u.length - 1;
  const spans = v.length - 1;
  const dataCount = rows.length * columns * 3 + u.length + v.length + (caps ? columns * 4 : 0);
  const flagCount = spans * columns + rows.length;
  const wasm = mesh.wasm;
  const dataPtr = align8(wasm.mk_scratch_ensure(dataCount * 8 + flagCount + 8));
  const flagsPtr = dataPtr + dataCount * 8;
  const data = new Float64Array(wasm.memory.buffer, dataPtr, dataCount);
  let offset = 0;
  for (const row of rows) {
    for (const point of row) {
      data.set(point, offset);
      offset += 3;
    }
  }
  data.set(u, offset);
  offset += u.length;
  data.set(v, offset);
  offset += v.length;
  if (caps) {
    for (const row of [0, rows.length - 1]) {
      for (let col = 0; col < columns; col++) {
        data.set(plan.capUv(row, col), offset);
        offset += 2;
      }
    }
  }
  const flags = new Uint8Array(wasm.memory.buffer, flagsPtr, flagCount);
  for (let span = 0; span < spans; span++) {
    for (let col = 0; col < columns; col++) {
      flags[span * columns + col] = Number(plan.sharpColumn(span, col));
    }
  }
  for (let row = 0; row < rows.length; row++)
    flags[spans * columns + row] = Number(plan.sharpRows[row]);
  return completedEdit(
    mesh,
    wasm.mk_mesh_build_tube(
      mesh.rawHandle,
      dataPtr,
      flagsPtr,
      rows.length,
      columns,
      Number(closed),
      Number(caps),
      tolerance,
      attr.label ?? 0,
      attr.material ?? 0,
      attr.tag ?? -1,
    ),
  );
}

export function rustExtPipeNetwork(
  mesh: RustEditMesh,
  nodes: readonly (readonly [number, number, number])[],
  edges: readonly (readonly [number, number])[],
  radius: number,
  segments = 8,
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const flatNodes: number[] = [];
  for (const n of nodes) flatNodes.push(n[0], n[1], n[2]);
  const flatEdges: number[] = [];
  for (const e of edges) flatEdges.push(e[0], e[1]);
  const nBytes = align8(Math.max(8, flatNodes.length * 8));
  const eBytes = Math.max(8, flatEdges.length * 4);
  const nPtr = align8(wasm.mk_scratch_ensure(nBytes + eBytes + 8));
  const ePtr = nPtr + nBytes;
  writeScratch(Float64Array, wasm, nPtr, flatNodes);
  writeScratch(Uint32Array, wasm, ePtr, flatEdges);
  const r = wasm.mk_mesh_pipe_network(
    mesh.rawHandle,
    nPtr,
    nodes.length,
    ePtr,
    edges.length,
    radius,
    segments,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtLift(
  mesh: RustEditMesh,
  positions: Float32Array | ArrayLike<number>,
  indices: Uint32Array | ArrayLike<number>,
  uvs: Float32Array | ArrayLike<number> | undefined,
  creaseAngleDeg = 40,
  attr: RustAttrInput = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const vertCount = Math.floor(positions.length / 3);
  const pBytes = align4(Math.max(4, vertCount * 3 * 4));
  const iBytes = align4(Math.max(4, indices.length * 4));
  const uBytes = uvs ? align4(Math.max(4, vertCount * 2 * 4)) : 0;
  const pPtr = align4(wasm.mk_scratch_ensure(pBytes + iBytes + uBytes + 8));
  const iPtr = pPtr + pBytes;
  const uPtr = uvs ? iPtr + iBytes : 0;
  writeScratch(Float32Array, wasm, pPtr, positions);
  writeScratch(Uint32Array, wasm, iPtr, indices);
  if (uvs) writeScratch(Float32Array, wasm, uPtr, uvs);
  const r = wasm.mk_mesh_lift(
    mesh.rawHandle,
    pPtr,
    vertCount,
    iPtr,
    indices.length,
    uPtr,
    creaseAngleDeg,
    attr.label ?? 0,
    attr.material ?? 0,
    attr.tag ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtLattice(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  counts: readonly [number, number, number],
  offsets: readonly {
    readonly index: readonly [number, number, number];
    readonly offset: readonly [number, number, number];
  }[],
): KernelResult<number> {
  const wasm = mesh.wasm;
  const flatIdx: number[] = [];
  const flatVec: number[] = [];
  for (const o of offsets) {
    flatIdx.push(o.index[0], o.index[1], o.index[2]);
    flatVec.push(o.offset[0], o.offset[1], o.offset[2]);
  }
  const vecBytes = align8(Math.max(8, flatVec.length * 8));
  const idxBytes = align4(Math.max(4, flatIdx.length * 4));
  const vBytes = align4(Math.max(4, verts.length * 4));
  const vecPtr = align8(wasm.mk_scratch_ensure(vecBytes + idxBytes + vBytes + 8));
  const idxPtr = vecPtr + vecBytes;
  const vPtr = idxPtr + idxBytes;
  writeScratch(Float64Array, wasm, vecPtr, flatVec);
  writeScratch(Uint32Array, wasm, idxPtr, flatIdx);
  writeScratch(Int32Array, wasm, vPtr, verts);
  const r = wasm.mk_mesh_lattice(
    mesh.rawHandle,
    vPtr,
    verts.length,
    counts[0],
    counts[1],
    counts[2],
    idxPtr,
    vecPtr,
    offsets.length,
  );
  return completedEdit(mesh, r);
}

export function rustExtApplyDraft(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  planePoint: readonly [number, number, number],
  planeNormal: readonly [number, number, number],
  angleDeg: number,
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_apply_draft(
      mesh.rawHandle,
      ptr,
      len,
      planePoint[0],
      planePoint[1],
      planePoint[2],
      planeNormal[0],
      planeNormal[1],
      planeNormal[2],
      angleDeg,
    ),
  );
}

export interface KernelFalloffSpec {
  readonly radius: number;
  readonly curve: 'smooth' | 'linear' | 'sharp' | 'constant';
  readonly distance: 'euclidean' | 'connected';
}

export interface KernelDeformReport {
  readonly movedVertices: number;
  readonly touchedFaces: number;
  readonly maxDisplacement: number;
  readonly maxAt: readonly [number, number, number];
  readonly closed: boolean;
  readonly volumeBefore: number;
  readonly volumeAfter: number;
  readonly invertedFaces: readonly number[];
  readonly collapsedFaces: readonly number[];
  readonly foldedFaces: readonly number[];
  readonly flaggedAt: readonly (readonly [number, number, number])[];
}

export interface KernelSoftTransformReport {
  readonly deform: KernelDeformReport;
  readonly weighted: number;
  readonly mirrored: number;
  readonly unmatchedCount: number;
  readonly unmatchedVertices: readonly number[];
  readonly unmatchedAt: readonly (readonly [number, number, number])[];
}

export interface KernelSpherizeReport {
  readonly deform: KernelDeformReport;
  readonly center: readonly [number, number, number];
  readonly radii: readonly [number, number, number];
  readonly weighted: number;
}

export type KernelWeightedTransform =
  | { readonly kind: 'translate'; readonly offset: readonly [number, number, number] }
  | {
      readonly kind: 'scale';
      readonly factor: readonly [number, number, number];
      readonly pivot: readonly [number, number, number];
    }
  | {
      readonly kind: 'rotate';
      readonly axis: 'x' | 'y' | 'z';
      readonly degrees: number;
      readonly pivot: readonly [number, number, number];
    };

function encodeFalloff(falloff: KernelFalloffSpec | undefined): [number, number, number, number] {
  if (falloff === undefined) return [0, 0, 0, 0];
  const curve =
    falloff.curve === 'smooth'
      ? 0
      : falloff.curve === 'linear'
        ? 1
        : falloff.curve === 'sharp'
          ? 2
          : 3;
  const dist = falloff.distance === 'connected' ? 1 : 0;
  return [1, falloff.radius, curve, dist];
}

function encodeTransform(
  t: KernelWeightedTransform,
): [number, number, number, number, number, number, number] {
  if (t.kind === 'translate') {
    return [0, t.offset[0], t.offset[1], t.offset[2], 0, 0, 0];
  }
  if (t.kind === 'scale') {
    return [1, t.factor[0], t.factor[1], t.factor[2], t.pivot[0], t.pivot[1], t.pivot[2]];
  }
  const axis = t.axis === 'x' ? 0 : t.axis === 'y' ? 1 : 2;
  return [2, axis, t.degrees, 0, t.pivot[0], t.pivot[1], t.pivot[2]];
}

export function readDeformReport(f64s: Float64Array, i32s: Int32Array): KernelDeformReport {
  return {
    movedVertices: i32s[0] ?? 0,
    touchedFaces: i32s[1] ?? 0,
    maxDisplacement: f64s[0] ?? 0,
    maxAt: [f64s[1] ?? 0, f64s[2] ?? 0, f64s[3] ?? 0],
    closed: (i32s[2] ?? 0) !== 0,
    volumeBefore: f64s[4] ?? 0,
    volumeAfter: f64s[5] ?? 0,
    invertedFaces: readI32Slice(i32s, 11, i32s[3] ?? 0),
    collapsedFaces: readI32Slice(i32s, 43, i32s[4] ?? 0),
    foldedFaces: readI32Slice(i32s, 75, i32s[5] ?? 0),
    flaggedAt: readF64Tuples3(f64s, 12, i32s[6] ?? 0),
  };
}

export function rustExtTransformVerts(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  transform: KernelWeightedTransform,
): KernelResult<number> {
  const [kind, p0, p1, p2, px, py, pz] = encodeTransform(transform);
  return runIndexOp(mesh, verts, (wasm, ptr, len) =>
    wasm.mk_mesh_transform_verts(mesh.rawHandle, ptr, len, kind, p0, p1, p2, px, py, pz),
  );
}

export function rustExtSoftTransform(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  transform: KernelWeightedTransform,
  falloff: KernelFalloffSpec | undefined,
  symmetryX: boolean,
  tolerance: number,
): KernelResult<KernelSoftTransformReport> {
  const wasm = mesh.wasm;
  const f64Bytes = 204 * 8;
  const i32Bytes = align8(139 * 4);
  const vBytes = Math.max(4, verts.length * 4);
  const base = align8(wasm.mk_scratch_ensure(f64Bytes + i32Bytes + vBytes + 16));
  const f64Ptr = base;
  const i32Ptr = f64Ptr + f64Bytes;
  const vPtr = i32Ptr + i32Bytes;
  writeI32(wasm, vPtr, verts);
  const [kind, p0, p1, p2, px, py, pz] = encodeTransform(transform);
  const [hasFalloff, radius, curve, dist] = encodeFalloff(falloff);
  const r = wasm.mk_mesh_soft_transform(
    mesh.rawHandle,
    vPtr,
    verts.length,
    kind,
    p0,
    p1,
    p2,
    px,
    py,
    pz,
    hasFalloff,
    radius,
    curve,
    dist,
    symmetryX ? 1 : 0,
    tolerance,
    f64Ptr,
    i32Ptr,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const f64s = new Float64Array(wasm.memory.buffer, f64Ptr, 204);
  const i32s = new Int32Array(wasm.memory.buffer, i32Ptr, 139);
  const deform = readDeformReport(f64s, i32s);
  const unmatchedLen = i32s[10] ?? 0;
  const unmatchedVertices: number[] = [];
  const unmatchedAt: (readonly [number, number, number])[] = [];
  for (let i = 0; i < unmatchedLen; i++) {
    unmatchedVertices.push(i32s[107 + i] ?? 0);
    unmatchedAt.push([
      f64s[108 + i * 3] ?? 0,
      f64s[108 + i * 3 + 1] ?? 0,
      f64s[108 + i * 3 + 2] ?? 0,
    ]);
  }
  return ok({
    deform,
    weighted: i32s[7] ?? 0,
    mirrored: i32s[8] ?? 0,
    unmatchedCount: i32s[9] ?? 0,
    unmatchedVertices,
    unmatchedAt,
  });
}

export function rustExtSpherizeFull(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  options: {
    readonly factor: number;
    readonly center?: readonly [number, number, number];
    readonly radii?: readonly [number, number, number];
    readonly falloff?: KernelFalloffSpec;
  },
  tolerance: number,
): KernelResult<KernelSpherizeReport> {
  const wasm = mesh.wasm;
  const f64Bytes = 204 * 8;
  const i32Bytes = align8(139 * 4);
  const vBytes = Math.max(4, verts.length * 4);
  const base = align8(wasm.mk_scratch_ensure(f64Bytes + i32Bytes + vBytes + 16));
  const f64Ptr = base;
  const i32Ptr = f64Ptr + f64Bytes;
  const vPtr = i32Ptr + i32Bytes;
  writeI32(wasm, vPtr, verts);
  const [hasFalloff, radius, curve, dist] = encodeFalloff(options.falloff);
  const r = wasm.mk_mesh_spherize_full(
    mesh.rawHandle,
    vPtr,
    verts.length,
    options.factor,
    options.center !== undefined ? 1 : 0,
    options.center?.[0] ?? 0,
    options.center?.[1] ?? 0,
    options.center?.[2] ?? 0,
    options.radii !== undefined ? 1 : 0,
    options.radii?.[0] ?? 0,
    options.radii?.[1] ?? 0,
    options.radii?.[2] ?? 0,
    hasFalloff,
    radius,
    curve,
    dist,
    tolerance,
    f64Ptr,
    i32Ptr,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const f64s = new Float64Array(wasm.memory.buffer, f64Ptr, 204);
  const i32s = new Int32Array(wasm.memory.buffer, i32Ptr, 139);
  return ok({
    deform: readDeformReport(f64s, i32s),
    center: [f64s[6] ?? 0, f64s[7] ?? 0, f64s[8] ?? 0],
    radii: [f64s[9] ?? 0, f64s[10] ?? 0, f64s[11] ?? 0],
    weighted: i32s[7] ?? 0,
  });
}

export function rustExtFillHolesReport(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  options: {
    readonly material?: number;
    readonly tolerance: number;
    readonly label?: number;
    readonly tag?: number;
  },
  maxSites = 32,
): KernelResult<{
  readonly caps: number;
  readonly largestLoop: number;
  readonly nonplanar: number;
  readonly sites: readonly {
    readonly at: readonly [number, number, number];
    readonly deviation: number;
  }[];
}> {
  const wasm = mesh.wasm;
  const headerBytes = 16;
  const sitesBytes = maxSites * 32;
  const edgesBytes = Math.max(4, edges.length * 4);
  const base = align8(wasm.mk_scratch_ensure(headerBytes + sitesBytes + edgesBytes + 16));
  const sitesPtr = base + headerBytes;
  const edgesPtr = sitesPtr + sitesBytes;
  writeI32(wasm, edgesPtr, edges);
  const r = wasm.mk_mesh_fill_holes_report(
    mesh.rawHandle,
    edgesPtr,
    edges.length,
    options.material ?? -1,
    options.tolerance,
    options.label ?? 0,
    options.tag ?? -1,
    base,
    sitesPtr,
    maxSites,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const counts = new Uint32Array(wasm.memory.buffer, base, 4);
  const siteCount = counts[3] ?? 0;
  const raw = new Float64Array(wasm.memory.buffer, sitesPtr, siteCount * 4);
  const sites: { readonly at: readonly [number, number, number]; readonly deviation: number }[] =
    [];
  for (let i = 0; i < siteCount; i++) {
    sites.push({
      at: [raw[i * 4] ?? 0, raw[i * 4 + 1] ?? 0, raw[i * 4 + 2] ?? 0],
      deviation: raw[i * 4 + 3] ?? 0,
    });
  }
  return ok({
    caps: counts[0] ?? 0,
    largestLoop: counts[1] ?? 0,
    nonplanar: counts[2] ?? 0,
    sites,
  });
}

export function rustExtBridgeReport(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  options: {
    readonly segments?: number;
    readonly material?: number;
    readonly label?: number;
    readonly tag?: number;
  } = {},
): KernelResult<{
  readonly side: number;
  readonly beforeCount: number;
  readonly targetCount: number;
  readonly inserted: number;
}> {
  const wasm = mesh.wasm;
  const base = wasm.mk_scratch_ensure(20 + Math.max(4, edges.length * 4));
  writeI32(wasm, base + 20, edges);
  const r = wasm.mk_mesh_bridge_report(
    mesh.rawHandle,
    base + 20,
    edges.length,
    options.segments ?? 1,
    options.material ?? -1,
    options.label ?? 0,
    options.tag ?? -1,
    base,
  );
  mesh.syncAfterExternalWrite();
  const out = new Int32Array(wasm.memory.buffer, base, 5);
  if (r !== 0) {
    const failure = readKernelError(wasm);
    const loops = out[4] ?? 0;
    return err(
      failure.code === 'kernel-precondition' && failure.field === 'loops'
        ? new KernelError(failure.code, failure.field, failure.reason, { loops })
        : failure,
    );
  }
  return ok({
    side: out[0] ?? 0,
    beforeCount: out[1] ?? 0,
    targetCount: out[2] ?? 0,
    inserted: out[3] ?? 0,
  });
}

export function rustExtPlaneCutReport(
  mesh: RustEditMesh,
  point: readonly [number, number, number],
  normal: readonly [number, number, number],
  options: {
    readonly positiveOnly: boolean;
    readonly fillHolesCap: boolean;
    readonly tolerance: number;
    readonly label?: number;
    readonly material?: number;
    readonly tag?: number;
  },
): KernelResult<{
  readonly splitEdges: number;
  readonly splitFaces: number;
  readonly removed: number;
  readonly caps: number;
  readonly nonplanarCaps: number;
}> {
  const wasm = mesh.wasm;
  const base = wasm.mk_scratch_ensure(20);
  const r = wasm.mk_mesh_plane_cut_report(
    mesh.rawHandle,
    point[0],
    point[1],
    point[2],
    normal[0],
    normal[1],
    normal[2],
    options.positiveOnly ? 1 : 0,
    options.fillHolesCap ? 1 : 0,
    options.tolerance,
    options.label ?? 0,
    options.material ?? -1,
    options.tag ?? -1,
    base,
  );
  mesh.syncAfterExternalWrite();
  if (r !== 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, base, 5);
  return ok({
    splitEdges: out[0] ?? 0,
    splitFaces: out[1] ?? 0,
    removed: out[2] ?? 0,
    caps: out[3] ?? 0,
    nonplanarCaps: out[4] ?? 0,
  });
}

export function rustExtSpherize(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  factor: number,
  radius = -1,
  center?: readonly [number, number, number],
): KernelResult<number> {
  return runIndexOp(mesh, verts, (wasm, ptr, len) =>
    wasm.mk_mesh_spherize(
      mesh.rawHandle,
      ptr,
      len,
      factor,
      radius,
      center !== undefined ? 1 : 0,
      center?.[0] ?? 0,
      center?.[1] ?? 0,
      center?.[2] ?? 0,
    ),
  );
}

export function rustExtCurveDeform(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  path: readonly (readonly [number, number, number])[],
  axis = 2,
  origin?: readonly [number, number, number],
): KernelResult<number> {
  const wasm = mesh.wasm;
  const flatPath: number[] = [];
  for (const p of path) flatPath.push(p[0], p[1], p[2]);
  const pBytes = align8(Math.max(8, flatPath.length * 8));
  const vBytes = align4(Math.max(4, verts.length * 4));
  const pPtr = align8(wasm.mk_scratch_ensure(pBytes + vBytes + 8));
  const vPtr = pPtr + pBytes;
  writeScratch(Float64Array, wasm, pPtr, flatPath);
  writeScratch(Int32Array, wasm, vPtr, verts);
  const r = wasm.mk_mesh_curve_deform(
    mesh.rawHandle,
    vPtr,
    verts.length,
    pPtr,
    path.length,
    axis,
    origin !== undefined ? 1 : 0,
    origin?.[0] ?? 0,
    origin?.[1] ?? 0,
    origin?.[2] ?? 0,
  );
  return completedEdit(mesh, r);
}

export function rustExtSmooth(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  lambda = 0.5,
  mu = -0.53,
  iterations = 1,
  pinBoundary = false,
  pinSharp = false,
): KernelResult<number> {
  return runIndexOp(mesh, verts, (wasm, ptr, len) =>
    wasm.mk_mesh_smooth(
      mesh.rawHandle,
      ptr,
      len,
      lambda,
      mu,
      iterations,
      pinBoundary ? 1 : 0,
      pinSharp ? 1 : 0,
    ),
  );
}

export function rustExtImplicitSmooth(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  lambda = 0.5,
  iterations = 1,
  pins: ArrayLike<number> = [],
  pinBoundary = false,
  pinSharp = false,
  preserveVolume = false,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const vBytes = align4(Math.max(4, verts.length * 4));
  const pBytes = align4(Math.max(4, pins.length * 4));
  const vPtr = align4(wasm.mk_scratch_ensure(vBytes + pBytes + 8));
  const pPtr = vPtr + vBytes;
  writeScratch(Int32Array, wasm, vPtr, verts);
  writeScratch(Int32Array, wasm, pPtr, pins);
  const r = wasm.mk_mesh_implicit_smooth(
    mesh.rawHandle,
    vPtr,
    verts.length,
    lambda,
    iterations,
    pPtr,
    pins.length,
    pinBoundary ? 1 : 0,
    pinSharp ? 1 : 0,
    preserveVolume ? 1 : 0,
  );
  return completedEdit(mesh, r);
}

export function rustExtArap(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  constraints: readonly {
    readonly vertex: number;
    readonly position: readonly [number, number, number];
  }[],
  iterations = 8,
): KernelResult<number> {
  const wasm = mesh.wasm;
  const cIds: number[] = [];
  const cPos: number[] = [];
  for (const c of constraints) {
    cIds.push(c.vertex);
    cPos.push(c.position[0], c.position[1], c.position[2]);
  }
  const posBytes = align8(Math.max(8, cPos.length * 8));
  const idBytes = align4(Math.max(4, cIds.length * 4));
  const vBytes = align4(Math.max(4, verts.length * 4));
  const posPtr = align8(wasm.mk_scratch_ensure(posBytes + idBytes + vBytes + 8));
  const idPtr = posPtr + posBytes;
  const vPtr = idPtr + idBytes;
  writeScratch(Float64Array, wasm, posPtr, cPos);
  writeScratch(Int32Array, wasm, idPtr, cIds);
  writeScratch(Int32Array, wasm, vPtr, verts);
  const r = wasm.mk_mesh_arap(
    mesh.rawHandle,
    vPtr,
    verts.length,
    idPtr,
    posPtr,
    constraints.length,
    iterations,
  );
  return completedEdit(mesh, r);
}

export function rustExtShrinkwrap(
  mesh: RustEditMesh,
  verts: ArrayLike<number>,
  targetPositions: Float64Array | ArrayLike<number>,
  targetIndices: Uint32Array | ArrayLike<number>,
  options: {
    readonly direction?: readonly [number, number, number];
    readonly offset?: number;
    readonly maxDistance?: number;
  } = {},
): KernelResult<number> {
  const wasm = mesh.wasm;
  const targetVertCount = Math.floor(targetPositions.length / 3);
  const targetTriCount = Math.floor(targetIndices.length / 3);
  const tpBytes = align8(Math.max(8, targetVertCount * 3 * 8));
  const tiBytes = align4(Math.max(4, targetTriCount * 3 * 4));
  const vBytes = align4(Math.max(4, verts.length * 4));
  const tpPtr = align8(wasm.mk_scratch_ensure(tpBytes + tiBytes + vBytes + 8));
  const tiPtr = tpPtr + tpBytes;
  const vPtr = tiPtr + tiBytes;
  writeScratch(Float64Array, wasm, tpPtr, targetPositions);
  writeScratch(Uint32Array, wasm, tiPtr, targetIndices);
  writeScratch(Int32Array, wasm, vPtr, verts);
  const r = wasm.mk_mesh_shrinkwrap(
    mesh.rawHandle,
    vPtr,
    verts.length,
    tpPtr,
    targetVertCount,
    tiPtr,
    targetTriCount,
    options.direction !== undefined ? 1 : 0,
    options.direction?.[0] ?? 0,
    options.direction?.[1] ?? 0,
    options.direction?.[2] ?? 0,
    options.offset ?? 0,
    options.maxDistance ?? -1,
  );
  return completedEdit(mesh, r);
}

export function rustExtUvPlanSeams(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  maxAngleDeg = 45,
  respectSharp = true,
): KernelResult<number> {
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_uv_plan_seams(mesh.rawHandle, ptr, len, maxAngleDeg, respectSharp ? 1 : 0),
  );
}

export function rustExtUvStraighten(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  channel = 'uv0',
  maxAngleDeg = 35,
): KernelResult<number> {
  const cid = CHANNEL_IDS[channel] ?? 0;
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_uv_straighten(mesh.rawHandle, ptr, len, cid, maxAngleDeg),
  );
}

export function rustExtUvLightmap(
  mesh: RustEditMesh,
  resolution = 512,
  paddingTexels = 4,
  channel = 'uv1',
): KernelResult<number> {
  const wasm = mesh.wasm;
  const cid = CHANNEL_IDS[channel] ?? 1;
  const r = wasm.mk_mesh_uv_lightmap(mesh.rawHandle, resolution, paddingTexels, cid);
  return completedEdit(mesh, r);
}

export function rustExtUvTrim(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  uRange: readonly [number, number],
  vRange: readonly [number, number],
  tileU = true,
  channel = 'uv0',
): KernelResult<number> {
  const cid = CHANNEL_IDS[channel] ?? 0;
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_uv_trim(
      mesh.rawHandle,
      ptr,
      len,
      uRange[0],
      uRange[1],
      vRange[0],
      vRange[1],
      tileU ? 1 : 0,
      cid,
    ),
  );
}

export function rustExtUvSwatch(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  uRange: readonly [number, number],
  vRange: readonly [number, number],
  channel = 'uv0',
): KernelResult<number> {
  const cid = CHANNEL_IDS[channel] ?? 0;
  return runIndexOp(mesh, faces, (wasm, ptr, len) =>
    wasm.mk_mesh_uv_swatch(
      mesh.rawHandle,
      ptr,
      len,
      uRange[0],
      uRange[1],
      vRange[0],
      vRange[1],
      cid,
    ),
  );
}

export function rustExtHausdorff(
  meshA: RustEditMesh,
  facesA: ArrayLike<number>,
  meshB: RustEditMesh,
  facesB: ArrayLike<number>,
): KernelResult<{ readonly max: number; readonly mean: number }> {
  const wasm = meshA.wasm;
  if (meshB.wasm !== wasm) {
    return err(
      new KernelError(
        'kernel-invalid-handle',
        'meshB',
        'meshes belong to different WASM instances',
      ),
    );
  }
  const aBytes = align4(Math.max(4, facesA.length * 4));
  const bBytes = align4(Math.max(4, facesB.length * 4));
  const outPtr = align8(wasm.mk_scratch_ensure(16 + aBytes + bBytes + 8));
  const aPtr = outPtr + 16;
  const bPtr = aPtr + aBytes;
  writeScratch(Int32Array, wasm, aPtr, facesA);
  writeScratch(Int32Array, wasm, bPtr, facesB);
  const st = wasm.mk_mesh_hausdorff(
    meshA.rawHandle,
    aPtr,
    facesA.length,
    meshB.rawHandle,
    bPtr,
    facesB.length,
    outPtr,
  );
  if (st !== 0) return err(readKernelError(wasm));
  const out = new Float64Array(wasm.memory.buffer, outPtr, 2);
  return ok({ max: out[0] ?? 0, mean: out[1] ?? 0 });
}

export function rustExtLiveCorrespondCount(): number {
  return getModelingKernelWasm()?.mk_live_correspondences() ?? 0;
}

export interface RustLiftAssetReport {
  readonly faces: number;
  readonly sharpEdges: number;
  readonly vertices: number;
  readonly splitVertices: number;
  readonly detached: number;
  readonly collapsed: number;
}

function stageLiftChannels(
  wasm: ModelingKernelWasmExports,
  channels: readonly { readonly channelId: number; readonly data: Float32Array }[],
  chanDataFloats: number,
  cursor: number,
  kindBytes: number,
): { kindsPtr: number; dataPtr: number } {
  const kindsPtr = channels.length > 0 ? cursor : 0;
  if (channels.length > 0) {
    const view = new Uint8Array(wasm.memory.buffer, kindsPtr, channels.length);
    for (let i = 0; i < channels.length; i++) view[i] = channels[i]?.channelId ?? 0;
  }
  const dataPtr = chanDataFloats > 0 ? cursor + kindBytes : 0;
  if (chanDataFloats > 0) {
    let off = 0;
    const dst = new Float32Array(wasm.memory.buffer, dataPtr, chanDataFloats);
    for (const c of channels) {
      dst.set(c.data, off);
      off += c.data.length;
    }
  }
  return { kindsPtr, dataPtr };
}

export function rustExtLiftAsset(
  mesh: RustEditMesh,
  positions: Float32Array,
  triIndices: Uint32Array,
  triMaterials: Int32Array,
  normals: Float32Array | undefined,
  channels: readonly { readonly channelId: number; readonly data: Float32Array }[],
  attr?: { readonly label?: number; readonly tag?: number },
): KernelResult<RustLiftAssetReport> {
  const wasm = mesh.wasm;
  const vertCount = positions.length / 3;
  const triCount = triMaterials.length;
  let chanDataFloats = 0;
  for (const c of channels) chanDataFloats += c.data.length;
  const posBytes = align4(Math.max(4, positions.byteLength));
  const idxBytes = align4(Math.max(4, triIndices.byteLength));
  const matBytes = align4(Math.max(4, triMaterials.byteLength));
  const normBytes = normals !== undefined ? align4(Math.max(4, normals.byteLength)) : 0;
  const kindBytes = align4(Math.max(4, channels.length));
  const dataBytes = align4(Math.max(4, chanDataFloats * 4));
  const outBytes = 24;
  const base = wasm.mk_scratch_ensure(
    posBytes + idxBytes + matBytes + normBytes + kindBytes + dataBytes + outBytes + 16,
  );
  let cursor = base;
  const posPtr = cursor;
  writeF32(wasm, posPtr, positions);
  cursor += posBytes;
  const idxPtr = cursor;
  new Uint32Array(wasm.memory.buffer, idxPtr, triIndices.length).set(triIndices);
  cursor += idxBytes;
  const matPtr = cursor;
  writeI32(wasm, matPtr, triMaterials);
  cursor += matBytes;
  const normPtr = normals !== undefined ? cursor : 0;
  if (normals !== undefined) {
    writeF32(wasm, normPtr, normals);
    cursor += normBytes;
  }
  const { kindsPtr, dataPtr } = stageLiftChannels(
    wasm,
    channels,
    chanDataFloats,
    cursor,
    kindBytes,
  );
  const outPtr = cursor + kindBytes + dataBytes;

  const r = wasm.mk_mesh_lift_asset(
    mesh.rawHandle,
    posPtr,
    vertCount,
    idxPtr,
    matPtr,
    triCount,
    normPtr,
    kindsPtr,
    channels.length,
    dataPtr,
    chanDataFloats,
    attr?.label ?? 0,
    attr?.tag ?? -1,
    outPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, outPtr, 6);
  return ok({
    faces: out[0] ?? 0,
    sharpEdges: out[1] ?? 0,
    vertices: out[2] ?? 0,
    splitVertices: out[3] ?? 0,
    detached: out[4] ?? 0,
    collapsed: out[5] ?? 0,
  });
}

export interface RustArrayPlacementsReport {
  readonly moved: number;
  readonly copy: number;
}

export function rustExtArrayFacesPlacements(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  placements: Float64Array,
  prefix: string,
  attr?: { readonly label?: number; readonly tag?: number },
): KernelResult<RustArrayPlacementsReport> {
  const wasm = mesh.wasm;
  const pref = textEncoder.encode(prefix);
  const fBytes = align8(Math.max(4, faces.length * 4));
  const plBytes = align8(Math.max(8, placements.byteLength));
  const prefBytes = align4(Math.max(4, pref.byteLength));
  const outBytes = 8;
  const base = align8(wasm.mk_scratch_ensure(fBytes + plBytes + prefBytes + outBytes + 16));
  const fPtr = base;
  writeI32(wasm, fPtr, faces);
  const plPtr = fPtr + fBytes;
  writeF64(wasm, plPtr, placements);
  const prefPtr = plPtr + plBytes;
  writeU8(wasm, prefPtr, pref);
  const outPtr = prefPtr + prefBytes;
  const r = wasm.mk_mesh_array_faces_placements(
    mesh.rawHandle,
    fPtr,
    faces.length,
    plPtr,
    placements.length / 12,
    prefPtr,
    pref.byteLength,
    attr?.label ?? 0,
    attr?.tag ?? -1,
    outPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, outPtr, 2);
  return ok({ moved: out[0] ?? 0, copy: out[1] ?? 0 });
}

export function rustExtArrayMeshPlacements(
  dst: RustEditMesh,
  src: RustEditMesh,
  placements: Float64Array,
  prefix: string,
  attr?: { readonly label?: number; readonly tag?: number },
): KernelResult<RustArrayPlacementsReport> {
  const wasm = dst.wasm;
  if (src.wasm !== wasm) {
    return err(
      new KernelError(
        'kernel-invalid-handle',
        'source',
        'meshes belong to different WASM instances',
      ),
    );
  }
  const pref = textEncoder.encode(prefix);
  const plBytes = align8(Math.max(8, placements.byteLength));
  const prefBytes = align4(Math.max(4, pref.byteLength));
  const outBytes = 8;
  const base = align8(wasm.mk_scratch_ensure(plBytes + prefBytes + outBytes + 16));
  const plPtr = base;
  writeF64(wasm, plPtr, placements);
  const prefPtr = plPtr + plBytes;
  writeU8(wasm, prefPtr, pref);
  const outPtr = prefPtr + prefBytes;
  const r = wasm.mk_mesh_array_mesh_placements(
    dst.rawHandle,
    src.rawHandle,
    plPtr,
    placements.length / 12,
    prefPtr,
    pref.byteLength,
    attr?.label ?? 0,
    attr?.tag ?? -1,
    outPtr,
  );
  dst.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const out = new Uint32Array(wasm.memory.buffer, outPtr, 2);
  return ok({ moved: out[0] ?? 0, copy: out[1] ?? 0 });
}

export interface RustExtrudeDisplacedGroup {
  readonly faces: number;
  readonly moved: number;
}

export interface RustExtrudeReport {
  readonly top: number;
  readonly side: number;
  readonly displacedGroupCount: number;
  readonly displacedGroups: readonly RustExtrudeDisplacedGroup[];
  readonly volumeWarn: boolean;
  readonly volumeChange: number;
}

const MAX_EXTRUDE_DISPLACED_GROUPS = 32;

const REGION_MODE_IDS: Record<'merged' | 'perFace' | 'perIsland', number> = {
  merged: 0,
  perFace: 1,
  perIsland: 2,
};

export function rustExtExtrudeReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly distance: number;
    readonly region: 'merged' | 'perFace' | 'perIsland';
    readonly label?: number;
    readonly tolerance?: number;
  },
): KernelResult<RustExtrudeReport> {
  const wasm = mesh.wasm;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const uBytes = align8((4 + MAX_EXTRUDE_DISPLACED_GROUPS) * 4);
  const flBytes = (1 + MAX_EXTRUDE_DISPLACED_GROUPS) * 8;
  const base = align8(wasm.mk_scratch_ensure(fBytes + uBytes + flBytes + 16));
  writeI32(wasm, base, faces);
  const outUPtr = base + fBytes;
  const outFPtr = outUPtr + uBytes;
  const r = wasm.mk_mesh_extrude_report(
    mesh.rawHandle,
    base,
    faces.length,
    options.distance,
    REGION_MODE_IDS[options.region],
    options.label ?? 0,
    options.tolerance ?? 1e-6,
    outUPtr,
    outFPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const outU = new Uint32Array(wasm.memory.buffer, outUPtr, 4 + MAX_EXTRUDE_DISPLACED_GROUPS);
  const outF = new Float64Array(wasm.memory.buffer, outFPtr, 1 + MAX_EXTRUDE_DISPLACED_GROUPS);
  const displacedGroupCount = outU[2] ?? 0;
  const stored = Math.min(displacedGroupCount, MAX_EXTRUDE_DISPLACED_GROUPS);
  const displacedGroups: RustExtrudeDisplacedGroup[] = [];
  for (let i = 0; i < stored; i++) {
    displacedGroups.push({
      faces: outU[4 + i] ?? 0,
      moved: outF[1 + i] ?? 0,
    });
  }
  return ok({
    top: outU[0] ?? 0,
    side: outU[1] ?? 0,
    displacedGroupCount,
    displacedGroups,
    volumeWarn: (outU[3] ?? 0) !== 0,
    volumeChange: outF[0] ?? 0,
  });
}

export interface RustOffsetReport {
  readonly top: number;
  readonly side: number;
  readonly offFaces: number;
  readonly clampedFaces: number;
  readonly minMoved: number;
  readonly maxMoved: number;
}

export function rustExtOffsetReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly distance: number;
    readonly region: 'merged' | 'perFace' | 'perIsland';
    readonly label?: number;
    readonly tolerance?: number;
  },
): KernelResult<RustOffsetReport> {
  const wasm = mesh.wasm;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const base = align8(wasm.mk_scratch_ensure(fBytes + 40));
  writeI32(wasm, base, faces);
  const outUPtr = base + fBytes;
  const outFPtr = outUPtr + 16;
  const r = wasm.mk_mesh_offset_report(
    mesh.rawHandle,
    base,
    faces.length,
    options.distance,
    REGION_MODE_IDS[options.region],
    options.label ?? 0,
    options.tolerance ?? 1e-6,
    outUPtr,
    outFPtr,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  const outU = new Uint32Array(wasm.memory.buffer, outUPtr, 4);
  const outF = new Float64Array(wasm.memory.buffer, outFPtr, 2);
  return ok({
    top: outU[0] ?? 0,
    side: outU[1] ?? 0,
    offFaces: outU[2] ?? 0,
    clampedFaces: outU[3] ?? 0,
    minMoved: outF[0] ?? 0,
    maxMoved: outF[1] ?? 0,
  });
}

export interface RustSubdivideReport {
  readonly refinedFaces: number;
  readonly outFaces: number;
  readonly outVertices: number;
  readonly closed: boolean;
  readonly volumeBefore: number;
  readonly volumeAfter: number;
  readonly outsideAxesMask: number;
  readonly volumeWarnKind: number;
  readonly foldedCount: number;
  readonly foldedSites: readonly (readonly [number, number, number])[];
  readonly origin?: Int32Array;
}

function readSubdivideReport(
  wasm: ModelingKernelWasmExports,
  outUPtr: number,
  outFPtr: number,
  outOrigPtr: number,
  originCap: number,
): RustSubdivideReport {
  const outU = new Uint32Array(wasm.memory.buffer, outUPtr, 8);
  const outF = new Float64Array(wasm.memory.buffer, outFPtr, 2 + 32 * 3);
  const outFaces = outU[1] ?? 0;
  const siteCount = outU[7] ?? 0;
  const origin =
    outOrigPtr !== 0 && originCap >= outFaces
      ? new Int32Array(wasm.memory.buffer, outOrigPtr, outFaces).slice()
      : undefined;
  return {
    refinedFaces: outU[0] ?? 0,
    outFaces,
    outVertices: outU[2] ?? 0,
    closed: (outU[3] ?? 0) !== 0,
    outsideAxesMask: outU[4] ?? 0,
    volumeWarnKind: outU[5] ?? 0,
    foldedCount: outU[6] ?? 0,
    foldedSites: readF64Tuples3(outF, 2, siteCount),
    volumeBefore: outF[0] ?? 0,
    volumeAfter: outF[1] ?? 0,
    ...(origin === undefined ? {} : { origin }),
  };
}

export function rustExtSubdivideReport(
  mesh: RustEditMesh,
  faces: ArrayLike<number>,
  options: {
    readonly levels: number;
    readonly scheme?: 'catmullClark' | 'simple';
    readonly boundary?: 'edgeOnly' | 'edgeAndCorner';
    readonly creaseSharpness?: number;
    readonly faceBudget?: number;
    readonly tolerance?: number;
    readonly originCapacity?: number;
  },
): KernelResult<RustSubdivideReport> {
  const wasm = mesh.wasm;
  const originCap = options.originCapacity ?? 0;
  const fBytes = align8(Math.max(4, faces.length * 4));
  const uBytes = 32; // 8 u32
  const flBytes = (2 + 32 * 3) * 8; // 98 f64 = 784 bytes
  const origBytes = originCap > 0 ? align4(originCap * 4) : 0;
  const base = align8(wasm.mk_scratch_ensure(fBytes + uBytes + flBytes + origBytes + 16));
  writeI32(wasm, base, faces);
  const outUPtr = base + fBytes;
  const outFPtr = outUPtr + uBytes;
  const outOrigPtr = originCap > 0 ? outFPtr + flBytes : 0;
  const schemeId = options.scheme === 'simple' ? 1 : 0;
  const boundaryId = options.boundary === 'edgeOnly' ? 0 : 1;
  const budget =
    options.faceBudget !== undefined && Number.isFinite(options.faceBudget)
      ? Math.min(0xffffffff, Math.max(1, Math.floor(options.faceBudget)))
      : 0;
  const r = wasm.mk_mesh_subdivide_report(
    mesh.rawHandle,
    base,
    faces.length,
    options.levels,
    schemeId,
    boundaryId,
    options.creaseSharpness ?? Number.POSITIVE_INFINITY,
    budget,
    options.tolerance ?? 1e-6,
    outUPtr,
    outFPtr,
    outOrigPtr,
    originCap,
  );
  mesh.syncAfterExternalWrite();
  if (r < 0) return err(readKernelError(wasm));
  return ok(readSubdivideReport(wasm, outUPtr, outFPtr, outOrigPtr, originCap));
}
