import type { MeshAsset, Result } from '@forgeax/engine-types';
import { rustMeshEdgeKinds } from '@forgeax/modeling-kernel/poly';
import { flagSharpness } from './crease';
import { cos } from './dmath';
import type { ModelingError } from './errors';
import { dot, faceNormal } from './geom';
import { type CornerChannelName, type EditMesh, NONE } from './mesh';
import { syncTsToRust } from './mesh-store-rust';
import type { ExportTopology } from './mesh-topology';
import type { NurbsSurface } from './nurbs';
import type { OpDiagnostic } from './ops';
import { rustStoreExportMesh } from './rust-mesh-export';
import type { SurfaceContract } from './surface-contract';

/**
 * Export normal mode. `weighted` weighs each face by corner angle x area (mid-poly hard
 * surface); with `bevelBorrow` (degrees) faces smaller than a fifth of the largest face of
 * their normal group drop out of it wherever such a large face lies within that angle, so
 * large faces stay exactly flat and bevels interpolate between their neighbours' normals;
 * `faceWeight` multiplies the weight of faces carrying a tag. `transfer` takes each
 * render vertex's normal from the nearest point of a source mesh (FXEM snapshot) that
 * faces the same side, exported with `sourceNormals` (default smooth);
 * vertices split only at sharp edges.
 */
export type NormalMode = NormalShading & {
  /**
   * `'seams'`: a seam-bounded split for baked assets. An edge the shading would harden stays
   * smooth unless uv0 is discontinuous across it, so no hard edge lies inside a UV island and
   * the baked normal map carries the crease (default: split wherever the shading hardens).
   */
  readonly split?: 'seams';
};

/** The shading rule of a `NormalMode`. */
type NormalShading =
  | { readonly mode: 'smooth' }
  | { readonly mode: 'flat' }
  | {
      readonly mode: 'weighted';
      readonly bevelBorrow?: number;
      readonly faceWeight?: Readonly<Record<string, number>>;
    }
  | { readonly mode: 'autoSmooth'; readonly angle: number }
  /**
   * Exact patch normals: a corner of an `m.surface` face (its patch-name tag and patch coordinates)
   * within `SURFACE_TOLERANCE` of its patch takes the patch normal; corners sharing a vertex
   * across a smooth edge take their mean when every corner's patch normal agrees within 1
   * degree; any other corner takes the default `weighted` normal.
   */
  | { readonly mode: 'surface' }
  | {
      readonly mode: 'transfer';
      readonly from: Uint8Array;
      readonly sourceNormals?: Exclude<NormalMode, { readonly mode: 'transfer' }>;
    };

/**
 * Bits of `edgeKinds`. `boundary`: one face. `seam`: uv0 is discontinuous across the edge
 * (an island border; `EDGE_SEAM` stays the author's request). `hard`: export normals split
 * across it. `crease`: a finite crease level. `smooth`: an interior edge that is not hard (G1).
 */
export const EDGE_KIND = { boundary: 1, seam: 2, hard: 4, crease: 8, smooth: 16 } as const;

export interface ExportOptions {
  readonly normals?: NormalMode;
  /** Report `topology` of the source mesh welded at distance 0 (default off). */
  readonly checkTopology?: boolean;
  /** Report the P2-S1 surface contract findings in `diagnostics` (the export is unchanged). */
  readonly surface?: SurfaceContract;
  /** Emit `'interleaved'` to omit duplicate per-channel arrays on the resulting MeshAsset. */
  readonly attributeStorage?: 'interleaved';
  /**
   * The session's recorded patches, for `{ mode: 'surface' }`.
   * @internal
   */
  readonly surfaces?: readonly { readonly name: string; readonly surface: NurbsSurface }[];
  /**
   * The corner channel holding the patch domain (default `domain`).
   * @internal
   */
  readonly domain?: CornerChannelName;
}

export interface ExportReport {
  readonly faces: number;
  readonly triangles: number;
  /** Vertices after splitting by normal group and corner values (the GPU count). */
  readonly gpuVertices: number;
  readonly materialSlots: readonly string[];
  readonly aabb: readonly [number, number, number, number, number, number];
  /** Triangles dropped because they are thinner than the f32 grid at their coordinates. */
  readonly slivers: number;
  /** With `checkTopology`: free and non-manifold edges and components of the source faces. */
  readonly topology?: ExportTopology;
  /** With `{ mode: 'surface' }`: render vertices with an exact patch normal, and all of them. */
  readonly exactNormals?: readonly [number, number];
  /** Present only when a render attribute was explicitly used for the patch domain. */
  readonly normalDomain?: CornerChannelName;
  /**
   * With `{ mode: 'surface' }`: an `info` when the session records patches but no render
   * vertex lies on them (the recorded patches stay where `m.surface` built them, so a later
   * translate or rotate leaves every vertex off its patch and all normals weighted; `mirror`
   * records the reflected patches).
   */
  readonly diagnostics?: readonly OpDiagnostic[];
}

