// On-demand full-scene geometry routing debug rasterizer (`geometry-routing-id`, `rgba32uint`),
// cross-checked against actual main-pass hardware `mainDepth` (`standard-gbuffer`, `visibility-buffer`,
// or `standard-opaque`) plus additive front-surface hit counting to expose omitted draws, unattributed
// depth surfaces, and co-depth duplicate rasterization (e.g. coarse + fine overlap).
// Zero GPU memory and zero passes when inactive.

import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  MaterialId,
  MeshId,
  ShaderProgramId,
} from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  type Result,
} from '../kernel-primitives.js';
import { OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_TRANSPARENT, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import { extractFrustumPlanes } from '../shadow-cache.js';
import { KERNEL_SCENE_OBJECT, KERNEL_STANDARD_VIEW_UNIFORM } from '../shared-shaders.js';
import { applyPassViewportScissor } from '../standard-graph-passes.js';
import type { CachedMeshRecord } from '../standard-renderer-resources.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';
import type { ClusterLodPreparedViewPlan } from './cluster-lod-controller.js';
import { CLUSTER_LOD_OPAQUE_QUEUE } from './cluster-lod-types.js';

export const GEOMETRY_ROUTING_PATH_SKY = 0;
export const GEOMETRY_ROUTING_PATH_CLUSTER_GBUFFER = 1;
export const GEOMETRY_ROUTING_PATH_CLUSTER_VB = 2;
export const GEOMETRY_ROUTING_PATH_ORDINARY_GBUFFER = 3;
export const GEOMETRY_ROUTING_PATH_ORDINARY_VB = 4;
export const GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY = 5;
export const GEOMETRY_ROUTING_PATH_CLUSTER_FORWARD = 6;
export const GEOMETRY_ROUTING_PATH_ORDINARY_FORWARD = 7;

export const GEOMETRY_ROUTING_META_OMITTED_IN_MAIN_BIT = 0x4000_0000;
export const GEOMETRY_ROUTING_HIT_FLAG_HAS_MAIN_DEPTH = 1 << 24;
export const GEOMETRY_ROUTING_HIT_FLAG_MAIN_UNMATCHED = 1 << 25;
export const GEOMETRY_ROUTING_RAW_OPAQUE_HITS_SHIFT = 26;
export const GEOMETRY_ROUTING_RAW_OPAQUE_HITS_MASK = 0x3f;

export type GeometryRoutingPathCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

const GPU_STAGE_VERTEX = 0x1;
const GPU_STAGE_FRAGMENT = 0x2;
const GPU_USAGE_STORAGE_COPY_DST = 0x0080 | 0x0008;

const INDEX_KIND_NONE = 0;
const INDEX_KIND_UINT16 = 1;
const INDEX_KIND_UINT32 = 2;
const ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER = 1;

export const GEOMETRY_ROUTING_RASTER_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VERTEX, buffer: { type: 'uniform' } },
  {
    binding: 1,
    visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT,
    buffer: { type: 'uniform' },
  },
  { binding: 2, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
  {
    binding: 5,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
];

export const GEOMETRY_ROUTING_PACK_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 1,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  {
    binding: 2,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
];

export function buildGeometryRoutingRasterWgsl(): string {
  return /* wgsl */ `${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}

struct GeometryRoutingDrawUniform {
  sceneRow: u32,
  objectId: u32,
  pathCode: u32,
  materialSlot: u32,
  firstIndex: u32,
  indexCount: u32,
  indexKind: u32,
  baseVertex: i32,
  vertexCount: u32,
  posStrideWords: u32,
  drawFlags: u32,
  pad1: u32,
}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_draw: GeometryRoutingDrawUniform;
@group(0) @binding(2) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(3) var<storage, read> s_vertex_words: array<u32>;
@group(0) @binding(4) var<storage, read> s_index_words: array<u32>;
@group(0) @binding(5) var t_main_depth: texture_depth_2d;

struct VsOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) routing: vec2<u32>,
}

struct FsOut {
  @location(0) routing: vec2<u32>,
  @location(1) hit: vec4<f32>,
}

fn resolveRoutingVertexIndex(vid: u32) -> vec2<u32> {
  if (u_draw.indexKind == ${INDEX_KIND_NONE}u) {
    let v = u_draw.firstIndex + vid;
    if (vid >= u_draw.indexCount || v >= u_draw.vertexCount) {
      return vec2<u32>(0u, 0u);
    }
    return vec2<u32>(v, 1u);
  }
  if (u_draw.indexKind == ${INDEX_KIND_UINT16}u) {
    if (vid >= u_draw.indexCount) {
      return vec2<u32>(0u, 0u);
    }
    let idx = u_draw.firstIndex + vid;
    let wordIdx = idx >> 1u;
    if (wordIdx >= arrayLength(&s_index_words)) {
      return vec2<u32>(0u, 0u);
    }
    let word = s_index_words[wordIdx];
    let raw = select(word & 0xFFFFu, (word >> 16u) & 0xFFFFu, (idx & 1u) != 0u);
    let signedV = i32(raw) + u_draw.baseVertex;
    if (signedV < 0 || u32(signedV) >= u_draw.vertexCount) {
      return vec2<u32>(0u, 0u);
    }
    return vec2<u32>(u32(signedV), 1u);
  }
  let wordIdx = vid;
  if (wordIdx < u_draw.firstIndex || (vid - u_draw.firstIndex) >= u_draw.indexCount) {
    return vec2<u32>(0u, 0u);
  }
  if (wordIdx >= arrayLength(&s_index_words)) {
    return vec2<u32>(0u, 0u);
  }
  let raw32 = s_index_words[wordIdx];
  if (raw32 > 0x7FFFFFFFu) {
    return vec2<u32>(0u, 0u);
  }
  let signed32 = i32(raw32) + u_draw.baseVertex;
  if (signed32 < 0 || u32(signed32) >= u_draw.vertexCount) {
    return vec2<u32>(0u, 0u);
  }
  return vec2<u32>(u32(signed32), 1u);
}

@vertex
fn vs_geometry_routing(@builtin(vertex_index) vid: u32) -> VsOut {
  var out: VsOut;
  out.clipPos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
  out.routing = vec2<u32>(0u, 0u);
  if (u_draw.sceneRow >= arrayLength(&s_objects)) {
    return out;
  }
  let resolved = resolveRoutingVertexIndex(vid);
  if (resolved.y == 0u) {
    return out;
  }
  let stride = max(u_draw.posStrideWords, 3u);
  let base = resolved.x * stride;
  if (base + 2u >= arrayLength(&s_vertex_words)) {
    return out;
  }
  let pos = vec3<f32>(
    bitcast<f32>(s_vertex_words[base + 0u]),
    bitcast<f32>(s_vertex_words[base + 1u]),
    bitcast<f32>(s_vertex_words[base + 2u]),
  );
  let world = s_objects[u_draw.sceneRow].world;
  out.clipPos = u_view.view_proj * (world * vec4<f32>(pos, 1.0));
  let localTri = select(vid / 3u, (vid - u_draw.firstIndex) / 3u, u_draw.indexKind == ${INDEX_KIND_UINT32}u);
  let routingMeta =
    (u_draw.pathCode & 0xFu) |
    ((u_draw.materialSlot & 0xFFu) << 4u) |
    ((localTri & 0x3FFFu) << 12u);
  out.routing = vec2<u32>(u_draw.objectId, routingMeta);
  return out;
}

@fragment
fn fs_geometry_routing(in: VsOut) -> FsOut {
  let slopeEps = fwidth(in.clipPos.z) * 2.5;
  let dims = vec2<i32>(textureDimensions(t_main_depth));
  let maxCoord = max(dims - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let px = clamp(vec2<i32>(in.clipPos.xy), vec2<i32>(0, 0), maxCoord);
  let mainDepth = textureLoad(t_main_depth, px, 0);
  let depthEps = max(1e-7, abs(mainDepth) * 1.5e-4 + slopeEps);
  if (in.clipPos.z + depthEps < mainDepth) {
    discard;
  }
  let isOpaqueWriter = (u_draw.drawFlags & ${ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER}u) != 0u;
  if (isOpaqueWriter && (in.clipPos.z > mainDepth + depthEps)) {
    let selfEps = max(1e-7, abs(in.clipPos.z) * 1.5e-4 + slopeEps * 2.5);
    var nearSilhouette = false;
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        if ((dx != 0) || (dy != 0)) {
          let nd = textureLoad(t_main_depth, clamp(px + vec2<i32>(dx, dy), vec2<i32>(0, 0), maxCoord), 0);
          if (abs(in.clipPos.z - nd) <= selfEps) {
            nearSilhouette = true;
          }
        }
      }
    }
    if (nearSilhouette) {
      discard;
    }
    var omittedOut: FsOut;
    omittedOut.routing = vec2<u32>(in.routing.x, in.routing.y | 0x40000000u);
    omittedOut.hit = vec4<f32>(0.0, 1.0 / 255.0, 0.0, 0.0);
    return omittedOut;
  }
  var out: FsOut;
  out.routing = in.routing;
  let coDepthEps = max(1e-7, abs(mainDepth) * 2e-6);
  let isCoDepthFrontHit = abs(in.clipPos.z - mainDepth) <= coDepthEps;
  out.hit = select(
    vec4<f32>(0.0, 0.0, select(0.0, 1.0 / 255.0, isCoDepthFrontHit), 0.0),
    vec4<f32>(select(0.0, 1.0 / 255.0, isCoDepthFrontHit), 0.0, 0.0, 0.0),
    isOpaqueWriter,
  );
  return out;
}
`;
}

export function buildGeometryRoutingPackWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var t_raw_id: texture_2d<u32>;
@group(0) @binding(1) var t_hit_counts: texture_2d<f32>;
@group(0) @binding(2) var t_main_depth: texture_depth_2d;

@vertex
fn vs_geometry_routing_pack(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vid << 1u) & 2u);
  let y = f32(vid & 2u);
  return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

