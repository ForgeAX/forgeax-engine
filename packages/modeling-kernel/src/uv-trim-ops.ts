import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

type UvTrimWasmExports = ModelingKernelWasmExports;

const TRIM_PAD_FORMAT_RGBA8 = 0;
const TRIM_PAD_FORMAT_F32 = 1;
const TRIM_PAD_FORMAT_F64 = 2;

const TRIM_HF_FLAG_TILE_U = 1 << 0;

const TOPO_VC_FLAG_USE_SUBSET = 1 << 0;
const TOPO_VC_FLAG_ASCENDING = 1 << 1;

const EDGE_MODE_FLOOD_FILL = 0;
const EDGE_MODE_ANY_SHARED = 1;
const EDGE_MODE_JOINED_CORNER = 2;
const EDGE_MODE_NO_SEAM = 3;
const EDGE_MODE_NO_SHARP = 4;
const EDGE_MODE_NORMAL_ANGLE = 5;

const EDGE_FLAG_ASCENDING = 1 << 0;
const EDGE_FLAG_ALL_FACES = 1 << 1;
const EDGE_FLAG_RESPECT_SEAM = 1 << 2;
const EDGE_FLAG_RESPECT_SHARP = 1 << 3;

/** Metric mode for `rustUvHeatmapRgba8`. */
export type RustUvHeatmapMetric = 'density' | 'stretch';

/** Optional RGB palette overrides (0..255 channel range) for `rustUvHeatmapRgba8`. */
export interface RustUvHeatmapColors {
  readonly blue: readonly [number, number, number];
  readonly white: readonly [number, number, number];
  readonly red: readonly [number, number, number];
  readonly green: readonly [number, number, number];
  readonly yellow: readonly [number, number, number];
  readonly magenta: readonly [number, number, number];
}

/** Options for `rustUvHeatmapRgba8`. */
export interface RustUvHeatmapOptions {
  readonly metric: RustUvHeatmapMetric;
  readonly limit?: number;
  readonly colors?: RustUvHeatmapColors;
}

/** Map decode mode for `rustTrimCopyBaked`. */
export type RustTrimCopyMapKind = 'linear' | 'baseColor' | 'materialId';

/** One authored material-ID palette entry for `rustTrimCopyBaked` (`materialId` mode). */
export interface RustTrimPaletteEntry {
  readonly bytes: readonly [number, number, number];
  readonly color: readonly [number, number, number];
}

/** One region descriptor for `rustTrimPadRegion*`. */
export interface RustTrimPadRect {
  readonly x0: number;
  readonly y0: number;
  readonly w: number;
  readonly h: number;
  readonly padding: number;
  readonly tileU?: boolean;
}

/** Sampling parameters for `rustTrimHeightfieldMaps`. */
export interface RustTrimHeightfieldParams {
  readonly ds: number;
  readonly dt: number;
  readonly heightRange: number;
  readonly aoDistance: number;
  readonly aoBiasDeg?: number;
  readonly tileU?: boolean;
  readonly curvatureRange?: number;
}

/** Output maps produced by `rustTrimHeightfieldMaps`. */
export interface RustTrimHeightfieldMaps {
  readonly normalsRgb: Float32Array;
  readonly ao: Float32Array;
  readonly heightNorm: Float32Array;
  readonly curvatureNorm: Float32Array;
  readonly curvatureRaw: Float64Array;
  readonly curvatureRange: number;
}

/** Normalized curvature output produced by `rustTrimNormalizeCurvature`. */
export interface RustTrimNormalizedCurvature {
  readonly values: Float64Array;
  readonly range: number;
}

/** Depth-first mesh shells paired with per-shell closedness flags. */
export interface RustMeshShells {
  readonly shells: readonly Uint32Array[];
  readonly closed: readonly boolean[];
}

/** Options for `rustMeshVertexComponents`. */
export interface RustMeshVertexComponentsOptions {
  readonly faces?: Int32Array | readonly number[];
  readonly order?: 'ascending' | 'input';
}