/** One clip a rig export wrote. */
export interface ClipReport {
  readonly name: string;
  /** Source key: `animation-clip/<key>/<name>`. */
  readonly key: string;
  readonly loop: boolean;
  readonly duration: number;
  /** Samples per channel. */
  readonly frames: number;
}

/**
 * Author attributes of an export beside its GPU buffers (BK47): the provenance maps from render
 * elements to the compacted source mesh, and that mesh's per-face and per-edge tables, so
 * consumers re-attach tags, label, role, part role, sharp, seam and crease without any GPU
 * attribute. Ids are compacted (history-independent, the FXEM order). Every table is an owned
 * copy: writing to one never changes the session or a later export.
 */
export interface ExportSidecar {
  /** Render vertex -> source corner (compacted half-edge id). */
  readonly vertexCorner: Int32Array;
  /** Render triangle -> source face (compacted face id). */
  readonly triangleFace: Int32Array;
  /**
   * Three per render triangle: the source edge of side k (corner k to corner k + 1), or -1 for
   * a diagonal inside its face.
   */
  readonly triangleEdge: Int32Array;
  /** Per source face: label index into `labelNames`. */
  readonly faceLabel: Int32Array;
  /** Per source face: geometric role index into `roleNames`. */
  readonly faceRole: Int32Array;
  /** Per source face: the face flag byte (mirrored, edge round, part role). */
  readonly faceFlags: Uint8Array;
  /** Per source face: `tagWords` words of tag bits (bit t = `tagNames[t]`). */
  readonly faceTags: Uint32Array;
  readonly tagWords: number;
  /** Per source edge: the intent byte (sharp, seam, crease level; see `flagSharpness`). */
  readonly edgeFlags: Uint8Array;
  readonly tagNames: readonly string[];
  readonly labelNames: readonly string[];
  readonly roleNames: readonly string[];
  /** Optional 3-float `[patchId, u, v]` per render vertex when tracked surfaces are present. */
  readonly vertexDomain?: Float32Array;
  /** Optional 3-float `[patchId, u, v]` per triangle index corner (`indices.length * 3` floats), preserving distinct seam domain values across welded render vertices. */
  readonly cornerDomain?: Float32Array;
}

export interface ExportResult {
  readonly mesh: MeshAsset;
  readonly report: ExportReport;
  readonly sidecar: ExportSidecar;
}

/** Suffix of the patch `m.mirror` records for each recorded patch (then `.k` if taken). */
export const MIRROR_SUFFIX = '.mirror';
const RECORDED_SUFFIX = /\.(\d+|mirror)$/;

/** UV coordinates closer than this are one corner value. */
const UV_EPSILON = 1e-6;

function sameUv(a: Float32Array | undefined, b: Float32Array | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return (
    Math.abs((a[0] as number) - (b[0] as number)) <= UV_EPSILON &&
    Math.abs((a[1] as number) - (b[1] as number)) <= UV_EPSILON
  );
}

/**
 * Whether uv0 is continuous across interior edge `e` (false without uv0).
 * @internal
 */
export function uvContinuous(mesh: EditMesh, e: number): boolean {
  const h = e * 2;
  const t = h + 1;
  return (
    sameUv(mesh.corner('uv0', h), mesh.corner('uv0', mesh.hNext[t] as number)) &&
    sameUv(mesh.corner('uv0', mesh.hNext[h] as number), mesh.corner('uv0', t))
  );
}

function shadedSmooth(mesh: EditMesh, e: number, a: number, b: number, normals: NormalMode) {
  if (normals.mode === 'flat') return false;
  if (flagSharpness(mesh.eFlags[e] as number) === Infinity) return false;
  if (normals.mode !== 'autoSmooth') return true;
  const cosine = dot(faceNormal(mesh, a), faceNormal(mesh, b));
  return cosine >= cos((normals.angle * Math.PI) / 180) - 1e-12;
}

