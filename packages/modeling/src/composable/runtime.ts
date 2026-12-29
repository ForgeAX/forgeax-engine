import {
  err,
  type MeshAsset,
  type MeshMaterialSlot,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  ATTRIBUTE_FORMATS,
  type AttributeFormat,
  type AttributeKey,
  CANONICAL_ATTRIBUTE_KEYS,
  formatArrayCtor,
  PRIMITIVE_TOPOLOGIES,
  type PrimitiveTopology,
} from '@forgeax/modeling-kernel/geometry';
import {
  ensureModelingKernelSolidWasm,
  getLoadedModelingKernelTier,
  loadModelingKernelSolid,
  type ModelingKernelCoreWasmExports,
  readSolidKernelError,
  SOLID_DIR,
} from '@forgeax/modeling-kernel/wasm/solid';
import { cos, hypot3, sin } from '../dmath';
import {
  ModelingError,
  type ModelingErrorCode,
  type ModelingErrorDetail,
  modelingError,
} from '../errors';
import type { Axis } from '../geom';
import type {
  FaceDir,
  LoadModelingOptions,
  SolidAabb,
  SolidInspection,
  SolidMeshExportOptions,
  SolidNormalMode,
  Vec2,
  Vec3,
} from './types';

// 15° keeps 2-segment 90° bevel strips (22.5°/67.5°) out of flat cardinal selections.
export const DEFAULT_DIR_ANGLE_DEG = 15;
export const DEFAULT_ALL_BEVEL_DIHEDRAL_DEG = 25;
export const DEFAULT_SHARP_ANGLE_DEG = 40;
export const DEFAULT_GROUNDED_TOL = 1e-3;
export const DEFAULT_ALMOST_TOUCH_RANGE: readonly [number, number] = [1e-4, 0.01];
export const DEFAULT_TOLERANCE = 1e-6;

const DEG_TO_RAD = Math.PI / 180;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CORE_UNAVAILABLE_HINT =
  'call await loadModeling() before running composable Solid operations in browser or Worker code (use loadModelingFull() from @forgeax/engine/modeling/edit only for legacy model()/NURBS/bake)';

/** Load lean `modeling_kernel_core.wasm` on demand for composable `Solid` ops (0 B `modeling_kernel.wasm`). */
export async function loadModeling(_options: LoadModelingOptions = {}): Promise<void> {
  try {
    await loadModelingKernelSolid();
  } catch (cause) {
    throw wrapLoaderError(cause);
  }
}