/** Edge-admission predicate for `rustMeshEdgeConnectedFaceGroups`. */
export type RustEdgeJoinRule =
  | { readonly kind: 'any-shared' }
  | { readonly kind: 'joined-corner'; readonly channelId: number; readonly coordinates?: number }
  | { readonly kind: 'no-seam' }
  | { readonly kind: 'no-sharp' }
  | {
      readonly kind: 'normal-angle';
      readonly cosLimit: number;
      readonly respectSeam?: boolean;
      readonly respectSharp?: boolean;
    };

/** Options for `rustMeshEdgeConnectedFaceGroups`. */
export interface RustEdgeConnectedGroupsOptions {
  readonly faces?: Int32Array | readonly number[];
  readonly rule: RustEdgeJoinRule;
  readonly order?: 'ascending' | 'input';
}

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireWasm(): KernelResult<UvTrimWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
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
  return ok(wasm as UvTrimWasmExports);
}

function missingExport(name: string): KernelResult<never> {
  return err(
    new KernelError(
      'kernel-capability-unavailable',
      name,
      `WASM export '${name}' is not available in the loaded kernel binary`,
    ),
  );
}

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
}

function stageBytes(wasm: ModelingKernelWasmExports, bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(bytes.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function toInt32Array(values: Int32Array | readonly number[]): Int32Array {
  return values instanceof Int32Array ? values : Int32Array.from(values);
}

function toFloat32Array(values: Float32Array | readonly number[]): Float32Array {
  return values instanceof Float32Array ? values : Float32Array.from(values);
}

function toFloat64Array(values: Float64Array | readonly number[]): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

function bytesOf(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function decodeU32Groups(blob: Uint8Array): KernelResult<Uint32Array[]> {
  if (blob.byteLength < 4) {
    return err(new KernelError('kernel-internal', 'groups', 'truncated group header'));
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  let off = 4;
  const groups: Uint32Array[] = [];
  for (let i = 0; i < count; i++) {
    if (off + 4 > blob.byteLength) {
      return err(new KernelError('kernel-internal', 'groups', 'truncated group length'));
    }
    const len = dv.getUint32(off, true);
    off += 4;
    if (off + len * 4 > blob.byteLength) {
      return err(new KernelError('kernel-internal', 'groups', 'truncated group elements'));
    }
    const items = new Uint32Array(len);
    for (let k = 0; k < len; k++) {
      items[k] = dv.getUint32(off + k * 4, true);
    }
    off += len * 4;
    groups.push(items);
  }
  return ok(groups);
}

function decodeShellsBlob(blob: Uint8Array): KernelResult<RustMeshShells> {
  if (blob.byteLength < 4) {
    return err(new KernelError('kernel-internal', 'shells', 'truncated shells header'));
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  let off = 4 + count * 4;
  if (off > blob.byteLength) {
    return err(new KernelError('kernel-internal', 'shells', 'truncated closed flags'));
  }
  const closed: boolean[] = [];
  for (let i = 0; i < count; i++) {
    closed.push(dv.getUint32(4 + i * 4, true) !== 0);
  }
  const shells: Uint32Array[] = [];
  for (let i = 0; i < count; i++) {
    if (off + 4 > blob.byteLength) {
      return err(new KernelError('kernel-internal', 'shells', 'truncated shell length'));
    }
    const len = dv.getUint32(off, true);
    off += 4;
    if (off + len * 4 > blob.byteLength) {
      return err(new KernelError('kernel-internal', 'shells', 'truncated shell faces'));
    }
    const items = new Uint32Array(len);
    for (let k = 0; k < len; k++) {
      items[k] = dv.getUint32(off + k * 4, true);
    }
    off += len * 4;
    shells.push(items);
  }
  return ok({ shells, closed });
}

function encodePadRects(rects: readonly RustTrimPadRect[]): Uint8Array {
  const buf = new Uint8Array(rects.length * 24);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i] as RustTrimPadRect;
    const base = i * 24;
    dv.setUint32(base, r.x0 >>> 0, true);
    dv.setUint32(base + 4, r.y0 >>> 0, true);
    dv.setUint32(base + 8, r.w >>> 0, true);
    dv.setUint32(base + 12, r.h >>> 0, true);
    dv.setUint32(base + 16, r.padding >>> 0, true);
    dv.setUint32(base + 20, r.tileU ? 1 : 0, true);
  }
  return buf;
}

function padRegionRaw(
  size: number,
  format: number,
  data: Uint8Array,
  rects: readonly RustTrimPadRect[],
): KernelResult<Uint8Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_trim_pad_region !== 'function') return missingExport('mk_trim_pad_region');

  const rectBytes = encodePadRects(rects);
  const totalStage = align8(data.byteLength) + rectBytes.byteLength + 16;
  const basePtr = align8(wasm.mk_scratch_ensure(totalStage));
  const mem = new Uint8Array(wasm.memory.buffer);
  const dataPtr = data.byteLength > 0 ? basePtr : 0;
  if (data.byteLength > 0) mem.set(data, dataPtr);
  const rectsPtr = rectBytes.byteLength > 0 ? basePtr + align8(data.byteLength) : 0;
  if (rectBytes.byteLength > 0) mem.set(rectBytes, rectsPtr);

  const status = wasm.mk_trim_pad_region(
    size >>> 0,
    format >>> 0,
    dataPtr,
    data.byteLength,
    rectsPtr,
    rects.length >>> 0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_trim_pad_region failed'));
  return ok(readLastBlobBytes(wasm));
}

// ---- UV Diagnostic Texture Wrappers -------------------------------------------------------

/** Generate a deterministic RGBA8 UV checker texture matching `uvCheckerTexture`. */
export function rustUvCheckerRgba8(size = 1024, tileCount?: number): KernelResult<Uint8Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_uv_checker_rgba8 !== 'function') return missingExport('mk_uv_checker_rgba8');
  const cells = tileCount ?? Math.min(32, size);
  const status = wasm.mk_uv_checker_rgba8(size >>> 0, cells >>> 0);
  if (status < 0) return err(readKernelError(wasm, 'mk_uv_checker_rgba8 failed'));
  return ok(readLastBlobBytes(wasm));
}

