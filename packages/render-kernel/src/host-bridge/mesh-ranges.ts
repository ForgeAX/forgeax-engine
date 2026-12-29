// Device-agnostic incremental mesh range classification and in-place stream/interleaved patching (#6146).
import type { MeshAsset } from '@forgeax/engine-types';
import type { KernelMeshVertexStreamDesc } from '../contract.js';
import type { KernelMeshAttributeWindowLike } from './vertex-streams.js';

export type MeshAttributeKey = keyof MeshAsset['attributes'];
export type MeshRangeTopology =
  | 'triangle-list'
  | 'triangle-strip'
  | 'line-list'
  | 'line-strip'
  | 'point-list';

export interface AssetRangeLike {
  readonly path: readonly string[];
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly byteStride?: number | undefined;
  readonly rowBytes?: number | undefined;
}

export interface AssetChangeLike {
  readonly stableKind?: string | undefined;
  readonly handle: unknown;
  readonly revision: number;
  readonly removed: boolean;
  readonly fields: readonly string[];
  readonly ranges: readonly AssetRangeLike[];
}

export interface AssetObserverBatchLike {
  readonly changes: readonly AssetChangeLike[];
  accept(): void;
}

export interface AssetObserverLike {
  read(): { readonly ok: true; readonly value: AssetObserverBatchLike } | { readonly ok: false };
  dispose(): void;
}

export interface DerivedVertexLayoutLike {
  readonly arrayStride: number;
  readonly attributes: readonly {
    readonly key: MeshAttributeKey;
    readonly offset: number;
    readonly byteLength: number;
  }[];
}

export interface MeshRangeLayoutHooks {
  getAttributeWindow(
    mesh: MeshAsset,
    key: MeshAttributeKey,
  ): KernelMeshAttributeWindowLike | undefined;
  deriveVertexLayout(attributes: MeshAsset['attributes']): DerivedVertexLayoutLike;
  decodeTangentFrame32(packed: number, out: Float32Array, dstOffset: number): void;
}

export type MeshSyncFallbackReason =
  | 'initial'
  | 'no-observer'
  | 'history-lost'
  | 'uninitialized'
  | 'removed'
  | 'field-change'
  | 'topology-or-layout-change'
  | 'unsupported-range-upload'
  | 'index-update-unsupported'
  | 'update-rejected'
  | 'dense-edit';

export interface EcsMeshSyncStats {
  readonly incrementalUpdates: number;
  readonly fullUploads: number;
  readonly unchangedChecks: number;
  readonly packedVertexBytes: number;
  readonly uploadedVertexBytes: number;
  readonly uploadedIndexBytes: number;
  /** Vertex-color and UV1 companion meshes. Each counter is a subset of its total above. */
  readonly companionFullUploads: number;
  readonly companionPackedVertexBytes: number;
  readonly companionUploadedVertexBytes: number;
  readonly companionUploadedIndexBytes: number;
  readonly rangeWriteCount: number;
  readonly lastFallbackReason: MeshSyncFallbackReason | undefined;
}

export interface MeshVertexInterval {
  readonly first: number;
  readonly end: number;
}

