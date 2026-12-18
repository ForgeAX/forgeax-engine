// WGSL shaders and explicit bind-group layouts for:
// 1. visibility-raster (both native primitive-index and manual-index vertex_index/3u fallback)
// 2. material-bin-clear, material-bin-count, material-bin-reserve (16B 2D args), material-bin-scatter (with assertRange fault bits)
// 3. deterministic fixed-value Compact GBuffer compute shader (Unit 2 verification & isolated binning audit)

import { STANDARD_GBUFFER_OUTPUT_WGSL, STANDARD_GBUFFER_WGSL } from '../../embedded-wgsl.js';
import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import {
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../kernel-primitives.js';
import { KERNEL_SCENE_OBJECT, KERNEL_STANDARD_VIEW_UNIFORM } from '../shared-shaders.js';
import {
  VISIBILITY_INDEX_KIND_NONE,
  VISIBILITY_INDEX_KIND_UINT16,
  VISIBILITY_INDEX_KIND_UINT32,
  VISIBILITY_LAYOUT_BASE_MASK,
  VISIBILITY_LAYOUT_FLAG_LEGACY_SPLIT_STREAMS,
} from './barycentric-derivatives-wgsl.js';
import {
  type CompactShadeHdrStorageFormat,
  VISIBILITY_SHADE_BINDING_BIN_META,
  VISIBILITY_SHADE_BINDING_DRAW_ROWS,
  VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
  VISIBILITY_SHADE_BINDING_OUT_HDR,
  VISIBILITY_SHADE_BINDING_SHADE_UNIFORM,
  VISIBILITY_SHADE_BINDING_WORK_ITEMS,
  VISIBILITY_SHADE_WORKGROUP_SIZE,
} from './compact-shade-shader.js';

export const VISIBILITY_BINNING_UNIFORM_BYTES = 32;

export interface VisibilityBinningUniformInput {
  readonly viewOriginX: number;
  readonly viewOriginY: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly binCount: number;
  readonly maxWorkgroupsPerDim: number;
  readonly totalPixels: number;
}

export function packVisibilityBinningUniform(
  input: VisibilityBinningUniformInput,
  out?: Uint32Array,
): Uint32Array {
  const words = out !== undefined && out.length >= 8 ? out : new Uint32Array(8);
  words[0] = Math.max(0, input.viewOriginX | 0) >>> 0;
  words[1] = Math.max(0, input.viewOriginY | 0) >>> 0;
  words[2] = Math.max(1, input.viewWidth | 0) >>> 0;
  words[3] = Math.max(1, input.viewHeight | 0) >>> 0;
  words[4] = Math.max(0, input.binCount | 0) >>> 0;
  words[5] = Math.max(1, input.maxWorkgroupsPerDim | 0) >>> 0;
  words[6] = Math.max(1, input.totalPixels | 0) >>> 0;
  words[7] = 0;
  return words;
}

const WGSL_DRAW_ROW_AND_MESH_SLICE = /* wgsl */ `
struct DrawRow {
  bin: u32,
  meshSlice: u32,
  instanceRow: u32,
  materialRow: u32,
}

struct MeshSlice {
  vertexByteBase: u32,
  vertexStride: u32,
  vertexCount: u32,
  indexByteBase: u32,
  indexCount: u32,
  indexKind: u32,
  baseVertex: i32,
  layoutId: u32,
}
`;

const GPU_STAGE_VERTEX = 0x1;
const GPU_STAGE_COMPUTE = 0x4;

export const VISIBILITY_RASTER_PRIMITIVE_INDEX_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
];