fn tryResolveSilhouetteNeighbor(
  px: vec2<i32>,
  maxCoord: vec2<i32>,
  md: f32,
) -> vec3<u32> {
  let offsets = array<vec2<i32>, 8>(
    vec2<i32>(1, 0),
    vec2<i32>(-1, 0),
    vec2<i32>(0, 1),
    vec2<i32>(0, -1),
    vec2<i32>(1, 1),
    vec2<i32>(-1, 1),
    vec2<i32>(1, -1),
    vec2<i32>(-1, -1),
  );
  let tol = max(1e-5, abs(md) * 1e-1);
  for (var i = 0u; i < 8u; i = i + 1u) {
    let q = clamp(px + offsets[i], vec2<i32>(0, 0), maxCoord);
    let qHit = textureLoad(t_hit_counts, q, 0);
    let qOpaque = u32(clamp(round(qHit.r * 255.0), 0.0, 255.0));
    let qOmitted = u32(clamp(round(qHit.g * 255.0), 0.0, 255.0));
    let qRaw = textureLoad(t_raw_id, q, 0).xy;
    let qMd = textureLoad(t_main_depth, q, 0);
    if (
      qRaw.x != 0u &&
      (qRaw.y & 0x40000000u) == 0u &&
      (qOpaque > 0u || qOmitted == 0u) &&
      abs(md - qMd) <= tol
    ) {
      return vec3<u32>(qRaw.x, qRaw.y, 1u);
    }
  }
  return vec3<u32>(0u, 0u, 0u);
}