export interface MeshByteRange {
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface TrackedMeshLayoutSignature {
  readonly vertexStrideFloats?: number | undefined;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly indexIsUint32: boolean;
  readonly skinned: boolean;
  readonly hasVertexColors: boolean;
  readonly hasTangentFrame: boolean;
  readonly hasUv1: boolean;
  readonly extraUvKeys: readonly MeshAttributeKey[];
  readonly topology: MeshRangeTopology | undefined;
  readonly submeshKey: string;
  readonly sourceStrideBytes: number;
  readonly sourceAttributeStorage: MeshAsset['attributeStorage'];
  readonly useSplitStreams: boolean;
  readonly preferTangentFrame32: boolean;
  readonly canonicalInterleavedAlias: boolean;
}

export interface TrackedMeshBufferState {
  readonly signature: TrackedMeshLayoutSignature;
  readonly uploadVertices: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[] | undefined;
  readonly localAabb: Float32Array;
}

export type ClassifiedMeshDelta =
  | {
      readonly ok: true;
      readonly attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>;
      readonly indexByteRanges: readonly MeshByteRange[];
      readonly boundsChangedHint: boolean;
      readonly derivedInvalidated: boolean;
    }
  | { readonly ok: false; readonly reason: MeshSyncFallbackReason };

export interface PatchedMeshVertexResult {
  readonly packedBytes: number;
  readonly dirtyByteRanges: readonly MeshByteRange[];
  readonly dirtyBytes: number;
}

export const INCREMENTAL_VERTEX_DENSE_RATIO = 0.75;
export const INCREMENTAL_MAX_DISJOINT_WRITES = 32;

const ALLOWED_INCREMENTAL_FIELDS = new Set([
  'aabb',
  'collision',
  'distanceField',
  'cardLayout',
  'clusterLod',
]);
const DERIVED_GEOMETRY_FIELDS = new Set(['collision', 'distanceField', 'cardLayout', 'clusterLod']);
const EXTRA_UV_KEYS: readonly MeshAttributeKey[] = [
  'uv1',
  'uv2',
  'uv3',
  'uv4',
  'uv5',
  'uv6',
  'uv7',
];

const srgbChannelToLinear = (c: number): number => {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

export function mergePendingAssetChange(
  prev: AssetChangeLike,
  next: AssetChangeLike,
): AssetChangeLike {
  if (next.removed) return next;
  const fieldSet = new Set(prev.fields);
  for (let i = 0; i < next.fields.length; i++) {
    const f = next.fields[i];
    if (f !== undefined) fieldSet.add(f);
  }
  const fields = [...fieldSet];
  const mergedRanges = [
    ...prev.ranges.filter((r) => !fieldSet.has(r.path[0] ?? '')),
    ...next.ranges,
  ];
  return {
    stableKind: next.stableKind ?? prev.stableKind,
    handle: next.handle,
    revision: next.revision,
    removed: false,
    fields,
    ranges: mergedRanges,
  };
}

export function align4IndexSlice(
  indices: Uint16Array | Uint32Array,
  byteOffset: number,
  byteLength: number,
): Uint8Array {
  const view = new Uint8Array(indices.buffer, indices.byteOffset + byteOffset, byteLength);
  if ((byteLength & 3) === 0) return view;
  const padded = new Uint8Array((byteLength + 3) & ~3);
  padded.set(view);
  return padded;
}

function buildSubmeshSignature(mesh: MeshAsset): string {
  const subs = mesh.submeshes;
  if (subs === undefined || subs.length === 0) return '';
  let out = '';
  for (let i = 0; i < subs.length; i++) {
    const s = subs[i];
    if (s === undefined) continue;
    if (i > 0) out += ';';
    out += `${s.indexOffset}:${s.indexCount}:${s.vertexCount}:${s.materialSlot}:${s.topology ?? ''}`;
  }
  return out;
}

function collectActiveExtraUvKeys(
  mesh: MeshAsset,
  vertexCount: number,
  hooks: MeshRangeLayoutHooks,
): readonly MeshAttributeKey[] {
  const keys: MeshAttributeKey[] = [];
  for (let i = 0; i < EXTRA_UV_KEYS.length; i++) {
    const k = EXTRA_UV_KEYS[i];
    if (k === undefined) continue;
    const win = hooks.getAttributeWindow(mesh, k);
    if (win !== undefined && win.count >= vertexCount) keys.push(k);
  }
  return keys;
}

export function buildTrackedMeshSignature(
  mesh: MeshAsset,
  hooks: MeshRangeLayoutHooks,
  options: {
    readonly vertexStrideFloats?: number | undefined;
    readonly skinned: boolean;
    readonly hasVertexColors: boolean;
    readonly topology: MeshRangeTopology | undefined;
    readonly useSplitStreams: boolean;
    readonly preferTangentFrame32: boolean;
    readonly canonicalInterleavedAlias: boolean;
  },
): TrackedMeshLayoutSignature | undefined {
  const posWin = hooks.getAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count <= 0) return undefined;
  const vertexCount = posWin.count;
  const layout = hooks.deriveVertexLayout(mesh.attributes);
  if (layout.arrayStride <= 0) return undefined;
  return {
    vertexCount,
    indexCount: mesh.indices?.length ?? 0,
    indexIsUint32: mesh.indices instanceof Uint32Array,
    skinned: options.skinned,
    vertexStrideFloats: options.vertexStrideFloats,
    hasVertexColors: options.hasVertexColors,
    hasTangentFrame: hooks.getAttributeWindow(mesh, 'tangentFrame') !== undefined,
    hasUv1: mesh.attributes.uv1 !== undefined,
    extraUvKeys: collectActiveExtraUvKeys(mesh, vertexCount, hooks),
    topology: options.topology,
    submeshKey: buildSubmeshSignature(mesh),
    sourceStrideBytes: layout.arrayStride,
    sourceAttributeStorage: mesh.attributeStorage,
    useSplitStreams: options.useSplitStreams,
    preferTangentFrame32: options.preferTangentFrame32,
    canonicalInterleavedAlias: options.canonicalInterleavedAlias,
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function matchesTrackedMeshSignature(
  mesh: MeshAsset,
  sig: TrackedMeshLayoutSignature,
  topology: MeshRangeTopology | undefined,
  hooks: MeshRangeLayoutHooks,
): boolean {
  const posWin = hooks.getAttributeWindow(mesh, 'position');
  if (posWin === undefined || posWin.count !== sig.vertexCount) return false;
  if ((mesh.indices?.length ?? 0) !== sig.indexCount) return false;
  if (mesh.indices instanceof Uint32Array !== sig.indexIsUint32) return false;
  if (mesh.attributeStorage !== sig.sourceAttributeStorage) return false;
  if (topology !== sig.topology) return false;
  if (buildSubmeshSignature(mesh) !== sig.submeshKey) return false;
  const layout = hooks.deriveVertexLayout(mesh.attributes);
  if (layout.arrayStride !== sig.sourceStrideBytes) return false;
  const skinned =
    hooks.getAttributeWindow(mesh, 'skinIndex') !== undefined &&
    hooks.getAttributeWindow(mesh, 'skinWeight') !== undefined;
  if (skinned !== sig.skinned) return false;
  if ((hooks.getAttributeWindow(mesh, 'color') !== undefined) !== sig.hasVertexColors) return false;
  if ((hooks.getAttributeWindow(mesh, 'tangentFrame') !== undefined) !== sig.hasTangentFrame)
    return false;
  if ((mesh.attributes.uv1 !== undefined) !== sig.hasUv1) return false;
  if (!stringArraysEqual(collectActiveExtraUvKeys(mesh, sig.vertexCount, hooks), sig.extraUvKeys))
    return false;
  return true;
}

function coalesceVertexIntervals(intervals: MeshVertexInterval[]): readonly MeshVertexInterval[] {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a.first - b.first || a.end - b.end);
  const out: MeshVertexInterval[] = [];
  let curFirst = (intervals[0] as MeshVertexInterval).first;
  let curEnd = (intervals[0] as MeshVertexInterval).end;
  for (let i = 1; i < intervals.length; i++) {
    const next = intervals[i] as MeshVertexInterval;
    if (next.first <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      out.push({ first: curFirst, end: curEnd });
      curFirst = next.first;
      curEnd = next.end;
    }
  }
  out.push({ first: curFirst, end: curEnd });
  return out;
}

export function coalesceByteRanges(ranges: MeshByteRange[]): readonly MeshByteRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.byteOffset - b.byteOffset || a.byteLength - b.byteLength);
  const out: MeshByteRange[] = [];
  let curStart = (ranges[0] as MeshByteRange).byteOffset;
  let curEnd = curStart + (ranges[0] as MeshByteRange).byteLength;
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i] as MeshByteRange;
    const nextEnd = next.byteOffset + next.byteLength;
    if (next.byteOffset <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      out.push({ byteOffset: curStart, byteLength: curEnd - curStart });
      curStart = next.byteOffset;
      curEnd = nextEnd;
    }
  }
  out.push({ byteOffset: curStart, byteLength: curEnd - curStart });
  return out;
}