/** Rasterize UV triangles (`6` floats per triangle) into a dilated `size x size` `Int32Array` of face IDs. */
export function rustUvFaceOwners(
  size: number,
  uvTriangles: Float32Array | readonly number[],
  faceIds: Int32Array | readonly number[],
): KernelResult<Int32Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_uv_face_owners !== 'function') return missingExport('mk_uv_face_owners');

  const uvBytes = bytesOf(toFloat32Array(uvTriangles));
  const faceArr = toInt32Array(faceIds);
  const faceBytes = bytesOf(faceArr);
  const totalStage = align8(uvBytes.byteLength) + faceBytes.byteLength + 16;
  const basePtr = align8(wasm.mk_scratch_ensure(totalStage));
  const mem = new Uint8Array(wasm.memory.buffer);
  const uvPtr = uvBytes.byteLength > 0 ? basePtr : 0;
  if (uvBytes.byteLength > 0) mem.set(uvBytes, uvPtr);
  const facesPtr = faceBytes.byteLength > 0 ? basePtr + align8(uvBytes.byteLength) : 0;
  if (faceBytes.byteLength > 0) mem.set(faceBytes, facesPtr);

  const status = wasm.mk_uv_face_owners(
    size >>> 0,
    uvPtr,
    uvBytes.byteLength,
    facesPtr,
    faceArr.length >>> 0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_uv_face_owners failed'));
  const bytes = readLastBlobBytes(wasm);
  return ok(new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

/** Paint a UV density or stretch RGBA8 heatmap matching `uvHeatmapTexture` pixel-for-pixel. */
export function rustUvHeatmapRgba8(
  size: number,
  faceOwners: Int32Array | readonly number[],
  faceMetrics: Float64Array | readonly number[],
  options: RustUvHeatmapOptions,
): KernelResult<Uint8Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_uv_heatmap_rgba8 !== 'function') return missingExport('mk_uv_heatmap_rgba8');

  const ownersBytes = bytesOf(toInt32Array(faceOwners));
  const metricsBytes = bytesOf(toFloat64Array(faceMetrics));
  const colorsBytes = encodeHeatmapColors(options.colors);
  const totalStage =
    align8(ownersBytes.byteLength) + align8(metricsBytes.byteLength) + colorsBytes.byteLength + 24;
  const basePtr = align8(wasm.mk_scratch_ensure(totalStage));
  const mem = new Uint8Array(wasm.memory.buffer);
  const ownersPtr = ownersBytes.byteLength > 0 ? basePtr : 0;
  if (ownersBytes.byteLength > 0) mem.set(ownersBytes, ownersPtr);
  const metricsOff = align8(ownersBytes.byteLength);
  const metricsPtr = metricsBytes.byteLength > 0 ? basePtr + metricsOff : 0;
  if (metricsBytes.byteLength > 0) mem.set(metricsBytes, metricsPtr);
  const colorsOff = metricsOff + align8(metricsBytes.byteLength);
  const colorsPtr = colorsBytes.byteLength > 0 ? basePtr + colorsOff : 0;
  if (colorsBytes.byteLength > 0) mem.set(colorsBytes, colorsPtr);

  const metricId = options.metric === 'stretch' ? 1 : 0;
  const status = wasm.mk_uv_heatmap_rgba8(
    size >>> 0,
    metricId,
    options.limit ?? 2,
    ownersPtr,
    ownersBytes.byteLength,
    metricsPtr,
    metricsBytes.byteLength,
    colorsPtr,
    colorsBytes.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_uv_heatmap_rgba8 failed'));
  return ok(readLastBlobBytes(wasm));
}

function encodeHeatmapColors(colors: RustUvHeatmapColors | undefined): Uint8Array {
  if (colors === undefined) return new Uint8Array(0);
  const arr = new Float64Array([
    ...colors.blue,
    ...colors.white,
    ...colors.red,
    ...colors.green,
    ...colors.yellow,
    ...colors.magenta,
  ]);
  return bytesOf(arr);
}

// ---- Trim-Sheet Pixel/Grid Kernel Wrappers ------------------------------------------------

/** Copy and decode a sub-rectangle from a baked level-0 RGBA8 sheet into linear `Float64Array` RGBA texels. */
export function rustTrimCopyBaked(
  size: number,
  mapKind: RustTrimCopyMapKind,
  srcRgba8: Uint8Array,
  rect: readonly [number, number, number, number],
  palette: readonly RustTrimPaletteEntry[] = [],
): KernelResult<Float64Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_trim_copy_baked !== 'function') return missingExport('mk_trim_copy_baked');

  const palBytesLen = palette.length * 3;
  const palColorsLen = palette.length * 24;
  const payload = new Uint8Array(20 + palBytesLen + palColorsLen + srcRgba8.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, rect[0] >>> 0, true);
  dv.setUint32(4, rect[1] >>> 0, true);
  dv.setUint32(8, rect[2] >>> 0, true);
  dv.setUint32(12, rect[3] >>> 0, true);
  dv.setUint32(16, palette.length >>> 0, true);
  let off = 20;
  for (let i = 0; i < palette.length; i++) {
    const b = (palette[i] as RustTrimPaletteEntry).bytes;
    payload[off++] = b[0] & 0xff;
    payload[off++] = b[1] & 0xff;
    payload[off++] = b[2] & 0xff;
  }
  for (let i = 0; i < palette.length; i++) {
    const c = (palette[i] as RustTrimPaletteEntry).color;
    dv.setFloat64(off, c[0], true);
    dv.setFloat64(off + 8, c[1], true);
    dv.setFloat64(off + 16, c[2], true);
    off += 24;
  }
  payload.set(srcRgba8, off);

  const kindId = mapKind === 'baseColor' ? 1 : mapKind === 'materialId' ? 2 : 0;
  const ptr = stageBytes(wasm, payload);
  const status = wasm.mk_trim_copy_baked(size >>> 0, kindId, ptr, payload.byteLength);
  if (status < 0) return err(readKernelError(wasm, 'mk_trim_copy_baked failed'));
  const bytes = readLastBlobBytes(wasm);
  return ok(new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8));
}