export function buildVisibilityRasterPrimitiveIndexWgsl(): string {
  return /* wgsl */ `enable primitive_index;

${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
${WGSL_DRAW_ROW_AND_MESH_SLICE}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> s_draw_rows: array<DrawRow>;
@group(0) @binding(2) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(3) var<uniform> u_raster_draw: vec4<u32>;

struct VsOut {
  @builtin(position) clip_pos: vec4<f32>,
  @location(0) @interpolate(flat) row: u32,
  @location(1) @interpolate(flat) bin: u32,
}

struct VisibilityOut {
  @location(0) hit: vec2<u32>,
  @location(1) mask: u32,
}

@vertex
fn vs_visibility(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  var out: VsOut;
  let row = u_raster_draw.x + inst;
  if (row >= arrayLength(&s_draw_rows)) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let dr = s_draw_rows[row];
  if (dr.instanceRow >= arrayLength(&s_objects)) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let world = s_objects[dr.instanceRow].world;
  out.clip_pos = u_view.view_proj * (world * vec4<f32>(pos, 1.0));
  out.row = row;
  out.bin = dr.bin;
  return out;
}

@fragment
fn fs_visibility(
  @location(0) @interpolate(flat) row: u32,
  @location(1) @interpolate(flat) bin: u32,
  @builtin(primitive_index) tri: u32,
) -> VisibilityOut {
  return VisibilityOut(vec2<u32>(row + 1u, tri), bin + 1u);
}
`;
}

export const VISIBILITY_RASTER_MANUAL_INDEX_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
];

export function buildVisibilityRasterManualIndexWgsl(): string {
  return /* wgsl */ `${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
${WGSL_DRAW_ROW_AND_MESH_SLICE}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> s_draw_rows: array<DrawRow>;
@group(0) @binding(2) var<storage, read> s_mesh_slices: array<MeshSlice>;
@group(0) @binding(3) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(4) var<storage, read> s_vertex_words: array<u32>;
@group(0) @binding(5) var<storage, read> s_index_words: array<u32>;
@group(0) @binding(6) var<uniform> u_raster_draw: vec4<u32>;

struct VsOut {
  @builtin(position) clip_pos: vec4<f32>,
  @location(0) @interpolate(flat) row: u32,
  @location(1) @interpolate(flat) bin: u32,
  @location(2) @interpolate(flat) tri: u32,
}

struct VisibilityOut {
  @location(0) hit: vec2<u32>,
  @location(1) mask: u32,
}

fn loadManualCornerVertex(slice: MeshSlice, corner: u32) -> vec2<u32> {
  if (slice.indexKind == ${VISIBILITY_INDEX_KIND_NONE}u) {
    if (corner >= slice.vertexCount) {
      return vec2<u32>(0u, 0u);
    }
    return vec2<u32>(corner, 1u);
  }
  if (corner >= slice.indexCount) {
    return vec2<u32>(0u, 0u);
  }
  let totalIndexWords = arrayLength(&s_index_words);
  var rawIndex = 0u;
  if (slice.indexKind == ${VISIBILITY_INDEX_KIND_UINT16}u) {
    if ((slice.indexByteBase & 1u) != 0u) {
      return vec2<u32>(0u, 0u);
    }
    let byteOff = slice.indexByteBase + corner * 2u;
    let wordIdx = byteOff >> 2u;
    if (wordIdx >= totalIndexWords) {
      return vec2<u32>(0u, 0u);
    }
    let packedWord = s_index_words[wordIdx];
    rawIndex = select(packedWord & 0xffffu, (packedWord >> 16u) & 0xffffu, (byteOff & 2u) != 0u);
  } else if (slice.indexKind == ${VISIBILITY_INDEX_KIND_UINT32}u) {
    if ((slice.indexByteBase & 3u) != 0u) {
      return vec2<u32>(0u, 0u);
    }
    let wordIdx = (slice.indexByteBase >> 2u) + corner;
    if (wordIdx >= totalIndexWords) {
      return vec2<u32>(0u, 0u);
    }
    rawIndex = s_index_words[wordIdx];
    if (rawIndex > 0x7fffffffu) {
      return vec2<u32>(0u, 0u);
    }
  } else {
    return vec2<u32>(0u, 0u);
  }
  let signedVertex = i32(rawIndex) + slice.baseVertex;
  if (signedVertex < 0) {
    return vec2<u32>(0u, 0u);
  }
  let resolved = u32(signedVertex);
  if (resolved >= slice.vertexCount) {
    return vec2<u32>(0u, 0u);
  }
  return vec2<u32>(resolved, 1u);
}

fn loadManualVertexPosition(slice: MeshSlice, vertexIdx: u32) -> vec4<f32> {
  if ((slice.vertexByteBase & 3u) != 0u) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let baseLayout = slice.layoutId & ${VISIBILITY_LAYOUT_BASE_MASK}u;
  let isSplit =
    baseLayout == ${VERTEX_LAYOUT_ID_STATIC_PACKED_24}u ||
    baseLayout == ${VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40}u ||
    (slice.layoutId & ${VISIBILITY_LAYOUT_FLAG_LEGACY_SPLIT_STREAMS}u) != 0u;
  let strideWords = select(max(slice.vertexStride >> 2u, 3u), 3u, isSplit);
  let posWord = (slice.vertexByteBase >> 2u) + vertexIdx * strideWords;
  if (posWord + 2u >= arrayLength(&s_vertex_words)) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  return vec4<f32>(
    bitcast<f32>(s_vertex_words[posWord]),
    bitcast<f32>(s_vertex_words[posWord + 1u]),
    bitcast<f32>(s_vertex_words[posWord + 2u]),
    1.0,
  );
}

@vertex
fn vs_visibility_manual(
  @builtin(vertex_index) corner: u32,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  var out: VsOut;
  let row = u_raster_draw.x + inst;
  if (corner < u_raster_draw.y) {
    out.tri = 0u;
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let localCorner = corner - u_raster_draw.y;
  out.tri = localCorner / 3u;
  if (row >= arrayLength(&s_draw_rows)) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let dr = s_draw_rows[row];
  if (dr.meshSlice >= arrayLength(&s_mesh_slices) || dr.instanceRow >= arrayLength(&s_objects)) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let sl = s_mesh_slices[dr.meshSlice];
  let vi = loadManualCornerVertex(sl, localCorner);
  if (vi.y == 0u) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let pos = loadManualVertexPosition(sl, vi.x);
  if (pos.w == 0.0) {
    out.clip_pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let world = s_objects[dr.instanceRow].world;
  out.clip_pos = u_view.view_proj * (world * pos);
  out.row = row;
  out.bin = dr.bin;
  return out;
}

@fragment
fn fs_visibility_manual(
  @location(0) @interpolate(flat) row: u32,
  @location(1) @interpolate(flat) bin: u32,
  @location(2) @interpolate(flat) tri: u32,
) -> VisibilityOut {
  return VisibilityOut(vec2<u32>(row + 1u, tri), bin + 1u);
}
`;
}