function addAttributeInterval(
  map: Map<MeshAttributeKey, MeshVertexInterval[]>,
  key: MeshAttributeKey,
  first: number,
  end: number,
): void {
  if (end <= first) return;
  let list = map.get(key);
  if (list === undefined) {
    list = [];
    map.set(key, list);
  }
  list.push({ first, end });
}

function parseVertexRangeIntoAttributes(
  range: AssetRangeLike,
  layout: DerivedVertexLayoutLike,
  vertexCount: number,
  attrMap: Map<MeshAttributeKey, MeshVertexInterval[]>,
): boolean {
  const stride = layout.arrayStride;
  if (stride <= 0 || range.byteLength <= 0) return false;
  if (range.byteStride === stride && range.rowBytes !== undefined) {
    const rowBytes = range.rowBytes;
    const colStart = range.byteOffset % stride;
    const colEnd = colStart + rowBytes;
    const first = Math.floor(range.byteOffset / stride);
    const rows = (range.byteLength - rowBytes) / stride + 1;
    if (
      !Number.isSafeInteger(rows) ||
      rows <= 0 ||
      first < 0 ||
      first + rows > vertexCount ||
      colEnd > stride
    ) {
      return false;
    }
    const end = first + rows;
    let matched = false;
    for (const attr of layout.attributes) {
      if (attr.offset < colEnd && attr.offset + attr.byteLength > colStart) {
        addAttributeInterval(attrMap, attr.key, first, end);
        matched = true;
      }
    }
    return matched;
  }
  if (range.byteStride === undefined || range.byteStride === range.rowBytes) {
    const first = Math.floor(range.byteOffset / stride);
    const end = Math.ceil((range.byteOffset + range.byteLength) / stride);
    if (first < 0 || end > vertexCount || end <= first) return false;
    for (const attr of layout.attributes) {
      addAttributeInterval(attrMap, attr.key, first, end);
    }
    return true;
  }
  return false;
}