/** Edge-pad one or more regions inside a square RGBA8 atlas (`Uint8Array`). */
export function rustTrimPadRegionRgba8(
  size: number,
  plane: Uint8Array,
  rects: readonly RustTrimPadRect[],
): KernelResult<Uint8Array> {
  return padRegionRaw(size, TRIM_PAD_FORMAT_RGBA8, plane, rects);
}

/** Edge-pad one or more regions inside a square RGBA `Float32Array` atlas. */
export function rustTrimPadRegionFloat32(
  size: number,
  plane: Float32Array,
  rects: readonly RustTrimPadRect[],
): KernelResult<Float32Array> {
  const res = padRegionRaw(size, TRIM_PAD_FORMAT_F32, bytesOf(plane), rects);
  if (!res.ok) return res;
  const b = res.value;
  return ok(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4));
}

/** Edge-pad one or more regions inside a square RGBA `Float64Array` atlas. */
export function rustTrimPadRegionFloat64(
  size: number,
  plane: Float64Array,
  rects: readonly RustTrimPadRect[],
): KernelResult<Float64Array> {
  const res = padRegionRaw(size, TRIM_PAD_FORMAT_F64, bytesOf(plane), rects);
  if (!res.ok) return res;
  const b = res.value;
  return ok(new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8));
}

