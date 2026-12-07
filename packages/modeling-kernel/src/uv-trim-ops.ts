import type { RustEditMesh } from './edit-mesh';
import { invokeModelingRpcRaw, WireEncoder } from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';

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

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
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
  const rectBytes = encodePadRects(rects);
  const req = new WireEncoder(16 + data.byteLength + rectBytes.byteLength)
    .u32(size >>> 0)
    .u32(format >>> 0)
    .u32(rects.length >>> 0)
    .blob(data)
    .bytes(rectBytes)
    .finish();
  return invokeModelingRpcRaw('rpc.uv_trim.trim_pad_region', req);
}

// ---- UV Diagnostic Texture Wrappers -------------------------------------------------------

/** Generate a deterministic RGBA8 UV checker texture matching `uvCheckerTexture`. */
export function rustUvCheckerRgba8(size = 1024, tileCount?: number): KernelResult<Uint8Array> {
  const cells = tileCount ?? Math.min(32, size);
  const req = new WireEncoder(8)
    .u32(size >>> 0)
    .u32(cells >>> 0)
    .finish();
  return invokeModelingRpcRaw('rpc.uv_trim.uv_checker_rgba8', req);
}

/** Rasterize UV triangles (`6` floats per triangle) into a dilated `size x size` `Int32Array` of face IDs. */
export function rustUvFaceOwners(
  size: number,
  uvTriangles: Float32Array | readonly number[],
  faceIds: Int32Array | readonly number[],
): KernelResult<Int32Array> {
  const uvBytes = bytesOf(toFloat32Array(uvTriangles));
  const faceBytes = bytesOf(toInt32Array(faceIds));
  const req = new WireEncoder(12 + uvBytes.byteLength + faceBytes.byteLength)
    .u32(size >>> 0)
    .blob(uvBytes)
    .blob(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.uv_face_owners', req);
  if (!res.ok) return res;
  const copy = res.value.slice();
  return ok(new Int32Array(copy.buffer, 0, copy.byteLength / 4));
}

/** Paint a UV density or stretch RGBA8 heatmap matching `uvHeatmapTexture` pixel-for-pixel. */
export function rustUvHeatmapRgba8(
  size: number,
  faceOwners: Int32Array | readonly number[],
  faceMetrics: Float64Array | readonly number[],
  options: RustUvHeatmapOptions,
): KernelResult<Uint8Array> {
  const ownersBytes = bytesOf(toInt32Array(faceOwners));
  const metricsBytes = bytesOf(toFloat64Array(faceMetrics));
  const colorsBytes = encodeHeatmapColors(options.colors);
  const metricId = options.metric === 'stretch' ? 1 : 0;
  const req = new WireEncoder(
    32 + ownersBytes.byteLength + metricsBytes.byteLength + colorsBytes.byteLength,
  )
    .u32(size >>> 0)
    .u32(metricId)
    .f64(options.limit ?? 2)
    .blob(ownersBytes)
    .blob(metricsBytes)
    .blob(colorsBytes)
    .finish();
  return invokeModelingRpcRaw('rpc.uv_trim.uv_heatmap_rgba8', req);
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
  const palBytesLen = palette.length * 3;
  const palColorsLen = palette.length * 24;
  const payload = new Uint8Array(8 + 20 + palBytesLen + palColorsLen + srcRgba8.byteLength);
  const dv = new DataView(payload.buffer);
  const kindId = mapKind === 'baseColor' ? 1 : mapKind === 'materialId' ? 2 : 0;
  dv.setUint32(0, size >>> 0, true);
  dv.setUint32(4, kindId >>> 0, true);
  dv.setUint32(8, rect[0] >>> 0, true);
  dv.setUint32(12, rect[1] >>> 0, true);
  dv.setUint32(16, rect[2] >>> 0, true);
  dv.setUint32(20, rect[3] >>> 0, true);
  dv.setUint32(24, palette.length >>> 0, true);
  let off = 28;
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

  const res = invokeModelingRpcRaw('rpc.uv_trim.trim_copy_baked', payload);
  if (!res.ok) return res;
  const copy = res.value.slice();
  return ok(new Float64Array(copy.buffer, 0, copy.byteLength / 8));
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
  const copy = res.value.slice();
  return ok(new Float32Array(copy.buffer, 0, copy.byteLength / 4));
}

/** Edge-pad one or more regions inside a square RGBA `Float64Array` atlas. */
export function rustTrimPadRegionFloat64(
  size: number,
  plane: Float64Array,
  rects: readonly RustTrimPadRect[],
): KernelResult<Float64Array> {
  const res = padRegionRaw(size, TRIM_PAD_FORMAT_F64, bytesOf(plane), rects);
  if (!res.ok) return res;
  const copy = res.value.slice();
  return ok(new Float64Array(copy.buffer, 0, copy.byteLength / 8));
}

/** Rasterize UV triangles (`6` `f64` values per triangle) into a `w * h` `Uint8Array` coverage mask. */
export function rustTrimRasterizeUv(
  size: number,
  rect: readonly [number, number, number, number],
  tileU: boolean,
  uvTriangles: Float64Array | readonly number[],
): KernelResult<Uint8Array> {
  const raw = bytesOf(toFloat64Array(uvTriangles));
  const req = new WireEncoder(24 + raw.byteLength)
    .u32(size >>> 0)
    .u32(rect[0] >>> 0)
    .u32(rect[1] >>> 0)
    .u32(rect[2] >>> 0)
    .u32(rect[3] >>> 0)
    .u32(tileU ? 1 : 0)
    .bytes(raw)
    .finish();
  return invokeModelingRpcRaw('rpc.uv_trim.trim_rasterize_uv', req);
}

/** Compute tangent-space normals, 8-dir x 8-step horizon AO, height, and curvature maps from a sampled height grid. */
export function rustTrimHeightfieldMaps(
  width: number,
  height: number,
  heightGrid: Float32Array | readonly number[],
  params: RustTrimHeightfieldParams,
): KernelResult<RustTrimHeightfieldMaps> {
  const gridBytes = bytesOf(toFloat32Array(heightGrid));
  const req = new WireEncoder(60 + gridBytes.byteLength)
    .u32(width >>> 0)
    .u32(height >>> 0)
    .f64(params.ds)
    .f64(params.dt)
    .f64(params.heightRange)
    .f64(params.aoDistance)
    .f64(params.aoBiasDeg ?? 15)
    .f64(params.curvatureRange ?? 0)
    .u32(params.tileU ? TRIM_HF_FLAG_TILE_U : 0)
    .bytes(gridBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.trim_heightfield_maps', req);
  if (!res.ok) return res;
  return decodeHeightfieldMaps(res.value, width, height);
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
  const raw = bytesOf(toFloat64Array(rawCurvature));
  const req = new WireEncoder(8 + raw.byteLength).f64(curvatureRange).bytes(raw).finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.trim_normalize_curvature', req);
  if (!res.ok) return res;
  const blob = res.value;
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
  const faceBytes = faces !== undefined ? bytesOf(toInt32Array(faces)) : new Uint8Array(0);
  const req = new WireEncoder(33 + faceBytes.byteLength)
    .u64(mesh.rawHandle)
    .vec3(point)
    .u8(faces !== undefined ? 1 : 0)
    .bytes(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.mesh_winding_number', req, mesh.wasm);
  if (!res.ok) return res;
  const blob = res.value;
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
  const faceBytes = faces !== undefined ? bytesOf(toInt32Array(faces)) : new Uint8Array(0);
  const req = new WireEncoder(9 + faceBytes.byteLength)
    .u64(mesh.rawHandle)
    .u8(faces !== undefined ? 1 : 0)
    .bytes(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.mesh_shells', req, mesh.wasm);
  if (!res.ok) return res;
  return decodeShellsBlob(res.value);
}

/** Partition alive faces (or a face subset) into vertex-connected components. */
export function rustMeshVertexComponents(
  mesh: RustEditMesh,
  options: RustMeshVertexComponentsOptions = {},
): KernelResult<Uint32Array[]> {
  if (mesh.isDisposed) return disposedMeshError();
  let flags = (options.order ?? 'ascending') === 'ascending' ? TOPO_VC_FLAG_ASCENDING : 0;
  let faceBytes: Uint8Array = new Uint8Array(0);
  if (options.faces !== undefined) {
    faceBytes = bytesOf(toInt32Array(options.faces));
    flags |= TOPO_VC_FLAG_USE_SUBSET;
  }
  const req = new WireEncoder(12 + faceBytes.byteLength)
    .u64(mesh.rawHandle)
    .u32(flags >>> 0)
    .bytes(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.mesh_vertex_components', req, mesh.wasm);
  if (!res.ok) return res;
  return decodeU32Groups(res.value);
}

/** Return all alive faces reachable from `startFaces` across shared interior edges (sorted ascending). */
export function rustMeshEdgeConnectedFaces(
  mesh: RustEditMesh,
  startFaces: Int32Array | readonly number[],
): KernelResult<Uint32Array> {
  if (mesh.isDisposed) return disposedMeshError();
  const faceBytes = bytesOf(toInt32Array(startFaces));
  const req = new WireEncoder(24 + faceBytes.byteLength)
    .u64(mesh.rawHandle)
    .u32(EDGE_MODE_FLOOD_FILL)
    .u32(0)
    .f64(0)
    .bytes(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.mesh_edge_connected_faces', req, mesh.wasm);
  if (!res.ok) return res;
  const groups = decodeU32Groups(res.value);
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
  const allFaces = options.faces === undefined;
  const faceBytes =
    options.faces !== undefined ? bytesOf(toInt32Array(options.faces)) : new Uint8Array(0);
  const { mode, param0, param1 } = encodeEdgeJoinRule(
    options.rule,
    options.order ?? 'input',
    allFaces,
  );
  const req = new WireEncoder(24 + faceBytes.byteLength)
    .u64(mesh.rawHandle)
    .u32(mode >>> 0)
    .u32(param0 >>> 0)
    .f64(param1)
    .bytes(faceBytes)
    .finish();
  const res = invokeModelingRpcRaw('rpc.uv_trim.mesh_edge_connected_faces', req, mesh.wasm);
  if (!res.ok) return res;
  return decodeU32Groups(res.value);
}