function classifySingleChangeRange(
  range: AssetRangeLike,
  layout: ReturnType<MeshRangeLayoutHooks['deriveVertexLayout']>,
  vertexCount: number,
  totalIndexBytes: number,
  rawAttrMap: Map<MeshAttributeKey, MeshVertexInterval[]>,
  rawIndexRanges: MeshByteRange[],
): MeshSyncFallbackReason | undefined {
  if (range.path.length === 1 && range.path[0] === 'indices') {
    if (
      range.byteStride !== undefined ||
      range.byteOffset < 0 ||
      range.byteLength <= 0 ||
      range.byteOffset + range.byteLength > totalIndexBytes
    ) {
      return 'field-change';
    }
    const alignedStart = range.byteOffset & ~3;
    const alignedEnd = Math.min(totalIndexBytes, (range.byteOffset + range.byteLength + 3) & ~3);
    if (alignedEnd > alignedStart) {
      rawIndexRanges.push({ byteOffset: alignedStart, byteLength: alignedEnd - alignedStart });
    }
    return undefined;
  }
  if (range.path.length === 1 && range.path[0] === 'vertices') {
    return parseVertexRangeIntoAttributes(range, layout, vertexCount, rawAttrMap)
      ? undefined
      : 'field-change';
  }
  if (range.path.length === 2 && range.path[0] === 'attributes') {
    const attrKey = range.path[1] as MeshAttributeKey | undefined;
    const attr = layout.attributes.find((a) => a.key === attrKey);
    if (attr === undefined || attr.byteLength <= 0 || range.byteLength <= 0) {
      return 'topology-or-layout-change';
    }
    const first = Math.floor(range.byteOffset / attr.byteLength);
    const end = Math.ceil((range.byteOffset + range.byteLength) / attr.byteLength);
    if (first < 0 || end > vertexCount || end <= first) return 'field-change';
    addAttributeInterval(rawAttrMap, attr.key, first, end);
    return undefined;
  }
  return 'field-change';
}
export function classifyMeshDelta(
  mesh: MeshAsset,
  change: AssetChangeLike,
  sig: TrackedMeshLayoutSignature,
  topology: MeshRangeTopology | undefined,
  hooks: MeshRangeLayoutHooks,
): ClassifiedMeshDelta {
  if (change.removed) return { ok: false, reason: 'removed' };
  let boundsChangedHint = false;
  let derivedInvalidated = false;
  for (let i = 0; i < change.fields.length; i++) {
    const field = change.fields[i];
    if (field === undefined) continue;
    if (!ALLOWED_INCREMENTAL_FIELDS.has(field)) return { ok: false, reason: 'field-change' };
    if (field === 'aabb') boundsChangedHint = true;
    if (DERIVED_GEOMETRY_FIELDS.has(field)) derivedInvalidated = true;
  }
  if (!matchesTrackedMeshSignature(mesh, sig, topology, hooks)) {
    return { ok: false, reason: 'topology-or-layout-change' };
  }
  if (sig.preferTangentFrame32) {
    return { ok: false, reason: 'unsupported-range-upload' };
  }
  const layout = hooks.deriveVertexLayout(mesh.attributes);
  const rawAttrMap = new Map<MeshAttributeKey, MeshVertexInterval[]>();
  const rawIndexRanges: MeshByteRange[] = [];
  const totalIndexBytes = mesh.indices?.byteLength ?? 0;

  for (const range of change.ranges) {
    const bad = classifySingleChangeRange(
      range,
      layout,
      sig.vertexCount,
      totalIndexBytes,
      rawAttrMap,
      rawIndexRanges,
    );
    if (bad) return { ok: false, reason: bad };
  }

  // Repack the resource before writing any range when its one-hot proof can change.
  if (
    sig.vertexStrideFloats !== undefined &&
    (rawAttrMap.has('skinWeight') || rawAttrMap.has('skinIndex'))
  ) {
    return { ok: false, reason: 'topology-or-layout-change' };
  }
  const attributeIntervals = new Map<MeshAttributeKey, readonly MeshVertexInterval[]>();
  for (const [key, list] of rawAttrMap) {
    attributeIntervals.set(key, coalesceVertexIntervals(list));
  }
  return {
    ok: true,
    attributeIntervals,
    indexByteRanges: coalesceByteRanges(rawIndexRanges),
    boundsChangedHint,
    derivedInvalidated,
  };
}