@fragment
fn fs_geometry_routing_pack(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<u32> {
  let dims = vec2<i32>(textureDimensions(t_raw_id));
  let maxCoord = max(dims - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let px = clamp(vec2<i32>(pos.xy), vec2<i32>(0, 0), maxCoord);
  var raw = textureLoad(t_raw_id, px, 0).xy;
  let hit = textureLoad(t_hit_counts, px, 0);
  let md = textureLoad(t_main_depth, px, 0);
  let rawOpaqueHits = u32(clamp(round(hit.r * 255.0), 0.0, 255.0));
  var opaqueHits = rawOpaqueHits;
  let omittedHits = u32(clamp(round(hit.g * 255.0), 0.0, 255.0));
  let transpHits = u32(clamp(round(hit.b * 255.0), 0.0, 255.0));
  if ((md > 0.0) && (opaqueHits == 0u) && (omittedHits == 0u)) {
    if ((raw.x != 0u) && ((raw.y & 0x40000000u) == 0u)) {
      opaqueHits = 1u;
    } else {
      let resolved = tryResolveSilhouetteNeighbor(px, maxCoord, md);
      if (resolved.z != 0u) {
        raw = resolved.xy;
        opaqueHits = 1u;
      }
    }
  }
  let hasMainGeom = select(0u, 1u, md > 0.0);
  let mainUnmatched = select(0u, 1u, (md > 0.0) && (opaqueHits == 0u));
  let rawOpaqueClamped = min(rawOpaqueHits, 63u);
  let packedHits =
    (opaqueHits & 0xFFu) |
    ((omittedHits & 0xFFu) << 8u) |
    ((transpHits & 0xFFu) << 16u) |
    (hasMainGeom << 24u) |
    (mainUnmatched << 25u) |
    (rawOpaqueClamped << 26u);
  let isPhantomOnly = ((raw.y & 0x40000000u) != 0u) && (opaqueHits == 0u) && (transpHits == 0u);
  let finalObjId = select(raw.x, 0u, isPhantomOnly);
  return vec4<u32>(finalObjId, raw.y, packedHits, bitcast<u32>(md));
}
`;
}

export interface GeometryRoutingDrawCommand {
  readonly sceneRow: number;
  readonly objectId: number;
  readonly meshId: MeshId;
  readonly pathCode: GeometryRoutingPathCode;
  readonly materialSlot: number;
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly indexKind: 0 | 1 | 2;
  readonly baseVertex: number;
  readonly vertexCount: number;
  readonly posStrideWords: number;
  readonly stateBits: number;
  readonly drawFlags: number;
  readonly rawIndexBuffer?: BufferId | undefined;
  readonly indirectBuffer?: BufferId | undefined;
  readonly indirectByteOffset?: number | undefined;
}

export interface PreparedGeometryRoutingPlan {
  readonly active: boolean;
  readonly shaderId: ShaderProgramId;
  readonly packShaderId: ShaderProgramId;
  readonly dummyIndexBuffer: BufferId;
  readonly draws: readonly GeometryRoutingDrawCommand[];
}

function worldAabbIntersectsFrustum(
  world: Float32Array,
  off: number,
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  planes24: Float32Array,
): boolean {
  const m0 = world[off] as number;
  const m1 = world[off + 1] as number;
  const m2 = world[off + 2] as number;
  const m4 = world[off + 4] as number;
  const m5 = world[off + 5] as number;
  const m6 = world[off + 6] as number;
  const m8 = world[off + 8] as number;
  const m9 = world[off + 9] as number;
  const m10 = world[off + 10] as number;
  const m12 = world[off + 12] as number;
  const m13 = world[off + 13] as number;
  const m14 = world[off + 14] as number;
  const cx = (bMin[0] + bMax[0]) * 0.5;
  const cy = (bMin[1] + bMax[1]) * 0.5;
  const cz = (bMin[2] + bMax[2]) * 0.5;
  const hx = (bMax[0] - bMin[0]) * 0.5;
  const hy = (bMax[1] - bMin[1]) * 0.5;
  const hz = (bMax[2] - bMin[2]) * 0.5;
  const wcx = m0 * cx + m4 * cy + m8 * cz + m12;
  const wcy = m1 * cx + m5 * cy + m9 * cz + m13;
  const wcz = m2 * cx + m6 * cy + m10 * cz + m14;
  const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
  const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
  const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;
  for (let p = 0; p < 24; p += 4) {
    const nx = planes24[p] as number;
    const ny = planes24[p + 1] as number;
    const nz = planes24[p + 2] as number;
    const d = planes24[p + 3] as number;
    const dist = nx * wcx + ny * wcy + nz * wcz + d;
    const radius = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
    if (dist + radius < 0) return false;
  }
  return true;
}

function resolvePosStrideWords(mesh: CachedMeshRecord): number {
  if (mesh.hasSplitStreams === true) {
    const s0Bytes = mesh.vertexStreams?.[0]?.arrayStride ?? 12;
    return Math.max(3, Math.floor(s0Bytes / 4));
  }
  return Math.max(3, Math.floor((mesh.vertexStrideBytes ?? 48) / 4));
}

function resolveRasterStateBits(renderStateBits: number, writeRoutingDepth: boolean): number {
  const cullAndFace = renderStateBits & ((0x3 << 3) | RENDER_STATE_FRONT_FACE_CW);
  const depthWrite = writeRoutingDepth ? RENDER_STATE_DEPTH_WRITE : 0;
  return (cullAndFace | depthWrite | RENDER_STATE_DEPTH_GREATER_EQUAL) >>> 0;
}

export class GeometryRoutingDebugController {
  private shaderId: ShaderProgramId | undefined;
  private packShaderId: ShaderProgramId | undefined;
  private dummyIndexBuffer: BufferId | undefined;
  private readonly frustumScratch = new Float32Array(24);

  constructor(private readonly assets: KernelAssetApi) {}

  private ensureResources(): boolean {
    if (this.dummyIndexBuffer === undefined) {
      const zero = new Uint8Array(16);
      const b = this.assets.createBuffer(
        { size: 16, usage: GPU_USAGE_STORAGE_COPY_DST, label: 'geometry-routing.dummy-ib' },
        zero,
      );
      if (!b.ok) return false;
      this.dummyIndexBuffer = b.value;
    }
    if (this.shaderId === undefined) {
      const sh = this.assets.registerShaderProgram({
        code: buildGeometryRoutingRasterWgsl(),
        vertexEntryPoint: 'vs_geometry_routing',
        fragmentEntryPoint: 'fs_geometry_routing',
        layoutFamilyId: 0,
        bindGroupLayouts: [GEOMETRY_ROUTING_RASTER_BGL],
        vertexBufferLayouts: [],
        colorTargets: [
          { format: 'rg32uint', blendMode: 'none' },
          {
            format: 'rgba8unorm',
            blendState: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
        label: 'geometry-routing-raster',
      });
      if (!sh.ok) return false;
      this.shaderId = sh.value;
    }
    if (this.packShaderId === undefined) {
      const packSh = this.assets.registerShaderProgram({
        code: buildGeometryRoutingPackWgsl(),
        vertexEntryPoint: 'vs_geometry_routing_pack',
        fragmentEntryPoint: 'fs_geometry_routing_pack',
        layoutFamilyId: 0,
        bindGroupLayouts: [GEOMETRY_ROUTING_PACK_BGL],
        vertexBufferLayouts: [],
        colorTargets: [{ format: 'rgba32uint', blendMode: 'none' }],
        label: 'geometry-routing-pack',
      });
      if (!packSh.ok) return false;
      this.packShaderId = packSh.value;
    }
    return true;
  }

  prepareFrame(args: {
    readonly active: boolean;
    readonly camera: KernelStandardCameraInput;
    readonly deferredPath: boolean;
    readonly visibilityBufferActive: boolean;
    readonly rowToObjectId: ArrayLike<number> | undefined;
    readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
    readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
    readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
    readonly clusterLodMainPlan: ClusterLodPreparedViewPlan | undefined;
  }): PreparedGeometryRoutingPlan | undefined {
    if (!args.active || args.rowToObjectId === undefined || !this.ensureResources()) {
      return undefined;
    }
    const draws: GeometryRoutingDrawCommand[] = [];
    const clusterPath: GeometryRoutingPathCode = !args.deferredPath
      ? GEOMETRY_ROUTING_PATH_CLUSTER_FORWARD
      : args.visibilityBufferActive
        ? GEOMETRY_ROUTING_PATH_CLUSTER_VB
        : GEOMETRY_ROUTING_PATH_CLUSTER_GBUFFER;
    const ordinaryPath: GeometryRoutingPathCode = !args.deferredPath
      ? GEOMETRY_ROUTING_PATH_ORDINARY_FORWARD
      : args.visibilityBufferActive
        ? GEOMETRY_ROUTING_PATH_ORDINARY_VB
        : GEOMETRY_ROUTING_PATH_ORDINARY_GBUFFER;

    this.appendClusterDraws(args.clusterLodMainPlan, args.meshesById, clusterPath, draws);
    this.appendOrdinaryDraws(args, ordinaryPath, draws);
    return {
      active: true,
      shaderId: this.shaderId as ShaderProgramId,
      packShaderId: this.packShaderId as ShaderProgramId,
      dummyIndexBuffer: this.dummyIndexBuffer as BufferId,
      draws,
    };
  }

  private appendClusterDraws(
    clPlan: ClusterLodPreparedViewPlan | undefined,
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    clusterPath: GeometryRoutingPathCode,
    out: GeometryRoutingDrawCommand[],
  ): void {
    if (clPlan?.active !== true) return;
    for (let i = 0; i < clPlan.draws.length; i++) {
      const d = clPlan.draws[i];
      if (d === undefined) continue;
      const mesh = meshesById.get(d.meshId);
      if (mesh === undefined) continue;
      const posStrideWords = resolvePosStrideWords(mesh);
      const stateBits = resolveRasterStateBits(d.renderStateBits, false);
      if (d.fallbackOnly === true || d.drawPairBuffer === 0) {
        if (d.fallbackIndexBuffer !== 0 && d.fallbackIndexCount >= 3) {
          out.push({
            sceneRow: d.sceneRow,
            objectId: d.objectId,
            meshId: d.meshId,
            pathCode: GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY,
            materialSlot: d.materialSlot ?? 0,
            firstIndex: d.fallbackFirstIndex ?? 0,
            indexCount: d.fallbackIndexCount,
            indexKind: INDEX_KIND_UINT32,
            baseVertex: 0,
            vertexCount: mesh.vertexCount,
            posStrideWords,
            stateBits,
            drawFlags: ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER,
            rawIndexBuffer: d.fallbackIndexBuffer,
          });
        }
        continue;
      }
      out.push({
        sceneRow: d.sceneRow,
        objectId: d.objectId,
        meshId: d.meshId,
        pathCode: clusterPath,
        materialSlot: d.materialSlot ?? 0,
        firstIndex: d.selectedFirstIndex,
        indexCount: d.outputCapacity,
        indexKind: INDEX_KIND_UINT32,
        baseVertex: 0,
        vertexCount: mesh.vertexCount,
        posStrideWords,
        stateBits,
        drawFlags: ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER,
        rawIndexBuffer: d.selectedIndexBuffer,
        indirectBuffer: d.drawPairBuffer,
        indirectByteOffset: d.selectedDrawByteOffset,
      });
      out.push({
        sceneRow: d.sceneRow,
        objectId: d.objectId,
        meshId: d.meshId,
        pathCode: GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY,
        materialSlot: d.materialSlot ?? 0,
        firstIndex: d.fallbackFirstIndex ?? 0,
        indexCount: d.fallbackIndexCount,
        indexKind: INDEX_KIND_UINT32,
        baseVertex: 0,
        vertexCount: mesh.vertexCount,
        posStrideWords,
        stateBits,
        drawFlags: ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER,
        rawIndexBuffer: d.fallbackIndexBuffer,
        indirectBuffer: d.drawPairBuffer,
        indirectByteOffset: d.fallbackDrawByteOffset,
      });
    }
  }

  private appendOrdinaryDraws(
    args: {
      readonly camera: KernelStandardCameraInput;
      readonly rowToObjectId: ArrayLike<number> | undefined;
      readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
      readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
      readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
      readonly clusterLodMainPlan: ClusterLodPreparedViewPlan | undefined;
    },
    ordinaryPath: GeometryRoutingPathCode,
    out: GeometryRoutingDrawCommand[],
  ): void {
    const rows = args.rowToObjectId;
    if (rows === undefined) return;
    const failedClusterIds = new Set(args.clusterLodMainPlan?.failedObjectIds ?? []);
    const camVp = args.camera.unjitteredViewProj ?? args.camera.viewProj;
    extractFrustumPlanes(camVp, this.frustumScratch);
    const layerMask = args.camera.cullMask ?? 0xffffffff;
    for (let sceneRow = 0; sceneRow < rows.length; sceneRow++) {
      const objectId = rows[sceneRow] ?? 0;
      if (!objectId) continue;
      const obj = args.resolveObject(objectId);
      if (obj === undefined || !this.isVisibleOrdinaryObject(obj, layerMask)) continue;
      const mesh = args.meshesById.get(obj.meshId);
      const matMeta = args.materialMetaById.get(obj.materialId);
      if (mesh === undefined || matMeta === undefined || (mesh.topologyCode ?? 0) !== 0) continue;
      const cmd = buildOrdinaryDrawCommand(
        sceneRow,
        objectId,
        obj,
        mesh,
        matMeta.renderStateBits,
        failedClusterIds.has(objectId) ? GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY : ordinaryPath,
      );
      if (cmd !== undefined) out.push(cmd);
    }
  }

  private isVisibleOrdinaryObject(obj: DirectRowIndirectObjectInfo, layerMask: number): boolean {
    if ((obj.objFlags & OBJ_FLAG_VISIBLE) === 0 || (obj.layerMask & layerMask) === 0) {
      return false;
    }
    if (obj.queue === CLUSTER_LOD_OPAQUE_QUEUE) return false;
    if ((obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0) return true;
    return worldAabbIntersectsFrustum(
      obj.world,
      obj.offset,
      obj.localBoundsMin,
      obj.localBoundsMax,
      this.frustumScratch,
    );
  }

  resetForRecovery(): void {
    this.shaderId = undefined;
    this.packShaderId = undefined;
    this.dummyIndexBuffer = undefined;
  }

  dispose(): void {
    if (this.shaderId !== undefined) this.assets.destroyShaderProgram(this.shaderId);
    if (this.packShaderId !== undefined) this.assets.destroyShaderProgram(this.packShaderId);
    if (this.dummyIndexBuffer !== undefined) this.assets.destroyBuffer(this.dummyIndexBuffer);
    this.shaderId = undefined;
    this.packShaderId = undefined;
    this.dummyIndexBuffer = undefined;
  }
}

function buildOrdinaryDrawCommand(
  sceneRow: number,
  objectId: number,
  obj: DirectRowIndirectObjectInfo,
  mesh: CachedMeshRecord,
  renderStateBits: number,
  pathCode: GeometryRoutingPathCode,
): GeometryRoutingDrawCommand | undefined {
  const sub = mesh.submeshes[obj.submeshStart];
  const rawIndexCount = sub !== undefined ? sub.indexCount : mesh.indexCount;
  const subVertexCount = sub !== undefined ? sub.vertexCount : mesh.vertexCount;
  const isIndexed = mesh.indexCount > 0 && rawIndexCount > 0;
  const elemCount = isIndexed ? rawIndexCount : subVertexCount;
  if (elemCount < 3) return undefined;
  const firstIndex = isIndexed ? (sub?.firstIndex ?? 0) : (sub?.firstVertex ?? 0);
  const indexKind: 0 | 1 | 2 = !isIndexed
    ? INDEX_KIND_NONE
    : mesh.isUint32Index
      ? INDEX_KIND_UINT32
      : INDEX_KIND_UINT16;
  const isTransparent =
    (obj.objFlags & OBJ_FLAG_TRANSPARENT) !== 0 ||
    (renderStateBits & RENDER_STATE_DEPTH_WRITE) === 0;
  return {
    sceneRow,
    objectId,
    meshId: obj.meshId,
    pathCode,
    materialSlot: Math.max(0, obj.submeshStart),
    firstIndex,
    indexCount: elemCount,
    indexKind,
    baseVertex: isIndexed ? (sub?.baseVertex ?? 0) : 0,
    vertexCount: mesh.vertexCount,
    posStrideWords: resolvePosStrideWords(mesh),
    stateBits: resolveRasterStateBits(renderStateBits, isTransparent),
    drawFlags: isTransparent ? 0 : ROUTING_DRAW_FLAG_OPAQUE_DEPTH_WRITER,
  };
}

const ROUTING_UBO_BUF = new ArrayBuffer(48);
const ROUTING_UBO_U32 = new Uint32Array(ROUTING_UBO_BUF);
const ROUTING_UBO_I32 = new Int32Array(ROUTING_UBO_BUF);
const ROUTING_UBO_BYTES = new Uint8Array(ROUTING_UBO_BUF);

function packRoutingDrawUniform(cmd: GeometryRoutingDrawCommand): Uint8Array {
  ROUTING_UBO_U32[0] = cmd.sceneRow >>> 0;
  ROUTING_UBO_U32[1] = cmd.objectId >>> 0;
  ROUTING_UBO_U32[2] = cmd.pathCode >>> 0;
  ROUTING_UBO_U32[3] = cmd.materialSlot >>> 0;
  ROUTING_UBO_U32[4] = cmd.firstIndex >>> 0;
  ROUTING_UBO_U32[5] = cmd.indexCount >>> 0;
  ROUTING_UBO_U32[6] = cmd.indexKind >>> 0;
  ROUTING_UBO_I32[7] = cmd.baseVertex | 0;
  ROUTING_UBO_U32[8] = cmd.vertexCount >>> 0;
  ROUTING_UBO_U32[9] = cmd.posStrideWords >>> 0;
  ROUTING_UBO_U32[10] = cmd.drawFlags >>> 0;
  ROUTING_UBO_U32[11] = 0;
  return ROUTING_UBO_BYTES;
}

interface EncodedRoutingDraw {
  readonly bg: BindingSetId;
  readonly stateBits: number;
  readonly indexCount: number;
  readonly firstIndex: number;
  readonly isU32Direct: boolean;
  readonly indirectBuffer?: BufferId | undefined;
  readonly indirectByteOffset?: number | undefined;
}

function prepareSingleRoutingBinding(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  plan: PreparedGeometryRoutingPlan,
  cmd: GeometryRoutingDrawCommand,
  mainDepthView: KernelGraphTextureRef,
): EncodedRoutingDraw {
  const ubo = res.writeUniform(packRoutingDrawUniform(cmd));
  const b = res.beginBindingSet();
  b.bindUniformSlice(0, frame.viewUniformOffset, frame.viewUniformLength);
  b.bindUniformSlice(1, ubo.offset, ubo.length);
  b.bindSceneObjects(2);
  b.bindMeshVertexBuffer(3, cmd.meshId);
  if (cmd.rawIndexBuffer !== undefined) {
    b.bindBuffer(4, cmd.rawIndexBuffer);
  } else if (cmd.indexKind !== INDEX_KIND_NONE) {
    b.bindMeshIndexBuffer(4, cmd.meshId);
  } else {
    b.bindBuffer(4, plan.dummyIndexBuffer);
  }
  res.bindTexture(b, 5, mainDepthView);
  return {
    bg: b.finish(),
    stateBits: cmd.stateBits,
    indexCount: cmd.indexCount,
    firstIndex: cmd.firstIndex,
    isU32Direct: cmd.indexKind === INDEX_KIND_UINT32 && cmd.indirectBuffer === undefined,
    indirectBuffer: cmd.indirectBuffer,
    indirectByteOffset: cmd.indirectByteOffset,
  };
}

export function addGeometryRoutingDebugPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  mainDepth: KernelGraphTextureHandle,
  renderScale?: number,
): Result<KernelGraphTextureHandle, KernelError> {
  const scaleDesc =
    renderScale !== undefined && renderScale < 0.999
      ? { size: 'surface-scaled' as const, scale: renderScale }
      : { size: 'surface' as const };
  const rawIdRes = builder.createTexture('geometry-routing-raw-id', {
    format: 'rg32uint',
    ...scaleDesc,
  });
  if (!rawIdRes.ok) return rawIdRes;
  const hitCountRes = builder.createTexture('geometry-routing-hitcount', {
    format: 'rgba8unorm',
    ...scaleDesc,
  });
  if (!hitCountRes.ok) return hitCountRes;
  const depthRes = builder.createTexture('geometry-routing-depth', {
    format: 'depth32float',
    ...scaleDesc,
  });
  if (!depthRes.ok) return depthRes;
  const packedRes = builder.createTexture('geometry-routing-id', {
    format: 'rgba32uint',
    ...scaleDesc,
  });
  if (!packedRes.ok) return packedRes;

  const mainDepthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const encoded: EncodedRoutingDraw[] = [];
  const rasterRes = builder.addRasterPass('geometry-routing-raster', {
    when: (frame) => !frame.compositeOnly && frame.geometryRoutingPlan?.active === true,
    reads: [mainDepthView],
    colorAttachments: [
      { target: rawIdRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: hitCountRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: depthRes.value,
      loadOp: 'clear',
      storeOp: 'discard',
      clearDepth: 0.0,
    },
    prepare(frame, res) {
      encoded.length = 0;
      const plan = frame.geometryRoutingPlan;
      if (plan?.active !== true || plan.shaderId === 0) return;
      for (let i = 0; i < plan.draws.length; i++) {
        const cmd = plan.draws[i];
        if (cmd !== undefined) {
          encoded.push(prepareSingleRoutingBinding(frame, res, plan, cmd, mainDepthView));
        }
      }
    },
    encode(pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) {
      const plan = frame.geometryRoutingPlan;
      if (plan?.active !== true || plan.shaderId === 0 || encoded.length === 0) return;
      applyPassViewportScissor(pass, frame);
      let curBits = -1;
      for (let i = 0; i < encoded.length; i++) {
        const d = encoded[i];
        if (d === undefined) continue;
        if (d.stateBits !== curBits) {
          curBits = d.stateBits;
          pass.setShaderPipeline(plan.shaderId, d.stateBits, 1, 0);
        }
        pass.setBindGroup(0, d.bg);
        if (d.indirectBuffer !== undefined && d.indirectByteOffset !== undefined) {
          pass.drawIndirect(d.indirectBuffer, d.indirectByteOffset);
        } else if (d.isU32Direct) {
          pass.draw(d.indexCount, 1, d.firstIndex, 0);
        } else {
          pass.draw(d.indexCount, 1, 0, 0);
        }
      }
    },
  });
  if (!rasterRes.ok) return rasterRes;

  let packBg: BindingSetId = 0 as BindingSetId;
  const packRes = builder.addRasterPass('geometry-routing-pack', {
    when: (frame) => !frame.compositeOnly && frame.geometryRoutingPlan?.active === true,
    reads: [rawIdRes.value, hitCountRes.value, mainDepthView],
    colorAttachments: [
      { target: packedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(frame, res) {
      packBg = 0 as BindingSetId;
      const plan = frame.geometryRoutingPlan;
      if (plan?.active !== true || plan.packShaderId === 0) return;
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, rawIdRes.value);
      res.bindTexture(b, 1, hitCountRes.value);
      res.bindTexture(b, 2, mainDepthView);
      packBg = b.finish();
    },
    encode(pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) {
      const plan = frame.geometryRoutingPlan;
      if (plan?.active !== true || plan.packShaderId === 0 || packBg === 0) return;
      applyPassViewportScissor(pass, frame);
      pass.setShaderPipeline(plan.packShaderId, 0, 1, 0);
      pass.setBindGroup(0, packBg);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!packRes.ok) return packRes;

  const rbRes = builder.addReadbackPass('geometry-routing-readback', {
    when: (frame) =>
      !frame.compositeOnly &&
      frame.geometryRoutingPlan?.active === true &&
      frame.geometryRoutingReadbackTicketId !== undefined,
    source: packedRes.value,
    ticketId: (frame) => frame.geometryRoutingReadbackTicketId ?? 0,
  });
  if (!rbRes.ok) return rbRes;

  return ok(packedRes.value);
}