/** Rasterize UV triangles (`6` `f64` values per triangle) into a `w * h` `Uint8Array` coverage mask. */
export function rustTrimRasterizeUv(
  size: number,
  rect: readonly [number, number, number, number],
  tileU: boolean,
  uvTriangles: Float64Array | readonly number[],
): KernelResult<Uint8Array> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_trim_rasterize_uv !== 'function') return missingExport('mk_trim_rasterize_uv');

  const raw = bytesOf(toFloat64Array(uvTriangles));
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_trim_rasterize_uv(
    size >>> 0,
    rect[0] >>> 0,
    rect[1] >>> 0,
    rect[2] >>> 0,
    rect[3] >>> 0,
    tileU ? 1 : 0,
    ptr,
    raw.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_trim_rasterize_uv failed'));
  return ok(readLastBlobBytes(wasm));
}

/** Compute tangent-space normals, 8-dir x 8-step horizon AO, height, and curvature maps from a sampled height grid. */
export function rustTrimHeightfieldMaps(
  width: number,
  height: number,
  heightGrid: Float32Array | readonly number[],
  params: RustTrimHeightfieldParams,
): KernelResult<RustTrimHeightfieldMaps> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_trim_heightfield_maps !== 'function') {
    return missingExport('mk_trim_heightfield_maps');
  }

  const gridBytes = bytesOf(toFloat32Array(heightGrid));
  const payload = new Uint8Array(52 + gridBytes.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setFloat64(0, params.ds, true);
  dv.setFloat64(8, params.dt, true);
  dv.setFloat64(16, params.heightRange, true);
  dv.setFloat64(24, params.aoDistance, true);
  dv.setFloat64(32, params.aoBiasDeg ?? 15, true);
  dv.setFloat64(40, params.curvatureRange ?? 0, true);
  dv.setUint32(48, params.tileU ? TRIM_HF_FLAG_TILE_U : 0, true);
  payload.set(gridBytes, 52);

  const ptr = stageBytes(wasm, payload);
  const status = wasm.mk_trim_heightfield_maps(width >>> 0, height >>> 0, ptr, payload.byteLength);
  if (status < 0) return err(readKernelError(wasm, 'mk_trim_heightfield_maps failed'));
  return decodeHeightfieldMaps(readLastBlobBytes(wasm), width, height);
}