function mergeIntervalsFromKeys(
  map: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  keys: readonly MeshAttributeKey[],
): readonly MeshVertexInterval[] {
  const combined: MeshVertexInterval[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === undefined) continue;
    const list = map.get(k);
    if (list !== undefined) {
      for (let j = 0; j < list.length; j++) combined.push(list[j] as MeshVertexInterval);
    }
  }
  return coalesceVertexIntervals(combined);
}

function mergeAllAttributeIntervals(
  map: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
): readonly MeshVertexInterval[] {
  const combined: MeshVertexInterval[] = [];
  for (const list of map.values()) {
    for (let i = 0; i < list.length; i++) combined.push(list[i] as MeshVertexInterval);
  }
  return coalesceVertexIntervals(combined);
}

function writeColorIntervals(
  target: Float32Array,
  targetBase: number,
  targetStride: number,
  targetOffset: number,
  encodeAlphaTag: boolean,
  win: KernelMeshAttributeWindowLike,
  intervals: readonly MeshVertexInterval[],
): number {
  const scale =
    win.data instanceof Uint8Array ? 1 / 255 : win.data instanceof Uint16Array ? 1 / 65535 : 1;
  const srgbBytes = win.data instanceof Uint8Array || win.data instanceof Uint16Array;
  let packedVertices = 0;
  for (let r = 0; r < intervals.length; r++) {
    const { first, end } = intervals[r] as MeshVertexInterval;
    packedVertices += end - first;
    for (let v = first; v < end; v++) {
      const src = win.offset + v * win.stride;
      const rRaw = (win.data[src] ?? 1) * scale;
      const gRaw = win.components >= 2 ? (win.data[src + 1] ?? 1) * scale : rRaw;
      const bRaw = win.components >= 3 ? (win.data[src + 2] ?? 1) * scale : rRaw;
      const aRaw = Math.max(
        0,
        Math.min(1, win.components >= 4 ? (win.data[src + 3] ?? 1) * scale : 1),
      );
      const dst = targetBase + v * targetStride + targetOffset;
      target[dst] = srgbBytes ? srgbChannelToLinear(rRaw) : rRaw;
      target[dst + 1] = srgbBytes ? srgbChannelToLinear(gRaw) : gRaw;
      target[dst + 2] = srgbBytes ? srgbChannelToLinear(bRaw) : bRaw;
      target[dst + 3] = encodeAlphaTag ? 3.0 + aRaw : aRaw;
    }
  }
  return packedVertices * 16;
}

function writeStridedFloatComponents(
  target: Float32Array,
  targetBase: number,
  targetStride: number,
  targetOffset: number,
  win: KernelMeshAttributeWindowLike,
  intervals: readonly MeshVertexInterval[],
  count: 2 | 3 | 4,
  defaults: readonly [number, number, number, number] = [0, 0, 0, 1],
): number {
  const { data, offset, stride, components } = win;
  let verts = 0;
  for (const { first, end } of intervals) {
    verts += end - first;
    for (let v = first; v < end; v++) {
      const s = offset + v * stride;
      const d = targetBase + v * targetStride + targetOffset;
      target[d] = data[s] ?? defaults[0];
      target[d + 1] = data[s + 1] ?? defaults[1];
      if (count >= 3) target[d + 2] = data[s + 2] ?? defaults[2];
      if (count === 4) target[d + 3] = components >= 4 ? (data[s + 3] ?? defaults[3]) : defaults[3];
    }
  }
  return verts * count * 4;
}

function appendIntervalDirtyRanges(
  dirty: MeshByteRange[],
  intervals: readonly MeshVertexInterval[],
  baseFloats: number,
  strideFloats: number,
): void {
  for (const { first, end } of intervals) {
    dirty.push({
      byteOffset: (baseFloats + first * strideFloats) * 4,
      byteLength: (end - first) * strideFloats * 4,
    });
  }
}