export const MATERIAL_BIN_CLEAR_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export const MATERIAL_BIN_COUNT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, texture: { sampleType: 'uint' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export const MATERIAL_BIN_RESERVE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export const MATERIAL_BIN_SCATTER_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, texture: { sampleType: 'uint' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

const WGSL_BINNING_HEADER = /* wgsl */ `
struct BinningUniform {
  viewport: vec4<u32>,
  limits: vec4<u32>,
}

struct BinAllocatorState {
  allocator: atomic<u32>,
  fault: atomic<u32>,
  pad0: u32,
  pad1: u32,
}

struct VisibilityBinMeta {
  start: u32,
  count: u32,
  gx: u32,
  flags: u32,
}

struct IndirectDispatchArgs {
  gx: u32,
  gy: u32,
  gz: u32,
  reserved: u32,
}
`;

export function buildMaterialBinClearWgsl(): string {
  return /* wgsl */ `${WGSL_BINNING_HEADER}
@group(0) @binding(0) var<uniform> u_bin: BinningUniform;
@group(0) @binding(1) var<storage, read_write> s_counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_cursors: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_state: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_bin_meta: array<VisibilityBinMeta>;
@group(0) @binding(5) var<storage, read_write> s_indirect_args: array<IndirectDispatchArgs>;

@compute @workgroup_size(64, 1, 1)
fn cs_material_bin_clear(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx == 0u) {
    s_state[0] = 0u;
    s_state[1] = 0u;
    s_state[2] = 0u;
    s_state[3] = 0u;
  }
  let bin_count = u_bin.limits.x;
  if (idx < bin_count) {
    if (idx < arrayLength(&s_counts)) {
      s_counts[idx] = 0u;
    }
    if (idx < arrayLength(&s_cursors)) {
      s_cursors[idx] = 0u;
    }
    if (idx < arrayLength(&s_bin_meta)) {
      s_bin_meta[idx] = VisibilityBinMeta(0u, 0u, 0u, 0u);
    }
    if (idx < arrayLength(&s_indirect_args)) {
      s_indirect_args[idx] = IndirectDispatchArgs(0u, 1u, 1u, 0u);
    }
  }
}
`;
}

export function buildMaterialBinCountWgsl(): string {
  return /* wgsl */ `${WGSL_BINNING_HEADER}
@group(0) @binding(0) var<uniform> u_bin: BinningUniform;
@group(0) @binding(1) var t_visibility_mask: texture_2d<u32>;
@group(0) @binding(2) var<storage, read_write> s_counts: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> s_state: BinAllocatorState;

@compute @workgroup_size(8, 8, 1)
fn cs_material_bin_count(@builtin(global_invocation_id) gid: vec3<u32>) {
  let view_w = u_bin.viewport.z;
  let view_h = u_bin.viewport.w;
  if (gid.x >= view_w || gid.y >= view_h) {
    return;
  }
  let pixel = vec2<i32>(i32(u_bin.viewport.x + gid.x), i32(u_bin.viewport.y + gid.y));
  let m = textureLoad(t_visibility_mask, pixel, 0).x;
  if (m == 0u) {
    return;
  }
  let bin = m - 1u;
  let bin_count = u_bin.limits.x;
  if (bin >= bin_count || bin >= arrayLength(&s_counts)) {
    atomicOr(&s_state.fault, 1u);
    return;
  }
  atomicAdd(&s_counts[bin], 1u);
}
`;
}

export function buildMaterialBinReserveWgsl(): string {
  return /* wgsl */ `${WGSL_BINNING_HEADER}
@group(0) @binding(0) var<uniform> u_bin: BinningUniform;
@group(0) @binding(1) var<storage, read> s_counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_state: BinAllocatorState;
@group(0) @binding(3) var<storage, read_write> s_bin_meta: array<VisibilityBinMeta>;
@group(0) @binding(4) var<storage, read_write> s_indirect_args: array<IndirectDispatchArgs>;

@compute @workgroup_size(64, 1, 1)
fn cs_material_bin_reserve(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bin = gid.x;
  let bin_count = u_bin.limits.x;
  if (bin >= bin_count) {
    return;
  }
  if (bin >= arrayLength(&s_counts) || bin >= arrayLength(&s_bin_meta) || bin >= arrayLength(&s_indirect_args)) {
    atomicOr(&s_state.fault, 2u);
    return;
  }
  let n = s_counts[bin];
  let start = atomicAdd(&s_state.allocator, n);
  let total_pixels = u_bin.limits.z;
  if (start + n < start || start + n > total_pixels) {
    atomicOr(&s_state.fault, 2u);
  }
  let max_wg_dim = max(u_bin.limits.y, 1u);
  let groups = (n + 63u) >> 6u;
  let gx = min(groups, max_wg_dim);
  let gy = select((groups + gx - 1u) / max(gx, 1u), 1u, groups == 0u);
  if (gy > max_wg_dim) {
    atomicOr(&s_state.fault, 2u);
  }
  s_bin_meta[bin] = VisibilityBinMeta(start, n, gx, 0u);
  s_indirect_args[bin] = IndirectDispatchArgs(gx, gy, 1u, 0u);
}
`;
}

export function buildMaterialBinScatterWgsl(): string {
  return /* wgsl */ `${WGSL_BINNING_HEADER}
@group(0) @binding(0) var<uniform> u_bin: BinningUniform;
@group(0) @binding(1) var t_visibility_mask: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> s_bin_meta: array<VisibilityBinMeta>;
@group(0) @binding(3) var<storage, read_write> s_cursors: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_state: BinAllocatorState;
@group(0) @binding(5) var<storage, read_write> s_work: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_material_bin_scatter(@builtin(global_invocation_id) gid: vec3<u32>) {
  let view_w = u_bin.viewport.z;
  let view_h = u_bin.viewport.w;
  if (gid.x >= view_w || gid.y >= view_h) {
    return;
  }
  let pixel = vec2<i32>(i32(u_bin.viewport.x + gid.x), i32(u_bin.viewport.y + gid.y));
  let m = textureLoad(t_visibility_mask, pixel, 0).x;
  if (m == 0u) {
    return;
  }
  let bin = m - 1u;
  let bin_count = u_bin.limits.x;
  if (bin >= bin_count || bin >= arrayLength(&s_bin_meta) || bin >= arrayLength(&s_cursors)) {
    atomicOr(&s_state.fault, 4u);
    return;
  }
  let bin_meta = s_bin_meta[bin];
  let slot = atomicAdd(&s_cursors[bin], 1u);
  let dst = bin_meta.start + slot;
  if (slot >= bin_meta.count || dst < bin_meta.start || dst >= u_bin.limits.z || dst >= arrayLength(&s_work)) {
    atomicOr(&s_state.fault, 8u);
    return;
  }
  s_work[dst] = gid.y * view_w + gid.x;
}
`;
}

export function compactShadeBindingToLayoutEntry(
  entry: import('./compact-shade-shader.js').CompactShadeBindingEntry,
): KernelBindGroupLayoutEntry {
  switch (entry.kind) {
    case 'uniform-buffer':
      return { binding: entry.binding, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } };
    case 'read-only-storage-buffer':
      return {
        binding: entry.binding,
        visibility: GPU_STAGE_COMPUTE,
        buffer: { type: 'read-only-storage' },
      };
    case 'uint-texture-2d':
      return {
        binding: entry.binding,
        visibility: GPU_STAGE_COMPUTE,
        texture: { sampleType: 'uint' },
      };
    case 'write-only-storage-texture':
      return {
        binding: entry.binding,
        visibility: GPU_STAGE_COMPUTE,
        storageTexture: {
          access: 'write-only',
          format: entry.storageFormat ?? 'r32uint',
        },
      };
    case 'material-texture':
      return {
        binding: entry.binding,
        visibility: GPU_STAGE_COMPUTE,
        texture: { sampleType: 'float' },
      };
    case 'material-sampler':
      return {
        binding: entry.binding,
        visibility: GPU_STAGE_COMPUTE,
        sampler: { type: 'filtering' },
      };
  }
}

export function buildFixedValueShadeBindGroupLayout(
  hdrFormat: CompactShadeHdrStorageFormat,
): readonly KernelBindGroupLayoutEntry[] {
  return [
    {
      binding: VISIBILITY_SHADE_BINDING_SHADE_UNIFORM,
      visibility: GPU_STAGE_COMPUTE,
      buffer: { type: 'uniform' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
      visibility: GPU_STAGE_COMPUTE,
      texture: { sampleType: 'uint' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_BIN_META,
      visibility: GPU_STAGE_COMPUTE,
      buffer: { type: 'read-only-storage' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_WORK_ITEMS,
      visibility: GPU_STAGE_COMPUTE,
      buffer: { type: 'read-only-storage' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_DRAW_ROWS,
      visibility: GPU_STAGE_COMPUTE,
      buffer: { type: 'read-only-storage' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_HDR,
      visibility: GPU_STAGE_COMPUTE,
      storageTexture: { access: 'write-only', format: hdrFormat },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
      visibility: GPU_STAGE_COMPUTE,
      storageTexture: { access: 'write-only', format: 'r32uint' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
      visibility: GPU_STAGE_COMPUTE,
      storageTexture: { access: 'write-only', format: 'r32uint' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
      visibility: GPU_STAGE_COMPUTE,
      storageTexture: { access: 'write-only', format: 'r32uint' },
    },
    {
      binding: VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
      visibility: GPU_STAGE_COMPUTE,
      storageTexture: { access: 'write-only', format: 'r32uint' },
    },
  ];
}

const CLEAN_STANDARD_GBUFFER_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export function buildFixedValueCompactShadeWgsl(
  hdrFormat: CompactShadeHdrStorageFormat = 'rgba16float',
): string {
  return /* wgsl */ `${CLEAN_STANDARD_GBUFFER_WGSL}
${STANDARD_GBUFFER_OUTPUT_WGSL}
${WGSL_DRAW_ROW_AND_MESH_SLICE}

struct VisibilityShadeUniform {
  binMeta: vec4<u32>,
  viewportRect: vec4<f32>,
}

struct VisibilityBinMeta {
  start: u32,
  count: u32,
  gx: u32,
  flags: u32,
}

@group(0) @binding(${VISIBILITY_SHADE_BINDING_SHADE_UNIFORM}) var<uniform> u_shade: VisibilityShadeUniform;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_HIT_TEXTURE}) var t_visibility_hit: texture_2d<u32>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_BIN_META}) var<storage, read> s_bin_meta: array<VisibilityBinMeta>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_WORK_ITEMS}) var<storage, read> s_work: array<u32>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_DRAW_ROWS}) var<storage, read> s_draw_rows: array<DrawRow>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_HDR}) var out_hdr_color: texture_storage_2d<${hdrFormat}, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A}) var out_gbuffer_a: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B}) var out_gbuffer_b: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C}) var out_gbuffer_c: texture_storage_2d<r32uint, write>;
@group(0) @binding(${VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D}) var out_gbuffer_d: texture_storage_2d<r32uint, write>;

@compute @workgroup_size(${VISIBILITY_SHADE_WORKGROUP_SIZE}, 1, 1)
fn cs_shade_fixed_compact_gbuffer(
  @builtin(workgroup_id) workgroup_id: vec3<u32>,
  @builtin(local_invocation_index) local_invocation_index: u32,
) {
  let bin_idx = u_shade.binMeta.x;
  if (bin_idx >= arrayLength(&s_bin_meta)) {
    return;
  }
  let bin_meta = s_bin_meta[bin_idx];
  if (bin_meta.count == 0u || bin_meta.gx == 0u) {
    return;
  }
  let group_limit = (bin_meta.count + 63u) >> 6u;
  let group = workgroup_id.y * bin_meta.gx + workgroup_id.x;
  if (group >= group_limit) {
    return;
  }
  let item_index = group * 64u + local_invocation_index;
  if (item_index >= bin_meta.count) {
    return;
  }
  let work_slot = bin_meta.start + item_index;
  if (work_slot >= arrayLength(&s_work)) {
    return;
  }
  let q = s_work[work_slot];
  let work_width = max(u_shade.binMeta.z, 1u);
  let local_coord = vec2<u32>(q % work_width, q / work_width);
  let view_origin = vec2<u32>(
    u32(max(u_shade.viewportRect.x, 0.0)),
    u32(max(u_shade.viewportRect.y, 0.0)),
  );
  let pixel = view_origin + local_coord;
  let hit = textureLoad(t_visibility_hit, vec2<i32>(pixel), 0).xy;
  if (hit.x == 0u || hit.x - 1u >= arrayLength(&s_draw_rows)) {
    return;
  }
  let row = s_draw_rows[hit.x - 1u];
  let b1 = bin_idx + 1u;
  let albedo = vec3<f32>(
    f32((b1 * 53u) & 255u) / 255.0,
    f32((b1 * 97u) & 255u) / 255.0,
    f32((b1 * 193u) & 255u) / 255.0,
  );
  let roughness = clamp(0.15 + 0.1 * f32(bin_idx % 7u), 0.04, 1.0);
  let metallic = select(0.0, 1.0, (bin_idx & 1u) != 0u);
  let compact = encodeCompactStandardGBuffer(
    vec3<f32>(0.0, 0.0, 1.0),
    roughness,
    albedo,
    metallic,
    0.04,
    1.0,
    vec3<f32>(0.0),
    1.0,
    vec4<u32>(0u),
    0u,
    0u,
    0u,
    vec4<f32>(0.0),
  );
  let px_i = vec2<i32>(pixel);
  let hdr_tag = vec4<f32>(
    f32(b1) * 0.125,
    f32((row.materialRow + 1u) & 255u) / 255.0,
    f32((hit.y + 1u) & 255u) / 255.0,
    1.0,
  );
  textureStore(out_hdr_color, px_i, hdr_tag);
  textureStore(out_gbuffer_a, px_i, vec4<u32>(compact.a, 0u, 0u, 0u));
  textureStore(out_gbuffer_b, px_i, vec4<u32>(compact.b, 0u, 0u, 0u));
  textureStore(out_gbuffer_c, px_i, vec4<u32>(compact.c, 0u, 0u, 0u));
  textureStore(out_gbuffer_d, px_i, vec4<u32>(compact.d, 0u, 0u, 0u));
}
`;
}