/**
 * Whether export normals are shared across edge `e` under `normals` (no infinite crease, both
 * faces present, within the autoSmooth angle; under `split: 'seams'` also every edge inside a
 * UV island). The hard-edge definition shared by the export normal groups, the bake checks and
 * `edgeKinds` (which is this query over every edge).
 * @internal
 */
export function smoothAcross(mesh: EditMesh, e: number, normals: NormalMode): boolean {
  const a = mesh.hFace[e * 2] as number;
  const b = mesh.hFace[e * 2 + 1] as number;
  if (a === NONE || b === NONE) return false;
  if (shadedSmooth(mesh, e, a, b, normals)) return true;
  return normals.split === 'seams' && uvContinuous(mesh, e);
}

/**
 * Whether `value` is a valid `respectSharp`: a boolean or a `NormalMode` object.
 * @internal
 */
export function isRespectSharp(value: unknown): value is boolean | NormalMode {
  if (typeof value === 'boolean') return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { mode?: unknown }).mode === 'string'
  );
}

/**
 * Whether the shading of `normals` hardens interior edge `e`, before any `split`: the hard
 * edges a UV planner given `respectSharp: NormalMode` cuts, so its islands bound them.
 * @internal
 */
export function shadingHard(mesh: EditMesh, e: number, normals: NormalMode): boolean {
  const a = mesh.hFace[e * 2] as number;
  const b = mesh.hFace[e * 2 + 1] as number;
  return a !== NONE && b !== NONE && !shadedSmooth(mesh, e, a, b, normals);
}

/**
 * Tag indices of a recorded patch name. Names may carry `.k` suffixes that make repeated patch
 * names unique and `.mirror` suffixes of reflected patches; faces keep the tag of the name they
 * started with.
 */
export function patchTags(mesh: EditMesh, recorded: string): number[] {
  const tags: number[] = [];
  for (let name = recorded, base = ''; ; name = base) {
    tags.push(mesh.tagIndex(name, false));
    base = name.replace(RECORDED_SUFFIX, '');
    if (base === name) break;
  }
  return tags;
}

function serializeEdgeKindsNormals(normals: NormalMode): string {
  const out: Record<string, unknown> = {};
  if (normals.split !== undefined) out.split = normals.split;
  if (normals.mode === 'flat') {
    out.mode = 'flat';
  } else if (normals.mode === 'autoSmooth') {
    out.mode = 'autoSmooth';
    out.angle = Number.isFinite(normals.angle) ? normals.angle : null;
  } else {
    out.mode = 'smooth';
  }
  return JSON.stringify(out);
}

/**
 * The derived per-edge classification (`EDGE_KIND` bits, indexed by edge id) under the
 * export normal mode, for inspection and tests: the export normal groups and the UV planners
 * read its single-edge queries (`smoothAcross`, `shadingHard`). Simplify, remesh and lowpoly run
 * before any UV exists and still read the author `EDGE_SHARP` flag directly; the table is
 * observational for them. Computed at use and never written back: edge flags stay author intent.
 */
export function edgeKinds(mesh: EditMesh, normals: NormalMode): Uint8Array {
  const edgeCount = mesh.halfHighWater >> 1;
  if (edgeCount === 0) return new Uint8Array(0);
  const edgeMap: number[] = [];
  const synced = syncTsToRust(mesh, { domain: 'edge', ids: edgeMap });
  if (!synced.ok) throw new Error(synced.error.message);
  const store = synced.value;
  try {
    const res = rustMeshEdgeKinds(store.rustMesh, serializeEdgeKindsNormals(normals));
    if (!res.ok) throw new Error(res.error.reason);
    if (!res.value.ok) throw new Error(res.value.error.message);
    const rustKinds = res.value.kinds;
    const out = new Uint8Array(edgeCount);
    for (const e of mesh.edges()) {
      const re = edgeMap[e];
      if (re !== undefined) out[e] = rustKinds[re] ?? 0;
    }
    return out;
  } finally {
    store.dispose();
  }
}

/**
 * Export a compacted mesh to an immutable MeshAsset. Normals derive from sharp
 * edges and the normal mode; render vertices split exactly on the integer tuple
 * (vertex, normal group, corner value bits), never on a distance threshold.
 */
export function exportMesh(
  mesh: EditMesh,
  options: ExportOptions = {},
): Result<ExportResult, ModelingError> {
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    return rustStoreExportMesh(store, options, false);
  } finally {
    store.dispose();
  }
}