function patchSplitNormalTangentSection(
  target: Float32Array,
  ntBase: number,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
  dirty: MeshByteRange[],
): number {
  const ntIntervals = mergeIntervalsFromKeys(attributeIntervals, [
    'normal',
    'tangent',
    'tangentFrame',
  ]);
  if (ntIntervals.length === 0) return 0;
  let packedBytes = 0;
  const normWin = hooks.getAttributeWindow(mesh, 'normal');
  const tanWin = hooks.getAttributeWindow(mesh, 'tangent');
  const tfWin = hooks.getAttributeWindow(mesh, 'tangentFrame');
  const tfIntervals = attributeIntervals.get('tangentFrame');
  if (tfIntervals && tfWin && (!normWin || !tanWin)) {
    for (const { first, end } of tfIntervals) {
      for (let v = first; v < end; v++) {
        hooks.decodeTangentFrame32(
          (tfWin.data[tfWin.offset + v * tfWin.stride] ?? 0) >>> 0,
          target,
          ntBase + v * 7,
        );
      }
      packedBytes += (end - first) * 28;
    }
  }
  const normIntervals = attributeIntervals.get('normal');
  if (normIntervals && normWin) {
    packedBytes += writeStridedFloatComponents(
      target,
      ntBase,
      7,
      0,
      normWin,
      normIntervals,
      3,
      [0, 1, 0, 1],
    );
  }
  const tanIntervals = attributeIntervals.get('tangent');
  if (tanIntervals && tanWin) {
    packedBytes += writeStridedFloatComponents(
      target,
      ntBase,
      7,
      3,
      tanWin,
      tanIntervals,
      4,
      [1, 0, 0, 1],
    );
  }
  appendIntervalDirtyRanges(dirty, ntIntervals, ntBase, 7);
  return packedBytes;
}

function patchSplitExtraUvsSection(
  target: Float32Array,
  extraBase: number,
  extraUvKeys: readonly MeshAttributeKey[],
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
  dirty: MeshByteRange[],
): number {
  if (extraUvKeys.length === 0) return 0;
  const extraIntervals = mergeIntervalsFromKeys(attributeIntervals, extraUvKeys);
  if (extraIntervals.length === 0) return 0;
  const strideFloats = extraUvKeys.length * 2;
  let packedBytes = 0;
  for (let a = 0; a < extraUvKeys.length; a++) {
    const key = extraUvKeys[a];
    if (!key) continue;
    const intervals = attributeIntervals.get(key);
    const win = intervals?.length ? hooks.getAttributeWindow(mesh, key) : undefined;
    if (intervals && win) {
      packedBytes += writeStridedFloatComponents(
        target,
        extraBase,
        strideFloats,
        a * 2,
        win,
        intervals,
        2,
      );
    }
  }
  appendIntervalDirtyRanges(dirty, extraIntervals, extraBase, strideFloats);
  return packedBytes;
}

function patchLegacySplitStreamsInPlace(
  state: TrackedMeshBufferState,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): PatchedMeshVertexResult {
  const target = state.uploadVertices;
  const vertexCount = state.signature.vertexCount;
  const dirty: MeshByteRange[] = [];
  let packedBytes = 0;

  const posIntervals = attributeIntervals.get('position');
  const posWin = posIntervals?.length ? hooks.getAttributeWindow(mesh, 'position') : undefined;
  if (posIntervals && posWin) {
    packedBytes += writeStridedFloatComponents(target, 0, 3, 0, posWin, posIntervals, 3);
    appendIntervalDirtyRanges(dirty, posIntervals, 0, 3);
  }
  packedBytes += patchSplitNormalTangentSection(
    target,
    vertexCount * 3,
    mesh,
    attributeIntervals,
    hooks,
    dirty,
  );

  const uvIntervals = attributeIntervals.get('uv');
  const uvWin = uvIntervals?.length ? hooks.getAttributeWindow(mesh, 'uv') : undefined;
  if (uvIntervals && uvWin) {
    packedBytes += writeStridedFloatComponents(
      target,
      vertexCount * 10,
      2,
      0,
      uvWin,
      uvIntervals,
      2,
    );
    appendIntervalDirtyRanges(dirty, uvIntervals, vertexCount * 10, 2);
  }
  if (state.signature.hasVertexColors) {
    const colIntervals = attributeIntervals.get('color');
    const colWin = colIntervals?.length ? hooks.getAttributeWindow(mesh, 'color') : undefined;
    if (colIntervals && colWin) {
      packedBytes += writeColorIntervals(
        target,
        vertexCount * 12,
        4,
        0,
        false,
        colWin,
        colIntervals,
      );
      appendIntervalDirtyRanges(dirty, colIntervals, vertexCount * 12, 4);
    }
  }
  packedBytes += patchSplitExtraUvsSection(
    target,
    vertexCount * (state.signature.hasVertexColors ? 16 : 12),
    state.signature.extraUvKeys,
    mesh,
    attributeIntervals,
    hooks,
    dirty,
  );
  const coalesced = coalesceByteRanges(dirty);
  let dirtyBytes = 0;
  for (const r of coalesced) dirtyBytes += r.byteLength;
  return { packedBytes, dirtyByteRanges: coalesced, dirtyBytes };
}