function decodeHeightfieldMaps(
  blob: Uint8Array,
  width: number,
  height: number,
): KernelResult<RustTrimHeightfieldMaps> {
  const texels = width * height;
  const expected = 8 + texels * (12 + 4 + 4 + 4 + 8);
  if (blob.byteLength !== expected) {
    return err(
      new KernelError('kernel-internal', 'heightfieldMaps', 'unexpected heightfield blob length'),
    );
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const curvatureRange = dv.getFloat64(0, true);
  let off = 8;
  const normalsRgb = copyF32Slice(blob, off, texels * 3);
  off += texels * 12;
  const ao = copyF32Slice(blob, off, texels);
  off += texels * 4;
  const heightNorm = copyF32Slice(blob, off, texels);
  off += texels * 4;
  const curvatureNorm = copyF32Slice(blob, off, texels);
  off += texels * 4;
  const curvatureRaw = copyF64Slice(blob, off, texels);
  return ok({ normalsRgb, ao, heightNorm, curvatureNorm, curvatureRaw, curvatureRange });
}

function copyF32Slice(blob: Uint8Array, byteOffset: number, count: number): Float32Array {
  const copy = blob.slice(byteOffset, byteOffset + count * 4);
  return new Float32Array(copy.buffer, copy.byteOffset, count);
}

function copyF64Slice(blob: Uint8Array, byteOffset: number, count: number): Float64Array {
  const copy = blob.slice(byteOffset, byteOffset + count * 8);
  return new Float64Array(copy.buffer, copy.byteOffset, count);
}

/** Normalize raw signed curvature values using an explicit positive range or the 95th-percentile magnitude. */
export function rustTrimNormalizeCurvature(
  rawCurvature: Float64Array | readonly number[],
  curvatureRange = 0,
): KernelResult<RustTrimNormalizedCurvature> {
  const wasmRes = requireWasm();
  if (!wasmRes.ok) return wasmRes;
  const wasm = wasmRes.value;
  if (typeof wasm.mk_trim_normalize_curvature !== 'function') {
    return missingExport('mk_trim_normalize_curvature');
  }

  const raw = bytesOf(toFloat64Array(rawCurvature));
  const ptr = stageBytes(wasm, raw);
  const status = wasm.mk_trim_normalize_curvature(curvatureRange, ptr, raw.byteLength);
  if (status < 0) return err(readKernelError(wasm, 'mk_trim_normalize_curvature failed'));
  const blob = readLastBlobBytes(wasm);
  if (blob.byteLength < 8) {
    return err(new KernelError('kernel-internal', 'curvature', 'truncated curvature result'));
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const range = dv.getFloat64(0, true);
  const count = (blob.byteLength - 8) / 8;
  return ok({ values: copyF64Slice(blob, 8, count), range });
}

// ---- Live-Store Mesh Winding & Topology Query Wrappers ------------------------------------

/** Compute generalized winding number around `point` on a live `RustEditMesh` handle. */
export function rustMeshWindingNumber(
  mesh: RustEditMesh,
  point: readonly [number, number, number],
  faces?: Int32Array | readonly number[],
): KernelResult<number> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm as UvTrimWasmExports;
  if (typeof wasm.mk_mesh_winding_number !== 'function') {
    return missingExport('mk_mesh_winding_number');
  }

  let facesPtr = 0;
  let faceCount = 0;
  const useSubset = faces !== undefined ? 1 : 0;
  if (faces !== undefined) {
    const arr = toInt32Array(faces);
    facesPtr = stageBytes(wasm, bytesOf(arr));
    faceCount = arr.length;
  }
  const status = wasm.mk_mesh_winding_number(
    mesh.rawHandle,
    point[0],
    point[1],
    point[2],
    facesPtr,
    faceCount >>> 0,
    useSubset,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_mesh_winding_number failed'));
  const blob = readLastBlobBytes(wasm);
  if (blob.byteLength !== 8) {
    return err(new KernelError('kernel-internal', 'windingNumber', 'expected 8-byte f64 result'));
  }
  return ok(new DataView(blob.buffer, blob.byteOffset, 8).getFloat64(0, true));
}

/** Partition alive faces (or a face subset) into depth-first shells with closedness flags. */
export function rustMeshShells(
  mesh: RustEditMesh,
  faces?: Int32Array | readonly number[],
): KernelResult<RustMeshShells> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm as UvTrimWasmExports;
  if (typeof wasm.mk_mesh_shells !== 'function') return missingExport('mk_mesh_shells');

  let facesPtr = 0;
  let faceCount = 0;
  const useSubset = faces !== undefined ? 1 : 0;
  if (faces !== undefined) {
    const arr = toInt32Array(faces);
    facesPtr = stageBytes(wasm, bytesOf(arr));
    faceCount = arr.length;
  }
  const status = wasm.mk_mesh_shells(mesh.rawHandle, facesPtr, faceCount >>> 0, useSubset);
  if (status < 0) return err(readKernelError(wasm, 'mk_mesh_shells failed'));
  return decodeShellsBlob(readLastBlobBytes(wasm));
}

/** Partition alive faces (or a face subset) into vertex-connected components. */
export function rustMeshVertexComponents(
  mesh: RustEditMesh,
  options: RustMeshVertexComponentsOptions = {},
): KernelResult<Uint32Array[]> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm as UvTrimWasmExports;
  if (typeof wasm.mk_mesh_vertex_components !== 'function') {
    return missingExport('mk_mesh_vertex_components');
  }

  let facesPtr = 0;
  let faceCount = 0;
  let flags = (options.order ?? 'ascending') === 'ascending' ? TOPO_VC_FLAG_ASCENDING : 0;
  if (options.faces !== undefined) {
    const arr = toInt32Array(options.faces);
    facesPtr = stageBytes(wasm, bytesOf(arr));
    faceCount = arr.length;
    flags |= TOPO_VC_FLAG_USE_SUBSET;
  }
  const status = wasm.mk_mesh_vertex_components(
    mesh.rawHandle,
    facesPtr,
    faceCount >>> 0,
    flags >>> 0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_mesh_vertex_components failed'));
  return decodeU32Groups(readLastBlobBytes(wasm));
}

/** Return all alive faces reachable from `startFaces` across shared interior edges (sorted ascending). */
export function rustMeshEdgeConnectedFaces(
  mesh: RustEditMesh,
  startFaces: Int32Array | readonly number[],
): KernelResult<Uint32Array> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm as UvTrimWasmExports;
  if (typeof wasm.mk_mesh_edge_connected_faces !== 'function') {
    return missingExport('mk_mesh_edge_connected_faces');
  }

  const arr = toInt32Array(startFaces);
  const ptr = stageBytes(wasm, bytesOf(arr));
  const status = wasm.mk_mesh_edge_connected_faces(
    mesh.rawHandle,
    ptr,
    arr.length >>> 0,
    EDGE_MODE_FLOOD_FILL,
    0,
    0,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_mesh_edge_connected_faces failed'));
  const groups = decodeU32Groups(readLastBlobBytes(wasm));
  if (!groups.ok) return groups;
  return ok(groups.value[0] ?? new Uint32Array(0));
}

function encodeEdgeJoinRule(
  rule: RustEdgeJoinRule,
  order: 'ascending' | 'input',
  allFaces: boolean,
): { mode: number; param0: number; param1: number } {
  let param0 =
    (order === 'ascending' ? EDGE_FLAG_ASCENDING : 0) | (allFaces ? EDGE_FLAG_ALL_FACES : 0);
  if (rule.kind === 'any-shared') return { mode: EDGE_MODE_ANY_SHARED, param0, param1: 0 };
  if (rule.kind === 'no-seam') return { mode: EDGE_MODE_NO_SEAM, param0, param1: 0 };
  if (rule.kind === 'no-sharp') return { mode: EDGE_MODE_NO_SHARP, param0, param1: 0 };
  if (rule.kind === 'joined-corner') {
    param0 |= ((rule.channelId & 0xff) << 8) | (((rule.coordinates ?? 0) & 0xff) << 16);
    return { mode: EDGE_MODE_JOINED_CORNER, param0, param1: 0 };
  }
  if (rule.respectSeam ?? true) param0 |= EDGE_FLAG_RESPECT_SEAM;
  if (rule.respectSharp ?? true) param0 |= EDGE_FLAG_RESPECT_SHARP;
  return { mode: EDGE_MODE_NORMAL_ANGLE, param0, param1: rule.cosLimit };
}

/** Partition faces into edge-connected groups using the specified `rule` (matching `edgeConnectedFaces`). */
export function rustMeshEdgeConnectedFaceGroups(
  mesh: RustEditMesh,
  options: RustEdgeConnectedGroupsOptions,
): KernelResult<Uint32Array[]> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm as UvTrimWasmExports;
  if (typeof wasm.mk_mesh_edge_connected_faces !== 'function') {
    return missingExport('mk_mesh_edge_connected_faces');
  }

  const allFaces = options.faces === undefined;
  let facesPtr = 0;
  let faceCount = 0;
  if (options.faces !== undefined) {
    const arr = toInt32Array(options.faces);
    facesPtr = stageBytes(wasm, bytesOf(arr));
    faceCount = arr.length;
  }
  const { mode, param0, param1 } = encodeEdgeJoinRule(
    options.rule,
    options.order ?? 'input',
    allFaces,
  );
  const status = wasm.mk_mesh_edge_connected_faces(
    mesh.rawHandle,
    facesPtr,
    faceCount >>> 0,
    mode >>> 0,
    param0 >>> 0,
    param1,
  );
  if (status < 0) return err(readKernelError(wasm, 'mk_mesh_edge_connected_faces failed'));
  return decodeU32Groups(readLastBlobBytes(wasm));
}