function wrapLoaderError(cause: unknown): ModelingError {
  if (cause instanceof ModelingError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const isHandleBusy = message.includes('arena handle');
  return modelingError(
    isHandleBusy ? 'model-precondition' : 'model-capability-unavailable',
    message,
    { cause: message },
    isHandleBusy
      ? 'dispose active handles (exit modelingScope) before switching WASM tiers'
      : CORE_UNAVAILABLE_HINT,
  );
}

/** Resolve the active `runtime-core` solid WASM exports or return a truthful structured error. */
export function requireSolidWasm(): Result<ModelingKernelCoreWasmExports, ModelingError> {
  const active = ensureModelingKernelSolidWasm();
  if (active !== undefined) return ok(active);
  const tier = getLoadedModelingKernelTier();
  if (tier !== undefined) {
    return err(
      modelingError(
        'model-capability-unavailable',
        `composable Solid API requires the 'core' modeling WASM tier alongside '${tier}'`,
        { field: 'tier', activeTier: tier },
        `call await loadModeling() to load modeling_kernel_core.wasm alongside the active '${tier}' tier (no unload required)`,
      ),
    );
  }
  return err(
    modelingError(
      'model-capability-unavailable',
      'solid modeling WASM kernel is not initialized',
      { field: 'wasm' },
      CORE_UNAVAILABLE_HINT,
    ),
  );
}

const KERNEL_CODE_MAP: Readonly<Record<string, ModelingErrorCode>> = {
  'kernel-invalid-argument': 'model-invalid-argument',
  'kernel-invalid-value': 'model-invalid-argument',
  'kernel-invalid-handle': 'model-precondition',
  'kernel-precondition': 'model-precondition',
  'kernel-degenerate': 'model-degenerate',
  'kernel-selection-empty': 'model-selection-empty',
  'kernel-selection-cardinality': 'model-selection-cardinality',
  'kernel-work-budget': 'model-work-budget',
  'kernel-cancelled': 'model-cancelled',
  'kernel-capability-unavailable': 'model-capability-unavailable',
  'kernel-internal': 'model-internal',
  'kernel-op-no-effect': 'model-op-no-effect',
};

/** Translate the last `runtime-core` kernel error and site tuple into a structured `ModelingError`. */
export function readSolidError(
  wasm: ModelingKernelCoreWasmExports,
  op: string,
  opIndex: number,
  label?: string,
  extraDetail?: Readonly<Record<string, unknown>>,
  hint?: string,
): ModelingError {
  const kerr = readSolidKernelError(wasm);
  const code = KERNEL_CODE_MAP[kerr.code] ?? 'model-internal';
  const detail: ModelingErrorDetail = {
    site: label === undefined ? { op, opIndex } : { op, opIndex, label },
    field: kerr.field,
    kernelCode: kerr.code,
    ...(kerr.detail === undefined ? {} : kerr.detail),
    ...(extraDetail === undefined ? {} : extraDetail),
  };
  return modelingError(code, kerr.reason, detail, hint);
}

export function dirBit(dir: FaceDir): number {
  switch (dir) {
    case 'top':
      return SOLID_DIR.TOP;
    case 'bottom':
      return SOLID_DIR.BOTTOM;
    case 'left':
      return SOLID_DIR.LEFT;
    case 'right':
      return SOLID_DIR.RIGHT;
    case 'front':
      return SOLID_DIR.FRONT;
    case 'back':
      return SOLID_DIR.BACK;
    case 'sides':
      return SOLID_DIR.SIDES;
    case 'vertical':
      return SOLID_DIR.VERTICAL;
    case 'all':
      return SOLID_DIR.ALL;
  }
}

export function dirMask(dir: FaceDir | readonly FaceDir[], sharpOnly = false): number {
  let mask = 0;
  if (typeof dir === 'string') {
    mask = dirBit(dir);
  } else {
    for (const d of dir) mask |= dirBit(d);
  }
  return sharpOnly ? mask | SOLID_DIR.SHARP_ONLY : mask;
}

export function axisId(axis: Axis): number {
  return axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
}

export function regionModeId(region: 'merged' | 'perFace' | 'perIsland' | undefined): number {
  return region === 'perFace' ? 1 : region === 'perIsland' ? 2 : 0;
}

export function normalModeId(mode: SolidNormalMode | undefined): number {
  return mode === 'flat' ? 0 : mode === 'smooth' ? 1 : 2;
}

export function mergeMaterialSlots(lists: readonly (readonly string[])[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const name of list) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  if (out.length === 0) out.push('Default');
  return Object.freeze(out);
}

/**
 * Allocate an aligned span inside Rust linear memory scratch.
 * Always call once before creating all typed-array views for a single FFI call so
 * memory growth never detaches an earlier pointer.
 */
export function scratchAlloc(wasm: ModelingKernelCoreWasmExports, byteLength: number): number {
  const safe = Math.max(8, (byteLength + 7) & ~7);
  return (wasm.mk_scratch_ensure(safe) + 7) & ~7;
}

/** Convert XYZ Euler degrees to a unit quaternion `[qx, qy, qz, qw]` matching `Rz * Ry * Rx`. */
export function eulerDegToQuat(rot?: Vec3): readonly [number, number, number, number] {
  if (rot === undefined) return [0, 0, 0, 1];
  const hx = rot[0] * DEG_TO_RAD * 0.5;
  const hy = rot[1] * DEG_TO_RAD * 0.5;
  const hz = rot[2] * DEG_TO_RAD * 0.5;
  const cx = cos(hx);
  const sx = sin(hx);
  const cy = cos(hy);
  const sy = sin(hy);
  const cz = cos(hz);
  const sz = sin(hz);
  return [
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

/** Unit quaternion `[qx, qy, qz, qw]` rotating `+Z` onto unit direction `dir`. */
export function quatFromZTo(dir: Axis | Vec3): readonly [number, number, number, number] {
  if (dir === 'z') return [0, 0, 0, 1];
  if (dir === 'x') return eulerDegToQuat([0, 90, 0]);
  if (dir === 'y') return eulerDegToQuat([-90, 0, 0]);
  const len = hypot3(dir[0], dir[1], dir[2]);
  if (!(len > 1e-12) || !Number.isFinite(len)) return [0, 0, 0, 1];
  const tx = dir[0] / len;
  const ty = dir[1] / len;
  const tz = dir[2] / len;
  const dotZ = tz;
  if (dotZ > 1 - 1e-12) return [0, 0, 0, 1];
  if (dotZ < -1 + 1e-12) return [0, 1, 0, 0];
  // cross([0,0,1], [tx,ty,tz]) = [-ty, tx, 0]
  const qx = -ty;
  const qy = tx;
  const qw = 1 + dotZ;
  const qlen = hypot3(qx, qy, qw);
  return [qx / qlen, qy / qlen, 0, qw / qlen];
}

export function mulQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function normalizeScale(scale?: number | Vec3): Vec3 {
  if (scale === undefined) return [1, 1, 1];
  if (typeof scale === 'number') return [scale, scale, scale];
  return scale;
}

/**
 * Pack 13 TRS+pivot values for `mk_solid_transform(..., FLAG_TRS_PIVOT)` or scatter mode 3.
 * Rust evaluates `T(t) * R(q) * S(s) * T(-p)`. Passing `t = at + p` yields exact
 * `T(at) * T(p) * R(q) * S(s) * T(-p)`.
 */
export function writeTrsPivot(
  out: Float64Array | Float32Array,
  offset: number,
  at: Vec3,
  quat: readonly [number, number, number, number],
  scale: Vec3,
  pivot: Vec3,
): void {
  out[offset] = at[0] + pivot[0];
  out[offset + 1] = at[1] + pivot[1];
  out[offset + 2] = at[2] + pivot[2];
  out[offset + 3] = quat[0];
  out[offset + 4] = quat[1];
  out[offset + 5] = quat[2];
  out[offset + 6] = quat[3];
  out[offset + 7] = scale[0];
  out[offset + 8] = scale[1];
  out[offset + 9] = scale[2];
  out[offset + 10] = pivot[0];
  out[offset + 11] = pivot[1];
  out[offset + 12] = pivot[2];
}

export function isVec3Array(value: Vec3 | readonly Vec3[]): value is readonly Vec3[] {
  return value.length === 0 || Array.isArray(value[0]);
}

export function encodeUtf8ToScratch(
  wasm: ModelingKernelCoreWasmExports,
  text: string,
): { readonly ptr: number; readonly len: number } {
  const encoded = textEncoder.encode(text);
  const ptr = scratchAlloc(wasm, encoded.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, encoded.byteLength).set(encoded);
  return { ptr, len: encoded.byteLength };
}

/** Deterministic uniform Catmull-Rom spline sampling (`segments` samples per span). */
export function sampleCatmullRom(
  points: readonly Vec3[],
  closed: boolean,
  segments: number,
): Vec3[] {
  const n = points.length;
  if (n < 2) return [...points];
  const spans = closed ? n : n - 1;
  const segs = Math.max(1, Math.round(segments));
  const at = (i: number): Vec3 => {
    const idx = closed ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i));
    return points[idx] ?? [0, 0, 0];
  };
  const out: Vec3[] = [];
  for (let s = 0; s < spans; s++) {
    const p0 = at(s - 1);
    const p1 = at(s);
    const p2 = at(s + 1);
    const p3 = at(s + 2);
    const steps = s === spans - 1 && !closed ? segs + 1 : segs;
    for (let k = 0; k < steps; k++) {
      const t = k / segs;
      const t2 = t * t;
      const t3 = t2 * t;
      const pt = (c: 0 | 1 | 2): number =>
        0.5 *
        (2 * p1[c] +
          (-p0[c] + p2[c]) * t +
          (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 +
          (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3);
      out.push([pt(0), pt(1), pt(2)]);
    }
  }
  return out;
}

export function isFiniteVec2(p: Vec2): boolean {
  return Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

export function isFiniteVec3(p: Vec3): boolean {
  return Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
}

export function makeAabb(min: Vec3, max: Vec3): SolidAabb {
  return Object.freeze({
    min,
    max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as const,
    center: [0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), 0.5 * (min[2] + max[2])] as const,
  });
}

/** Run `mk_solid_inspect` directly against Rust without allocating extra handles. */
export function runInspect(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  materialSlots: readonly string[],
  opIndex: number,
): Result<SolidInspection, ModelingError> {
  // 10 f64 (80 bytes) + 8 u32 (32 bytes) = 112 bytes
  const base = scratchAlloc(wasm, 112);
  const rc = wasm.mk_solid_inspect(handle, base, base + 80);
  if (rc !== 0) return err(readSolidError(wasm, 'inspect', opIndex));
  const f64 = new Float64Array(wasm.memory.buffer, base, 10);
  const u32 = new Uint32Array(wasm.memory.buffer, base + 80, 8);
  const min: Vec3 = [f64[0] as number, f64[1] as number, f64[2] as number];
  const max: Vec3 = [f64[3] as number, f64[4] as number, f64[5] as number];
  return ok(
    Object.freeze({
      vertices: u32[0] as number,
      edges: u32[1] as number,
      triangles: u32[2] as number,
      faces: u32[3] as number,
      watertight: (u32[4] as number) !== 0,
      manifold: (u32[5] as number) !== 0,
      degenerateCount: u32[6] as number,
      eulerChar: (u32[7] as number) | 0,
      volume: f64[6] as number,
      centroid: [f64[7] as number, f64[8] as number, f64[9] as number] as const,
      materials: Object.freeze([...materialSlots]),
      bounds: makeAabb(min, max),
    }),
  );
}

/** Run `mk_solid_clearance` directly against Rust. */
export function runClearance(
  wasm: ModelingKernelCoreWasmExports,
  aH: bigint,
  bH: bigint,
  opIndex: number,
): Result<
  {
    readonly distance: number;
    readonly penetrating: boolean;
    readonly pointA: Vec3;
    readonly pointB: Vec3;
  },
  ModelingError
> {
  const base = scratchAlloc(wasm, 7 * 8);
  const rc = wasm.mk_solid_clearance(aH, bH, base);
  if (rc < 0) return err(readSolidError(wasm, 'clearance', opIndex));
  const f64 = new Float64Array(wasm.memory.buffer, base, 7);
  return ok(
    Object.freeze({
      distance: f64[0] as number,
      penetrating: rc === 2,
      pointA: [f64[1] as number, f64[2] as number, f64[3] as number] as const,
      pointB: [f64[4] as number, f64[5] as number, f64[6] as number] as const,
    }),
  );
}

function formatByteLength(fmt: AttributeFormat): number {
  switch (fmt) {
    case 'unorm8x4':
    case 'uint32':
      return 4;
    case 'float32x2':
    case 'uint16x4':
    case 'unorm16x4':
      return 8;
    case 'float32x3':
      return 12;
    case 'float32x4':
      return 16;
  }
}

/**
 * Export a Rust-resident `Solid` to a canonical `MeshAsset`.
 * Defaults to single-authority `attributeStorage: 'interleaved'` so `mesh.vertices`
 * and `mesh.attributes.uv` can never diverge.
 */
function readMeshLayout(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  metaPtr: number,
): {
  readonly layout: Array<{ readonly key: AttributeKey; readonly format: AttributeFormat }>;
  readonly uvByteOffset: number;
} {
  const layoutLen = wasm.mk_mesh_built_layout_len(handle);
  const layout: Array<{ readonly key: AttributeKey; readonly format: AttributeFormat }> = [];
  let uvByteOffset = -1;
  let runningOffset = 0;
  for (let i = 0; i < layoutLen; i++) {
    wasm.mk_mesh_built_layout_entry(handle, i, metaPtr);
    const m = new Uint32Array(wasm.memory.buffer, metaPtr, 2);
    const key = CANONICAL_ATTRIBUTE_KEYS[m[0] as number] as AttributeKey;
    const format = ATTRIBUTE_FORMATS[m[1] as number] as AttributeFormat;
    if (key === 'uv' && format === 'float32x2') uvByteOffset = runningOffset;
    runningOffset += formatByteLength(format);
    layout.push({ key, format });
  }
  return { layout, uvByteOffset };
}

function readMeshAttributes(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  metaPtr: number,
  storage: 'interleaved' | 'separate',
  vertexCount: number,
  arrayStride: number,
  channelCount: number,
  vertices: Float32Array,
  layout: readonly { readonly key: AttributeKey; readonly format: AttributeFormat }[],
  uvByteOffset: number,
  boxUvScale: number,
): VertexAttributeMap {
  const attributes: VertexAttributeMap = {};
  if (storage === 'interleaved') {
    const empty = new ArrayBuffer(0);
    for (const entry of layout) {
      Reflect.set(attributes, entry.key, new (formatArrayCtor(entry.format))(empty));
    }
    if (boxUvScale !== 1 && uvByteOffset >= 0 && arrayStride > 0) {
      const strideF = arrayStride / 4;
      const uvF = uvByteOffset / 4;
      for (let v = 0; v < vertexCount; v++) {
        const base = v * strideF + uvF;
        vertices[base] = (vertices[base] as number) * boxUvScale;
        vertices[base + 1] = (vertices[base + 1] as number) * boxUvScale;
      }
    }
    return attributes;
  }
  for (let i = 0; i < channelCount; i++) {
    wasm.mk_mesh_built_channel_meta(handle, i, metaPtr);
    const m = new Uint32Array(wasm.memory.buffer, metaPtr, 4);
    const key = CANONICAL_ATTRIBUTE_KEYS[m[0] as number] as AttributeKey;
    const format = ATTRIBUTE_FORMATS[m[1] as number] as AttributeFormat;
    const copied = new Uint8Array(wasm.memory.buffer, m[2] as number, m[3] as number).slice();
    const view = new (formatArrayCtor(format))(copied.buffer);
    if (boxUvScale !== 1 && key === 'uv' && view instanceof Float32Array) {
      for (let k = 0; k < view.length; k++) view[k] = (view[k] as number) * boxUvScale;
    }
    Reflect.set(attributes, key, view);
  }
  return attributes;
}

function readMeshSubmeshesAndSlots(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  metaPtr: number,
  submeshCount: number,
  opIndex: number,
): Result<
  { readonly submeshes: readonly Submesh[]; readonly materialSlots: readonly MeshMaterialSlot[] },
  ModelingError
> {
  const submeshes: Submesh[] = [];
  let maxSlot = 0;
  for (let i = 0; i < submeshCount; i++) {
    wasm.mk_mesh_built_submesh_meta(handle, i, metaPtr);
    const m = new Uint32Array(wasm.memory.buffer, metaPtr, 5);
    const materialSlot = m[4] as number;
    if (materialSlot > maxSlot) maxSlot = materialSlot;
    submeshes.push(
      Object.freeze({
        indexOffset: m[0] as number,
        indexCount: m[1] as number,
        vertexCount: m[2] as number,
        topology: PRIMITIVE_TOPOLOGIES[m[3] as number] as PrimitiveTopology,
        materialSlot,
      }),
    );
  }
  const slotCount = Math.max(1, maxSlot + 1);
  const materialSlots: MeshMaterialSlot[] = [];
  for (let i = 0; i < slotCount; i++) {
    const rc = wasm.mk_mesh_built_slot_name(handle, i, metaPtr);
    if (rc !== 0) {
      return err(
        modelingError(
          'model-precondition',
          `material slot ${i} name must be readable from Rust kernel`,
          { site: { op: 'toMeshAsset', opIndex }, slotIndex: i },
          'rebuild modeling_kernel_core.wasm or ensure material slots are compacted before export',
        ),
      );
    }
    const m = new Uint32Array(wasm.memory.buffer, metaPtr, 2);
    const ptr = m[0] as number;
    const len = m[1] as number;
    const nameBytes = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
    materialSlots.push(Object.freeze({ slotName: textDecoder.decode(nameBytes) }));
  }
  return ok({ submeshes: Object.freeze(submeshes), materialSlots: Object.freeze(materialSlots) });
}

function readMeshIndices(
  wasm: ModelingKernelCoreWasmExports,
  indexKind: number,
  indexPtr: number,
  indexCount: number,
): Uint16Array | Uint32Array | undefined {
  if (indexKind === 1) return new Uint16Array(wasm.memory.buffer, indexPtr, indexCount).slice();
  if (indexKind === 2) return new Uint32Array(wasm.memory.buffer, indexPtr, indexCount).slice();
  return undefined;
}

export function exportSolidToMeshAsset(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  boxUvScale: number,
  opts: SolidMeshExportOptions,
  opIndex: number,
): Result<MeshAsset, ModelingError> {
  const storage = opts.storage ?? 'interleaved';
  const rc = wasm.mk_solid_export_render(
    handle,
    storage === 'interleaved' ? 1 : 0,
    normalModeId(opts.normals),
    opts.sharpAngleDeg ?? DEFAULT_SHARP_ANGLE_DEG,
  );
  if (rc !== 0) return err(readSolidError(wasm, 'toMeshAsset', opIndex));

  // Scratch buffer holds 16 u32 metadata slots (64 bytes).
  const metaPtr = scratchAlloc(wasm, 64);
  if (wasm.mk_mesh_built_meta(handle, metaPtr) !== 0) {
    return err(readSolidError(wasm, 'toMeshAsset', opIndex));
  }
  const metaU32 = new Uint32Array(wasm.memory.buffer, metaPtr, 16);
  const vertexCount = metaU32[0] as number;
  const arrayStride = metaU32[1] as number;
  const interleavedPtr = metaU32[3] as number;
  const interleavedBytes = metaU32[4] as number;
  const indexKind = metaU32[5] as number;
  const indexPtr = metaU32[6] as number;
  const indexCount = metaU32[7] as number;
  const channelCount = metaU32[8] as number;
  const submeshCount = metaU32[9] as number;
  const aabb = new Float32Array(
    new Uint32Array(wasm.memory.buffer, metaPtr + 40, 6).slice().buffer,
  );

  const vertices =
    storage === 'interleaved' && interleavedBytes > 0
      ? new Float32Array(
          new Uint8Array(wasm.memory.buffer, interleavedPtr, interleavedBytes).slice().buffer,
        )
      : new Float32Array(0);
  const indices = readMeshIndices(wasm, indexKind, indexPtr, indexCount);
  const { layout, uvByteOffset } = readMeshLayout(wasm, handle, metaPtr);
  const attributes = readMeshAttributes(
    wasm,
    handle,
    metaPtr,
    storage,
    vertexCount,
    arrayStride,
    channelCount,
    vertices,
    layout,
    uvByteOffset,
    boxUvScale,
  );
  const slotsRes = readMeshSubmeshesAndSlots(wasm, handle, metaPtr, submeshCount, opIndex);
  if (!slotsRes.ok) return slotsRes;
  const { submeshes, materialSlots } = slotsRes.value;

  return ok(
    Object.freeze({
      kind: 'mesh' as const,
      vertices,
      ...(storage === 'interleaved' ? { attributeStorage: 'interleaved' as const } : {}),
      ...(indices === undefined ? {} : { indices }),
      attributes,
      aabb,
      submeshes,
      materialSlots,
    }),
  );
}