function decodeInterleavedTangentFrames(
  target: Float32Array,
  rowStride: number,
  hasVertexColors: boolean,
  tfWin: KernelMeshAttributeWindowLike,
  tfIntervals: readonly MeshVertexInterval[],
  hooks: MeshRangeLayoutHooks,
): number {
  const tmp = new Float32Array(7);
  let verts = 0;
  for (const { first, end } of tfIntervals) {
    verts += end - first;
    for (let v = first; v < end; v++) {
      hooks.decodeTangentFrame32((tfWin.data[tfWin.offset + v * tfWin.stride] ?? 0) >>> 0, tmp, 0);
      const d = v * rowStride;
      target[d + 3] = tmp[0] ?? 0;
      target[d + 4] = tmp[1] ?? 0;
      target[d + 5] = tmp[2] ?? 0;
      if (!hasVertexColors) {
        target[d + 8] = tmp[3] ?? 0;
        target[d + 9] = tmp[4] ?? 0;
        target[d + 10] = tmp[5] ?? 0;
        target[d + 11] = tmp[6] ?? 0;
      }
    }
  }
  return verts * 28;
}

function patchInterleavedBase12Intervals(
  target: Float32Array,
  rowStride: number,
  mesh: MeshAsset,
  hasVertexColors: boolean,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): number {
  let packedBytes = 0;
  const posIntervals = attributeIntervals.get('position');
  const posWin = posIntervals ? hooks.getAttributeWindow(mesh, 'position') : undefined;
  if (posIntervals && posWin) {
    packedBytes += writeStridedFloatComponents(target, 0, rowStride, 0, posWin, posIntervals, 3);
  }
  const normWin = hooks.getAttributeWindow(mesh, 'normal');
  const tanWin = hooks.getAttributeWindow(mesh, 'tangent');
  const tfWin = hooks.getAttributeWindow(mesh, 'tangentFrame');
  const tfIntervals = attributeIntervals.get('tangentFrame');
  if (tfIntervals && tfWin && (!normWin || !tanWin)) {
    packedBytes += decodeInterleavedTangentFrames(
      target,
      rowStride,
      hasVertexColors,
      tfWin,
      tfIntervals,
      hooks,
    );
  }
  const normIntervals = attributeIntervals.get('normal');
  if (normIntervals && normWin) {
    packedBytes += writeStridedFloatComponents(
      target,
      0,
      rowStride,
      3,
      normWin,
      normIntervals,
      3,
      [0, 1, 0, 1],
    );
  }
  const uvIntervals = attributeIntervals.get('uv');
  const uvWin = uvIntervals ? hooks.getAttributeWindow(mesh, 'uv') : undefined;
  if (uvIntervals && uvWin) {
    packedBytes += writeStridedFloatComponents(target, 0, rowStride, 6, uvWin, uvIntervals, 2);
  }
  if (hasVertexColors) {
    const colIntervals = attributeIntervals.get('color');
    const colWin = colIntervals ? hooks.getAttributeWindow(mesh, 'color') : undefined;
    if (colIntervals && colWin) {
      packedBytes += writeColorIntervals(target, 0, rowStride, 8, true, colWin, colIntervals);
    }
  } else {
    const tanIntervals = attributeIntervals.get('tangent');
    if (tanIntervals && tanWin) {
      packedBytes += writeStridedFloatComponents(
        target,
        0,
        rowStride,
        8,
        tanWin,
        tanIntervals,
        4,
        [1, 0, 0, 1],
      );
    }
  }
  return packedBytes;
}

function patchSkinnedJointsAndWeights(
  target: Float32Array,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): number {
  let packedBytes = 0;
  const jointIntervals = attributeIntervals.get('skinIndex');
  const jointWin = jointIntervals ? hooks.getAttributeWindow(mesh, 'skinIndex') : undefined;
  if (jointIntervals && jointWin) {
    packedBytes += writeStridedFloatComponents(
      target,
      0,
      20,
      12,
      jointWin,
      jointIntervals,
      4,
      [0, 0, 0, 0],
    );
  }
  const weightIntervals = attributeIntervals.get('skinWeight');
  const weightWin = weightIntervals ? hooks.getAttributeWindow(mesh, 'skinWeight') : undefined;
  if (weightIntervals && weightWin) {
    const wScale =
      weightWin.data instanceof Uint8Array
        ? 1 / 255
        : weightWin.data instanceof Uint16Array
          ? 1 / 65535
          : 1;
    for (const { first, end } of weightIntervals) {
      for (let v = first; v < end; v++) {
        const wb = weightWin.offset + v * weightWin.stride;
        const [w0, w1, w2, w3] = [
          (weightWin.data[wb] ?? 0) * wScale,
          (weightWin.data[wb + 1] ?? 0) * wScale,
          (weightWin.data[wb + 2] ?? 0) * wScale,
          (weightWin.data[wb + 3] ?? 0) * wScale,
        ];
        const wSum = w0 + w1 + w2 + w3;
        const inv = wSum > 1e-6 ? 1 / wSum : 0;
        const d = v * 20 + 16;
        target[d] = inv > 0 ? w0 * inv : 1;
        target[d + 1] = w1 * inv;
        target[d + 2] = w2 * inv;
        target[d + 3] = w3 * inv;
      }
      packedBytes += (end - first) * 16;
    }
  }
  return packedBytes;
}

function patchInterleavedVerticesInPlace(
  state: TrackedMeshBufferState,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): PatchedMeshVertexResult {
  const target = state.uploadVertices;
  const skinned = state.signature.skinned;
  const rowStride = state.signature.vertexStrideFloats ?? (skinned ? 20 : 12);
  const rowBytes = rowStride * 4;
  let packedBytes = 0;

  if (!state.signature.canonicalInterleavedAlias || target !== mesh.vertices) {
    packedBytes += patchInterleavedBase12Intervals(
      target,
      rowStride,
      mesh,
      state.signature.hasVertexColors,
      attributeIntervals,
      hooks,
    );
    if (skinned && rowStride === 20)
      packedBytes += patchSkinnedJointsAndWeights(target, mesh, attributeIntervals, hooks);
  }
  const rowIntervals = mergeAllAttributeIntervals(attributeIntervals);
  const dirty: MeshByteRange[] = [];
  // The interleaved uniform fallback and legacy skinned buffers both carry
  // auxiliary UVs immediately after the last complete base row.
  if (state.vertexStreams?.some((s) => s.offset === state.signature.vertexCount * rowBytes)) {
    packedBytes += patchSplitExtraUvsSection(
      target,
      state.signature.vertexCount * rowStride,
      state.signature.extraUvKeys,
      mesh,
      attributeIntervals,
      hooks,
      dirty,
    );
  }
  for (const { first, end } of rowIntervals) {
    dirty.push({ byteOffset: first * rowBytes, byteLength: (end - first) * rowBytes });
  }
  const coalesced = coalesceByteRanges(dirty);
  let dirtyBytes = 0;
  for (const r of coalesced) dirtyBytes += r.byteLength;
  return { packedBytes, dirtyByteRanges: coalesced, dirtyBytes };
}

export function patchTrackedMeshVertexRanges(
  state: TrackedMeshBufferState,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): PatchedMeshVertexResult {
  if (attributeIntervals.size === 0) {
    return { packedBytes: 0, dirtyByteRanges: [], dirtyBytes: 0 };
  }
  return state.signature.useSplitStreams
    ? patchLegacySplitStreamsInPlace(state, mesh, attributeIntervals, hooks)
    : patchInterleavedVerticesInPlace(state, mesh, attributeIntervals, hooks);
}

export function patchLegacyVertexColorInterleavedInPlace(
  target: Float32Array,
  mesh: MeshAsset,
  attributeIntervals: ReadonlyMap<MeshAttributeKey, readonly MeshVertexInterval[]>,
  hooks: MeshRangeLayoutHooks,
): void {
  if (attributeIntervals.size === 0) return;
  patchInterleavedBase12Intervals(target, 12, mesh, true, attributeIntervals, hooks);
}
