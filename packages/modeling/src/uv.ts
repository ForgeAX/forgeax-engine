import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import {
  rustMeshEdgeConnectedFaceGroups,
  rustUvCheckerRgba8,
  rustUvFaceOwners,
  rustUvHeatmapRgba8,
  rustUvOrientation2d,
} from '@forgeax/modeling-kernel/poly';
import { maxOf, minOf } from './arrays';
import type { ComputeBackend, ComputePolicy, UnwrapMethod, UvPinRule } from './compute/job';
import { measureUv } from './compute/uv-ts';
import { cos } from './dmath';
import {
  invalidArgument as __uv_patch_fail,
  degenerateGeometry,
  modelingFailure as fail,
  failedPrecondition,
  invalidArgument,
  type ModelingError,
  modelingError,
} from './errors';
import type { NormalMode } from './finish';
import {
  cross,
  dot,
  length,
  newell,
  normalize,
  orient2d,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import { CORNER_CHANNEL_DIMENSIONS, type CornerChannelName, type EditMesh, NONE } from './mesh';
import {
  type CornerChannelView,
  type EditMeshSoaViews,
  kernelErrorToModelingError,
  type RustEditMeshStore,
} from './mesh-store-rust';
import type { Model } from './model';
import { storeFaceHalves, storePosition } from './model-rust-jobs';
import type { OpDiagnostic, RoleCounts } from './ops';
import { type EdgeSelector, localFaceTriangles } from './selectors';

export type TrimTiling = 'none' | 'u';

export interface TrimRegion {
  readonly sheet: string;
  readonly id: string;
  readonly family: string;
  readonly scale: number;
  readonly variant: number;
  readonly resolution: number;
  readonly rect: readonly [number, number, number, number];
  readonly uv: readonly [number, number, number, number];
  readonly size: readonly [number, number];
  readonly density: readonly [number, number];
  readonly tiling: TrimTiling;
  readonly period?: number;
  readonly key?: string;
  readonly inset: number;
}

export type UvChannel = 'uv0' | 'uv1';

/**
 * Canonical internal metric UV scale unit shared across Rust `kernel-core::uv::pipeline`
 * and TS UV projection helpers (`uv = pos_meters / metersPerUv`).
 *
 * Proposed `SolidUnwrapUvOptions` migration for batch integration:
 * - Add explicit `readonly metersPerUv?: number` and `readonly uvPerMeter?: number`
 *   (mutually exclusive; never silently invert existing `scale`).
 * - Keep bare `scale?: number` explicitly interpreted as `uvPerMeter` until callers
 *   migrate and the next version boundary retires ambiguous bare `scale`.
 * - Wire `mk_solid_project_box_uv_ex(h, u_scale, v_scale, scale_unit, offset_u, offset_v, align_axis, origin_mode, channel_id, flags)`
 *   using `UvScale::from_unit_code(scale_unit, value)`.
 */
export const CANONICAL_UV_SCALE_UNIT = 'metersPerUv' as const;
export type UvScaleUnit = 'metersPerUv' | 'uvPerMeter';

export type UvScaleSpec =
  | { readonly metersPerUv: number; readonly uvPerMeter?: never }
  | { readonly uvPerMeter: number; readonly metersPerUv?: never };

function resolveScalarUvScale(
  scale: number | UvScaleSpec,
  unit: UvScaleUnit,
  target: UvScaleUnit,
): Result<number, ModelingError> {
  let sourceUnit: UvScaleUnit = unit;
  let value: number;
  if (typeof scale === 'number') {
    value = scale;
  } else {
    const raw = scale as { readonly metersPerUv?: number; readonly uvPerMeter?: number };
    if (raw.metersPerUv !== undefined && raw.uvPerMeter !== undefined) {
      return invalidArgument(
        'specify either metersPerUv or uvPerMeter, not both',
        { metersPerUv: raw.metersPerUv, uvPerMeter: raw.uvPerMeter },
        'pass only one explicit UV scale unit',
      );
    }
    if (raw.metersPerUv !== undefined) {
      sourceUnit = 'metersPerUv';
      value = raw.metersPerUv;
    } else if (raw.uvPerMeter !== undefined) {
      sourceUnit = 'uvPerMeter';
      value = raw.uvPerMeter;
    } else {
      return invalidArgument('scale specifies a positive finite metersPerUv or uvPerMeter value', {
        scale,
      });
    }
  }
  if (!Number.isFinite(value) || value <= 0) {
    return invalidArgument(`${sourceUnit} must be finite and > 0`, { [sourceUnit]: value });
  }
  if (sourceUnit === target) return ok(value);
  const converted = 1 / value;
  if (!Number.isFinite(converted) || converted <= 0) {
    return invalidArgument(`${sourceUnit} reciprocal is out of representable range`, {
      [sourceUnit]: value,
    });
  }
  return ok(converted);
}

/** Resolve any explicit UV scale specification to canonical `metersPerUv`. */
export function resolveMetersPerUv(
  scale: number | UvScaleSpec,
  unit: UvScaleUnit = CANONICAL_UV_SCALE_UNIT,
): Result<number, ModelingError> {
  return resolveScalarUvScale(scale, unit, 'metersPerUv');
}

/** Resolve any explicit UV scale specification to `uvPerMeter` (`1 / metersPerUv`). */
export function resolveUvPerMeter(
  scale: number | UvScaleSpec,
  unit: UvScaleUnit = CANONICAL_UV_SCALE_UNIT,
): Result<number, ModelingError> {
  return resolveScalarUvScale(scale, unit, 'uvPerMeter');
}

/** Seam source of an unwrap: marked seams, marked seams plus sharp edges, or marked seams plus a selection. */
export type SeamSource = 'marked' | 'sharp' | EdgeSelector;

export interface UnwrapOptions {
  /** 'lscm' (default): per-island least-squares conformal map; 'expmap': geodesic polar coordinates for small patches. */
  readonly method?: UnwrapMethod;
  /** Where to cut (default 'marked': edges flagged by `markSeam`). */
  readonly seams?: SeamSource;
  /** LSCM pins (default 'boundary': the farthest-apart pair on the longest boundary loop). */
  readonly pins?: UvPinRule;
  readonly channel?: UvChannel;
  /**
   * Relative residual of the CGLS fallback (default 1e-9). LSCM solves each island
   * directly; CGLS takes an island whose envelope exceeds the direct limit.
   */
  readonly tolerance?: number;
  /** Iteration cap of the CGLS fallback. */
  readonly maxIterations?: number;
  /**
   * `'slim'`: refine every island that is not a rectified grid by SLIM
   *, flip-free minimization of the symmetric Dirichlet energy that
   * penalizes stretch and compression alike. An island keeps the refined layout only
   * if it has no flipped triangle, a lower energy, no more self-overlap and no wider
   * texel density spread than the unwrap; a folded disk restarts from its Tutte
   * embedding. The info diagnostic reports `refined`, `refineRejected`,
   * `refineIterations`, `energyBefore` / `energyAfter` (4 is isometric) and `overlaps`.
   * Default: off, the unwrap is unchanged.
   */
  readonly refine?: 'slim';
  readonly compute?: ComputePolicy;
  /** Work units for the job (default: the session budget). */
  readonly budget?: number;
}

/** Island spacing: texels, or `{ mips: k }` for 2^(k+1) texels (separate charts down to mip k). */
export type UvPadding = number | { readonly mips: number };

/** Texels of the smallest mip level the default protection keeps free of bleeding. */
const PROTECT_TEXELS = 128;

/**
 * The one default of mip protection: the largest k with resolution / 2^k >= 128,
 * so charts and regions stay apart down to the 128-texel level. Bake `protectMip` and
 * trim-sheet padding (`{ mips: k }`) default to it.
 * @internal Options default through it; authors never pass it.
 */
export function defaultProtectMip(resolution: number): number {
  let k = 0;
  while (resolution / (1 << (k + 1)) >= PROTECT_TEXELS) k++;
  return k;
}

/** Padding in texels: `{ mips: k }` is 2^(k+1); NaN when malformed. */
export function paddingTexels(padding: UvPadding): number {
  if (typeof padding === 'number') return padding;
  const k = padding?.mips;
  return Number.isInteger(k) && k >= 0 && k <= 10 ? 1 << (k + 1) : Number.NaN;
}

export interface PackOptions {
  /** Square atlas size in texels; padding and the texel density metric refer to it. */
  readonly resolution: number;
  /**
   * Texels between islands (half of it at the atlas border), or `{ mips: k }` for
   * 2^(k+1) texels, so islands stay apart down to mip k.
   */
  readonly padding: UvPadding;
  /**
   * Reorient islands to their minimal bounding rectangle and allow quarter turns
   * (default true); `{ step: 45 }` also tries eighth turns (raster only).
   */
  readonly rotate?: boolean | { readonly step: 90 | 45 };
  /**
   * Island orientation when `rotate` is on. `'straight'` (default): the dominant boundary direction on
   * an axis when enough of the boundary agrees, else the minimal rectangle. `'minimal'`: the minimal
   * rectangle only. `'worldUp'`: world +Y projected onto the island points to +v (the area-weighted mean
   * over its faces; wood grain, brushed metal) and no island is turned afterwards, so the pack only
   * translates them; an island whose mean projection is under 0.2 of unit (a floor) keeps `'straight'`.
   */
  readonly orient?: 'minimal' | 'straight' | 'worldUp';
  /** Scale islands to their 3D area before packing, for one texel density (default true). */
  readonly normalize?: boolean;
  /**
   * 'skyline' (default): bounding rectangles on a skyline; 'raster': conservative cell
   * masks (atlas cells of at most 512 per side), so small islands fill holes and the
   * concave parts of large ones.
   */
  readonly method?: 'skyline' | 'raster';
  /**
   * Congruent islands (same triangles, same shape up to quarter turns) share one placement and identical UVs.
   * `'mirrored'` also stacks the island of every `FACE_MIRRORED` copy onto the island of the faces it reflects
   * (`mirror` makes them; paired by position), each paired vertex taking its partner's UV: the copy's triangles
   * come out inverted, which is the mirror image. Copies without a partner keep their own texels and are counted
   * in `unpaired`; pairs whose material or tags differ are warned about. Plan with `uv.plan({ mirror: 'mirrored' })` so both halves are cut alike.
   */
  readonly stack?: boolean | 'mirrored';
  /**
   * Round every island's bounding rectangle to whole texels, so axis-aligned island edges sit
   * on pixel boundaries (an island that would stretch more than 6% on an axis is only
   * translated). Use it with a small atlas, where texel-exact trim-sheet edges matter.
   */
  readonly snap?: boolean;
  /**
   * Regular layout (raster only): face tags naming the parts. Islands whose faces mostly carry
   * one tag share one rectangular atlas region; regions split the atlas by guillotine cuts
   * proportional to their islands' area, largest part first, so a part reads as one block.
   */
  readonly groups?: readonly string[];
  /**
   * With `groups`: 'tight' also tries, per cut, the smallest region that holds the first side
   * (binary search; about 7x slower, spends at most half of the work budget left when it starts
   * and then falls back to the proportional layout, so the result can depend on `budget`). Default 'proportional'.
   */
  readonly fill?: 'proportional' | 'tight';
  /**
   * Several atlases in one call (raster only; at most 64): tile `t` is the unit cell
   * `(t mod across, floor(t / across))` of the channel, so `floor(uv)` names the tile (an S1
   * material zone when the tile is a zone). `by: 'group'` packs each `groups` entry into its own
   * tile (tile = its index in `groups`); `by: 'zone'` places each `groups` tag in the cell
   * `zones[tag]` (every part needs a cell; `validate({ surface: { zones } })` then passes);
   * `by: 'fit'` fills tile 0 first, in priority then size order, and spills the rest to the next
   * tiles (one sub-atlas per tile when `groups` is given). A part that does not fit a tile fails
   * `model-precondition` with `detail.tile` and `detail.achievable`. `down` defaults to the rows
   * the parts need (`fit`: 1). Stacked islands must stay inside their leader's tile.
   */
  readonly tiles?: {
    readonly across: number;
    readonly down?: number;
    readonly by: 'group' | 'zone' | 'fit';
    readonly zones?: Readonly<Record<string, readonly [number, number]>>;
  };
  /**
   * Face tag -> priority (raster only). An island whose faces mostly carry the tag is placed before
   * lower priorities, and with a `density.target` and tolerance the highest priority keeps the target
   * density while the others may drop to its floor. Unlisted islands rank 0; equal priority keeps
   * the area order. Absent: byte-identical to a pack without it.
   */
  readonly priority?: Readonly<Record<string, number>>;
  /**
   * Pack at `target` texels per meter instead of the largest scale that fits; the scale
   * may drop to target x (1 - tolerance) (default 0) before `model-precondition`, which
   * names the density that does fit (`achievable`). Without `target` the base density is the
   * largest that fits. With `normalize: false`, `target` is the mean density of the layout.
   * `parts` (needs `normalize`): face tag -> multiplier above 0, so an island whose faces mostly
   * carry the tag (the first of the sorted tags on a tie) is packed at multiplier x the base
   * density (1 = base; 2 = twice the texels per meter); the packed base is then the one common
   * scale that fits. `validate({ texelDensity: { parts } })` checks the same table.
   */
  readonly density?: {
    readonly target?: number;
    readonly tolerance?: number;
    readonly parts?: Readonly<Record<string, number>>;
  };
  /**
   * Passes (integer 0 to 8, default 0 = off) that repair UV overlap left by the layout: triangle
   * pairs of different faces that overlap in the packed channel (the exact `validate` predicate)
   * have every edge of their faces cut, those faces are flattened on their own and the atlas is
   * packed again. No seam flag is written; the info diagnostic reports `overlaps` left and
   * `overlapPasses` used. Overlap with faces of `with` sessions is not seen.
   */
  readonly resolveOverlaps?: number;
  /**
   * Other sessions sharing the atlas: their islands (every face) are packed too,
   * and only this session's UVs are written. Pass the same list to each session, this
   * one included, for one shared layout; a list without this session puts it first.
   */
  readonly with?: readonly Model[];
  readonly channel?: UvChannel;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

export interface AutoUvOptions {
  /** Initial farthest-point patches before merging; the chart count never exceeds it (default 100). */
  readonly maxCharts?: number;
  /** Largest area-weighted mean area distortion of a merged chart (default 1.5). */
  readonly maxDistortion?: number;
  /** Largest angle in degrees between the average normals of two merging charts (default 45). */
  readonly maxNormalDeviation?: number;
  /**
   * Hard edges are chart boundaries and seams (default true): `true` takes edges flagged sharp, a
   * `NormalMode` the edges its shading hardens (`edgeKinds` hard); marked seams always are.
   */
  readonly respectSharp?: boolean | NormalMode;
  /** Per-chart flattening (default 'lscm'). */
  readonly method?: UnwrapMethod;
  /** `'slim'`: SLIM-refine every chart after the flattening, behind the `UnwrapOptions.refine` gate (default off). */
  readonly refine?: 'slim';
  /** Square atlas size in texels for the pack. */
  readonly resolution: number;
  /** Texels between charts in the pack, or `{ mips: k }` (see `PackOptions.padding`). */
  readonly padding: UvPadding;
  /** The uv.pack options of the same names; absent ones keep their uv.pack defaults. */
  readonly pack?: Pick<PackOptions, 'method' | 'rotate' | 'orient' | 'stack' | 'snap' | 'density'>;
  readonly channel?: UvChannel;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

/** Session facts a UV job needs: tolerance and the compute policy context. */
export interface UvContext {
  readonly tolerance: number;
  readonly policy: ComputePolicy;
  readonly native?: ComputeBackend;
  readonly signal?: { readonly aborted: boolean };
  readonly budget?: number;
}

const ISLAND_DETAIL_LIMIT = 32;

export interface StraightenOptions {
  /** Only boundary chains with an edge in the selection (default: every island's boundary). */
  readonly edges?: EdgeSelector;
  /**
   * Degrees (default 20, in (0, 90)): a boundary turn above it is a corner that ends a chain,
   * and a chain whose edges stay within it of the chord between its corners is straightened.
   */
  readonly maxAngle?: number;
  /** An island keeps the result only if its largest stretch grows by at most this factor (default 1.15, >= 1). */
  readonly maxStretch?: number;
  readonly channel?: UvChannel;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

// ---- trim regions: uv.trim and uv.swatch ----------------------------------------

/** How an instance's extent along one region axis becomes UVs. */
export type TrimFit = 'metric' | 'fit' | 'tile';

/** Per-instance variation (clone breaking), all from a deterministic instance hash. */
export interface TrimVariation {
  /** Variant of a family per instance: 'hash' (default when the family has variants) or an index. */
  readonly variant?: 'hash' | number;
  /** Quarter turns in region space: 'hash' or 0 / 90 / 180 / 270 (90 and 270 on square cells only). */
  readonly rotate?: 'hash' | 0 | 90 | 180 | 270;
  /** Mirror along u: 'hash' or fixed. Mirrored UVs flip the tangent sign; export splits their vertices. */
  readonly mirror?: 'hash' | boolean;
  /** Strips: start each instance at a whole-period phase picked by the hash. */
  readonly phase?: 'hash';
  /** Seed of the instance hash (default 0). */
  readonly seed?: number;
  /**
   * Write the instance hash in [0, 1) into the corner color alpha, the per-instance
   * variation lane a material reads for tint or wear (default false). One documented
   * lane until the surface contract names its mask targets.
   */
  readonly hashTo?: boolean;
}

export interface TrimUvOptions {
  /** One atlas region, or a family of size and appearance variants. */
  readonly region: TrimRegion | readonly TrimRegion[];
  /**
   * World direction that runs along the region's u (projected into each instance's
   * plane), or 'longest' (default): the long side of the instance's minimal rectangle.
   */
  readonly axis?: 'longest' | Tuple3;
  /**
   * Per region axis: 'metric' keeps meters (the region's texel density; the instance
   * must fit), 'fit' stretches the instance over the region, 'tile' (u of a 'u' strip
   * only) keeps meters and repeats past the region. Default u: 'tile' on a strip, else
   * 'metric'; v: 'metric'.
   */
  readonly fit?: { readonly u?: TrimFit; readonly v?: Exclude<TrimFit, 'tile'> };
  /** Meters added along u and v before mapping (a phase for tiling, a position in a larger cell). */
  readonly offset?: readonly [number, number];
  /** Where u and v start: each instance's own minimum (default 'instance') or the world origin's projection ('world', continuous tiling across instances). */
  readonly anchor?: 'instance' | 'world';
  /**
   * Instances are face runs connected across edges that are not seams or sharp and turn
   * by at most this many degrees (default 30, the hard-edge rule).
   */
  readonly split?: number;
  readonly variation?: TrimVariation;
  /** Warn only when an axis exceeds this relative deviation from its declared density. */
  readonly tolerance?: number;
  readonly channel?: UvChannel;
}

export interface SwatchUvOptions {
  readonly region: TrimRegion;
  readonly channel?: UvChannel;
}

function inspectStoreFaceUvOrientation(
  values: Float32Array,
  halves: readonly number[],
  indices: readonly number[],
): { readonly zero: boolean; readonly inverted: boolean } {
  let zero = false;
  let inverted = false;
  for (let i = 0; i < indices.length; i += 3) {
    const h0 = halves[indices[i] as number] as number;
    const h1 = halves[indices[i + 1] as number] as number;
    const h2 = halves[indices[i + 2] as number] as number;
    const turn = orient2d(
      values[h0 * 2] ?? 0,
      values[h0 * 2 + 1] ?? 0,
      values[h1 * 2] ?? 0,
      values[h1 * 2 + 1] ?? 0,
      values[h2 * 2] ?? 0,
      values[h2 * 2 + 1] ?? 0,
    );
    if (turn === 0) zero = true;
    if (turn < 0) inverted = true;
  }
  return { zero, inverted };
}

/** Soft effect assertion directly on a `RustEditMeshStore`: zero-area and inverted UV triangles. */
export function checkWrittenOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  channel: UvChannel,
  op: string,
  diagnostics: OpDiagnostic[],
  mirrored: ReadonlySet<number> = new Set(),
  reflected: ReadonlySet<number> = new Set(),
): number[] {
  const v = store.views();
  const ch = store.channelViews(channel);
  if (ch === undefined) return [];
  let flat = 0;
  let flipped = 0;
  const reflectedInverted: number[] = [];
  for (const f of faces) {
    const halves = storeFaceHalves(v, f);
    if (halves.length < 3) continue;
    const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
    const indices = halves.length === 3 ? [0, 1, 2] : triangulateLoop(pts);
    if (indices === undefined) continue;
    const check = inspectStoreFaceUvOrientation(ch.values, halves, indices);
    if (check.zero) flat++;
    if (reflected.has(f)) {
      if (check.inverted) reflectedInverted.push(f);
    } else if (check.inverted !== mirrored.has(f)) {
      flipped++;
    }
  }
  if (flat > 0 || flipped > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${op}: ${flat} face(s) have zero-area and ${flipped} face(s) inverted UV triangles; add seams or check the faces for slivers`,
      detail: { zeroArea: flat, flipped },
    });
  }
  return reflectedInverted;
}

/** Relative extent overshoot a 'metric' axis still accepts (float noise of exact fits). */
const FIT_SLACK = 1e-6;

function checkRegion(region: TrimRegion): Result<TrimRegion, ModelingError> {
  const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const ok4 = (a: unknown) => Array.isArray(a) && a.length === 4 && a.every(finite);
  const ok2 = (a: unknown) =>
    Array.isArray(a) && a.length === 2 && a.every((v) => finite(v) && (v as number) > 0);
  if (
    typeof region !== 'object' ||
    region === null ||
    !ok4(region.rect) ||
    !ok4(region.uv) ||
    !ok2(region.size) ||
    !ok2(region.density) ||
    (region.tiling !== 'none' && region.tiling !== 'u') ||
    !(finite(region.scale) && region.scale > 0) ||
    !(finite(region.inset) && region.inset >= 0) ||
    !(Number.isInteger(region.variant) && region.variant >= 0) ||
    !(Number.isInteger(region.resolution) && region.resolution > 0)
  ) {
    return invalidArgument(
      'region is a TrimRegion',
      { region: typeof region === 'object' && region !== null ? region.id : region },
      'provide a pixel rectangle, UV bounds, physical size and density for both axes',
    );
  }
  return ok(region);
}

/** An orthonormal pair spanning the plane of unit `n`. */
function planeBasis(n: Tuple3): [Tuple3, Tuple3] {
  const helper: Tuple3 =
    Math.abs(n[0]) <= Math.abs(n[1]) && Math.abs(n[0]) <= Math.abs(n[2])
      ? [1, 0, 0]
      : Math.abs(n[1]) <= Math.abs(n[2])
        ? [0, 1, 0]
        : [0, 0, 1];
  const e1 = normalize(cross(helper, n));
  return [e1, cross(n, e1)];
}

/** The direction or its opposite, whichever has a positive largest component. */
function canonicalSign(d: Tuple3): Tuple3 {
  let k = 0;
  for (let i = 1; i < 3; i++)
    if (Math.abs(d[i] as number) > Math.abs(d[k] as number) + 1e-12) k = i;
  return (d[k] as number) < 0 ? [-d[0], -d[1], -d[2]] : d;
}

interface InstanceFrame {
  readonly n: Tuple3;
  readonly s: Tuple3;
  readonly t: Tuple3;
}

function storeFaceNewell(v: EditMeshSoaViews, f: number): Tuple3 {
  const halves = storeFaceHalves(v, f);
  const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  return newell(pts);
}

function storeFaceArea(v: EditMeshSoaViews, f: number): number {
  const n = storeFaceNewell(v, f);
  return 0.5 * Math.sqrt(dot(n, n));
}

function storeFaceVertexSet(v: EditMeshSoaViews, faces: readonly number[]): Set<number> {
  const verts = new Set<number>();
  for (const f of faces) {
    for (const h of storeFaceHalves(v, f)) verts.add(v.hVert[h] ?? 0);
  }
  return verts;
}

/**
 * The instance's plane frame on `EditMeshSoaViews`: area-weighted normal, s along `axis`
 * (or the long side of the minimal rectangle via `rustUvOrientation2d`) and t = n x s.
 */
function instanceFrameOnViews(
  v: EditMeshSoaViews,
  faces: readonly number[],
  axis: 'longest' | Tuple3,
): Result<InstanceFrame, ModelingError> {
  const sum: Tuple3 = [0, 0, 0];
  for (const f of faces) {
    const a = storeFaceNewell(v, f);
    sum[0] += a[0];
    sum[1] += a[1];
    sum[2] += a[2];
  }
  if (!(length(sum) > 0)) {
    return degenerateGeometry('every trimmed instance has a positive area', {
      face: faces[0],
    });
  }
  const n = normalize(sum);
  let s: Tuple3;
  if (axis === 'longest') {
    const [e1, e2] = planeBasis(n);
    const vertices = [...storeFaceVertexSet(v, faces)];
    const pts = new Float64Array(vertices.length * 2);
    for (let i = 0; i < vertices.length; i++) {
      const p = storePosition(v, vertices[i] as number);
      pts[i * 2] = dot(p, e1);
      pts[i * 2 + 1] = dot(p, e2);
    }
    const oriented = rustUvOrientation2d(pts);
    if (!oriented.ok) return err(kernelErrorToModelingError(oriented.error));
    const { dx, dy } = oriented.value;
    s = canonicalSign(
      normalize([dx * e1[0] + dy * e2[0], dx * e1[1] + dy * e2[1], dx * e1[2] + dy * e2[2]]),
    );
  } else {
    const along = sub(axis, [n[0] * dot(axis, n), n[1] * dot(axis, n), n[2] * dot(axis, n)]);
    if (!(length(along) > 1e-6 * Math.max(1, length(axis)))) {
      return invalidArgument(
        "axis has a component in every trimmed instance's plane",
        { face: faces[0], axis, normal: n },
        "use axis: 'longest' for instances that face along the axis",
      );
    }
    s = normalize(along);
  }
  return ok({ n, s, t: cross(n, s) });
}

interface AxisMap {
  readonly lo: number;
  readonly scale: number;
  readonly start: number;
}

/**
 * One region axis: coordinate c -> region fraction (c - lo) * scale + start. Returns
 * the texel density factor relative to the region (1 for metric and tile).
 */
function axisMap(
  fit: TrimFit,
  lo: number,
  hi: number,
  regionLength: number,
  offset: number,
  anchorAtWorld: boolean,
  name: 'u' | 'v',
  face: number,
): Result<AxisMap & { readonly factor: number }, ModelingError> {
  const extent = hi - lo;
  if (fit === 'fit') {
    if (!(extent > 0)) {
      return degenerateGeometry(`every instance has an extent along ${name}`, {
        face,
      });
    }
    return ok({ lo, scale: 1 / extent, start: 0, factor: regionLength / extent });
  }
  const origin = anchorAtWorld ? 0 : lo;
  if (
    fit === 'metric' &&
    (lo - origin + offset < -FIT_SLACK * regionLength ||
      hi - origin + offset > regionLength * (1 + FIT_SLACK))
  ) {
    return failedPrecondition(
      `every instance fits the region along ${name} at its texel density`,
      { face, extent, offset, regionLength },
      `use fit: { ${name}: 'fit' } to stretch, a 'u' strip to tile, or split the faces at the region length`,
    );
  }
  return ok({ lo: origin, scale: 1 / regionLength, start: offset / regionLength, factor: 1 });
}

/** 32-bit integer mix (Murmur3 finalizer style), exact in every realm. */
function mix(h: number, v: number): number {
  let x = Math.imul((h ^ v) >>> 0, 0x9e3779b1);
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  return (x ^ (x >>> 13)) >>> 0;
}

/** Hash in [0, 1) of an instance: its vertex centroid quantized to 0.1 mm, the seed and a stream. */
function instanceHash(c: Tuple3, seed: number, stream: number): number {
  let h = mix(seed >>> 0, stream);
  for (const v of c) h = mix(h, Math.round(v * 1e4) | 0);
  return h / 4294967296;
}

/** The members of a region or family argument, checked to share one sheet and family. */
function familyOf(
  region: TrimRegion | readonly TrimRegion[],
): Result<readonly TrimRegion[], ModelingError> {
  const list = Array.isArray(region) ? (region as readonly TrimRegion[]) : [region as TrimRegion];
  if (list.length === 0) {
    return invalidArgument('a region family has members', {});
  }
  for (const r of list) {
    const checked = checkRegion(r);
    if (!checked.ok) return checked;
  }
  const first = list[0] as TrimRegion;
  const base = (r: TrimRegion) => [r.size[0] / r.scale, r.size[1] / r.scale];
  for (const r of list) {
    const [s0, t0] = base(r) as [number, number];
    const [s1, t1] = base(first) as [number, number];
    if (
      r.sheet !== first.sheet ||
      r.family !== first.family ||
      Math.abs(s0 / s1 - 1) > 1e-9 ||
      Math.abs(t0 / t1 - 1) > 1e-9
    ) {
      return invalidArgument('a region list is one family of one sheet (sheet.families.<id>)', {
        regions: list.map((x) => x.id),
      });
    }
  }
  return ok(list);
}

interface ValidatedTrimConfig {
  readonly members: readonly TrimRegion[];
  readonly head: TrimRegion;
  readonly buckets: readonly number[];
  readonly baseSize: readonly [number, number];
  readonly channel: UvChannel;
  readonly axis: 'longest' | Tuple3;
  readonly fitU: TrimFit;
  readonly fitV: Exclude<TrimFit, 'tile'>;
  readonly offset: readonly [number, number];
  readonly anchor: 'instance' | 'world';
  readonly split: number;
  readonly inset: number;
  readonly tolerance: number | undefined;
  readonly seed: number;
  readonly variant: 'hash' | number;
  readonly rotate: 'hash' | 0 | 90 | 180 | 270;
  readonly mirror: 'hash' | boolean;
  readonly phase: 'hash' | undefined;
  readonly hashTo: boolean;
}

interface TrimInstanceReport {
  readonly face: number;
  readonly faces: number;
  readonly region: string;
  readonly densityU: number;
  readonly densityV: number;
  readonly targetDensityU: number;
  readonly targetDensityV: number;
  readonly deviation: number;
  readonly projectionError: number;
  readonly turn: number;
  readonly mirrored: boolean;
}

function validateTrimVariation(
  options: TrimUvOptions,
  members: readonly TrimRegion[],
  head: TrimRegion,
  fitU: TrimFit,
): Result<
  Pick<ValidatedTrimConfig, 'seed' | 'variant' | 'rotate' | 'mirror' | 'phase' | 'hashTo'>,
  ModelingError
> {
  const variation = options.variation ?? {};
  const seed = variation.seed ?? 0;
  const variantCount = maxOf(members.map((r) => r.variant)) + 1;
  const variant = variation.variant ?? (variantCount > 1 ? 'hash' : 0);
  const rotate = variation.rotate ?? 0;
  const mirror = variation.mirror ?? false;
  const square = members.every((r) => r.rect[2] === r.rect[3]);
  if (
    !(
      variant === 'hash' ||
      (Number.isInteger(variant) && variant >= 0 && variant < variantCount)
    ) ||
    !(rotate === 'hash' || [0, 90, 180, 270].includes(rotate)) ||
    !(mirror === 'hash' || typeof mirror === 'boolean') ||
    !(variation.phase === undefined || variation.phase === 'hash') ||
    !Number.isInteger(seed) ||
    !(variation.hashTo === undefined || typeof variation.hashTo === 'boolean')
  ) {
    return invalidArgument(
      'variation is { variant: hash | index < variants, rotate: hash | 0 | 90 | 180 | 270, mirror: hash | boolean, phase: hash, seed: integer, hashTo: boolean }',
      { variation, variants: variantCount },
    );
  }
  if ((rotate === 90 || rotate === 270) && (!square || fitU === 'tile')) {
    return invalidArgument(
      'quarter turns map into square cells',
      { rotate, region: head.id },
      "use rotate: 180 or 'hash' (which keeps to half turns on non-square regions)",
    );
  }
  return ok({
    seed,
    variant,
    rotate,
    mirror,
    phase: variation.phase,
    hashTo: variation.hashTo === true,
  });
}

function validateTrimFitAndAxis(
  options: TrimUvOptions,
  head: TrimRegion,
  sized: boolean,
): Result<
  {
    readonly axis: 'longest' | Tuple3;
    readonly fitU: TrimFit;
    readonly fitV: Exclude<TrimFit, 'tile'>;
  },
  ModelingError
> {
  const axis = options.axis ?? 'longest';
  if (
    axis !== 'longest' &&
    !(Array.isArray(axis) && axis.length === 3 && axis.every((v) => Number.isFinite(v)))
  ) {
    return invalidArgument("axis is 'longest' or a world direction [x, y, z]", { axis });
  }
  const fitU = options.fit?.u ?? (head.tiling === 'u' ? 'tile' : sized ? 'fit' : 'metric');
  const fitV = options.fit?.v ?? (sized ? 'fit' : 'metric');
  if (!['metric', 'fit', 'tile'].includes(fitU) || !['metric', 'fit'].includes(fitV)) {
    return invalidArgument("fit.u is 'metric', 'fit' or 'tile'; fit.v is 'metric' or 'fit'", {
      fit: options.fit,
    });
  }
  if (fitU === 'tile' && head.tiling !== 'u') {
    return invalidArgument(
      "fit.u 'tile' maps into a region with tiling 'u'",
      { region: head.id, tiling: head.tiling },
      "declare the module with tiling: 'u' (a strip across the sheet), or use 'metric' / 'fit'",
    );
  }
  return ok({ axis, fitU, fitV });
}

function validateTrimOptions(options: TrimUvOptions): Result<ValidatedTrimConfig, ModelingError> {
  const family = familyOf(options.region);
  if (!family.ok) return family;
  const members = family.value;
  const head = members[0] as TrimRegion;
  const buckets = [...new Set(members.map((r) => r.scale))].sort((a, b) => a - b);
  const fitAxis = validateTrimFitAndAxis(options, head, buckets.length > 1);
  if (!fitAxis.ok) return fitAxis;
  const offset = options.offset ?? [0, 0];
  if (!(offset.length === 2 && offset.every((v) => Number.isFinite(v)))) {
    return invalidArgument('offset is [u, v] in meters', { offset });
  }
  const anchor = options.anchor ?? 'instance';
  if (anchor !== 'instance' && anchor !== 'world') {
    return invalidArgument("anchor is 'instance' or 'world'", { anchor });
  }
  const split = options.split ?? 30;
  if (!(Number.isFinite(split) && split >= 0 && split <= 180)) {
    return invalidArgument('split is an angle in [0, 180] degrees', { split });
  }
  const { tolerance } = options;
  if (tolerance !== undefined && !(Number.isFinite(tolerance) && tolerance >= 0)) {
    return invalidArgument('tolerance is a fraction >= 0', { tolerance });
  }
  const vari = validateTrimVariation(options, members, head, fitAxis.value.fitU);
  if (!vari.ok) return vari;
  return ok({
    members,
    head,
    buckets,
    baseSize: [head.size[0] / head.scale, head.size[1] / head.scale],
    channel: options.channel ?? 'uv0',
    ...fitAxis.value,
    offset,
    anchor,
    split,
    inset: head.inset,
    tolerance,
    ...vari.value,
  });
}

function projectInstanceCoords(
  v: EditMeshSoaViews,
  group: readonly number[],
  s: Tuple3,
  t: Tuple3,
) {
  const coords = new Map<number, [number, number]>();
  const centroid: Tuple3 = [0, 0, 0];
  let a0 = Infinity;
  let a1 = -Infinity;
  let b0 = Infinity;
  let b1 = -Infinity;
  for (const f of group) {
    for (const h of storeFaceHalves(v, f)) {
      const vid = v.hVert[h] ?? 0;
      if (coords.has(vid)) continue;
      const p = storePosition(v, vid);
      const ab: [number, number] = [dot(p, s), dot(p, t)];
      coords.set(vid, ab);
      centroid[0] += p[0];
      centroid[1] += p[1];
      centroid[2] += p[2];
      a0 = Math.min(a0, ab[0]);
      a1 = Math.max(a1, ab[0]);
      b0 = Math.min(b0, ab[1]);
      b1 = Math.max(b1, ab[1]);
    }
  }
  centroid[0] /= coords.size;
  centroid[1] /= coords.size;
  centroid[2] /= coords.size;
  return { coords, centroid, a0, a1, b0, b1 };
}

function pickInstanceRegion(
  cfg: ValidatedTrimConfig,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  hash1: number,
): TrimRegion {
  const k = Math.sqrt(((a1 - a0) * (b1 - b0)) / (cfg.baseSize[0] * cfg.baseSize[1]));
  const ratio = (b: number) => (k > 0 ? Math.max(k / b, b / k) : b);
  const bucket = cfg.buckets.reduce(
    (best, b) => (ratio(b) < ratio(best) ? b : best),
    cfg.buckets[0] as number,
  );
  const candidates = cfg.members
    .filter((r) => r.scale === bucket)
    .sort((a, b) => a.variant - b.variant);
  const pick =
    cfg.variant === 'hash'
      ? Math.floor(hash1 * candidates.length)
      : Math.min(cfg.variant, candidates.length - 1);
  return candidates[pick] as TrimRegion;
}

function placeTrimPoint(
  ab: readonly [number, number],
  mu: AxisMap,
  mv: AxisMap,
  fitU: TrimFit,
  mirrored: boolean,
  turn: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
): [number, number] {
  let x = (ab[0] - mu.lo) * mu.scale + mu.start;
  let y = (ab[1] - mv.lo) * mv.scale + mv.start;
  if (mirrored) x = fitU === 'tile' ? -x : 1 - x;
  if (turn === 90) [x, y] = [1 - y, x];
  else if (turn === 180) [x, y] = fitU === 'tile' ? [-x, 1 - y] : [1 - x, 1 - y];
  else if (turn === 270) [x, y] = [y, 1 - x];
  return [u0 + x * (u1 - u0), v0 + y * (v1 - v0)];
}

function mapTrimInstanceOnViews(
  v: EditMeshSoaViews,
  group: readonly number[],
  cfg: ValidatedTrimConfig,
  writes: [number, [number, number]][],
  colors: [number, number][],
  mirroredFaces: Set<number>,
  used: Set<string>,
): Result<TrimInstanceReport, ModelingError> {
  const first = group[0] as number;
  const frame = instanceFrameOnViews(v, group, cfg.axis);
  if (!frame.ok) return frame;
  const { coords, centroid, a0, a1, b0, b1 } = projectInstanceCoords(
    v,
    group,
    frame.value.s,
    frame.value.t,
  );
  const hash = (stream: number) => instanceHash(centroid, cfg.seed, stream);
  const region = pickInstanceRegion(cfg, a0, a1, b0, b1, hash(1));
  used.add(region.id);
  const [x, y, w, h] = region.rect as [number, number, number, number];
  const iu = cfg.fitU === 'tile' ? 0 : cfg.inset;
  if (2 * iu >= w || 2 * cfg.inset >= h) {
    return invalidArgument('inset leaves part of the region', {
      inset: cfg.inset,
      rect: region.rect,
    });
  }
  const [u0, v0, u1, v1] = [
    (x + iu) / region.resolution,
    (y + cfg.inset) / region.resolution,
    (x + w - iu) / region.resolution,
    (y + h - cfg.inset) / region.resolution,
  ];
  const [lengthU, lengthV] = region.size as [number, number];
  const [densityU, densityV] = region.density as [number, number];
  const world = cfg.anchor === 'world';
  let startU = cfg.offset[0] as number;
  if (cfg.phase === 'hash' && cfg.fitU === 'tile' && region.period !== undefined) {
    const repeats = Math.round(lengthU / region.period);
    startU += Math.floor(hash(2) * repeats) * region.period;
  }
  const mu = axisMap(cfg.fitU, a0, a1, lengthU, startU, world && cfg.fitU !== 'fit', 'u', first);
  if (!mu.ok) return mu;
  const mv = axisMap(
    cfg.fitV,
    b0,
    b1,
    lengthV,
    cfg.offset[1] as number,
    world && cfg.fitV !== 'fit',
    'v',
    first,
  );
  if (!mv.ok) return mv;
  const mirrored = cfg.mirror === 'hash' ? hash(3) < 0.5 : cfg.mirror;
  const turns = cfg.fitU === 'tile' ? [0, 180] : w === h ? [0, 90, 180, 270] : [0, 180];
  const turn =
    cfg.rotate === 'hash'
      ? (turns[Math.floor(hash(4) * turns.length)] as number)
      : cfg.fitU === 'tile'
        ? 0
        : cfg.rotate;
  const tint = cfg.hashTo ? hash(5) : undefined;
  let area3d = 0;
  let areaUv = 0;
  for (const f of group) {
    const halves = storeFaceHalves(v, f);
    const uvs = halves.map((he) =>
      placeTrimPoint(
        coords.get(v.hVert[he] ?? 0) as [number, number],
        mu.value,
        mv.value,
        cfg.fitU,
        mirrored,
        turn,
        u0,
        v0,
        u1,
        v1,
      ),
    );
    for (const [i, he] of halves.entries()) {
      writes.push([he, uvs[i] as [number, number]]);
      if (tint !== undefined) colors.push([he, tint]);
    }
    if (mirrored) mirroredFaces.add(f);
    area3d += storeFaceArea(v, f);
    let twice = 0;
    for (let i = 0; i < uvs.length; i++) {
      const p = uvs[i] as [number, number];
      const q = uvs[(i + 1) % uvs.length] as [number, number];
      twice += p[0] * q[1] - q[0] * p[1];
    }
    areaUv += Math.abs(twice) / 2;
  }
  const du = ((w - 2 * iu) / lengthU) * mu.value.factor;
  const dv = ((h - 2 * cfg.inset) / lengthV) * mv.value.factor;
  const measured =
    area3d > 0 ? Math.sqrt((areaUv * region.resolution * region.resolution) / area3d) : 0;
  return ok({
    face: first,
    faces: group.length,
    region: region.id,
    densityU: du,
    densityV: dv,
    targetDensityU: densityU,
    targetDensityV: densityV,
    deviation: Math.max(Math.abs(du / densityU - 1), Math.abs(dv / densityV - 1)),
    projectionError: Math.abs(measured / Math.sqrt(du * dv) - 1),
    turn,
    mirrored,
  });
}

function writeTrimColorsOnStore(
  store: RustEditMeshStore,
  colors: readonly [number, number][],
): void {
  if (colors.length === 0) return;
  const existing = store.channelViews('color');
  const rgbaWrites: [number, [number, number, number, number]][] = colors.map(([h, alpha]) => {
    if (existing !== undefined && (existing.set[h] ?? 0) !== 0) {
      const base = h * existing.dim;
      return [
        h,
        [
          existing.values[base] ?? 1,
          existing.values[base + 1] ?? 1,
          existing.values[base + 2] ?? 1,
          alpha,
        ],
      ];
    }
    return [h, [1, 1, 1, alpha]];
  });
  for (const [h, rgba] of rgbaWrites) store.setCorner('color', h, rgba);
}

function emitTrimDiagnostics(
  cfg: ValidatedTrimConfig,
  faces: readonly number[],
  reports: readonly TrimInstanceReport[],
  used: ReadonlySet<string>,
  diagnostics: OpDiagnostic[],
): void {
  const { tolerance } = cfg;
  if (tolerance !== undefined) {
    const deviating = reports.filter((r) => r.deviation > tolerance);
    if (deviating.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.trim: ${deviating.length} instance(s) exceed the requested density tolerance of ${tolerance}`,
        detail: { tolerance, instances: deviating.slice(0, ISLAND_DETAIL_LIMIT) },
      });
    }
  }
  const densities = reports.flatMap((r) => [r.densityU, r.densityV]);
  diagnostics.push({
    severity: 'info',
    message: `uv.trim mapped ${reports.length} instance(s) into ${used.size} region(s) of ${cfg.head.family} on sheet ${cfg.head.sheet}`,
    detail: {
      region: cfg.head.id,
      family: cfg.head.family,
      sheet: cfg.head.sheet,
      metrics: {
        instances: reports.length,
        faces: faces.length,
        regionsUsed: used.size,
        densityMin: minOf(densities),
        densityMax: maxOf(densities),
        densityDeviation: Math.max(0, maxOf(reports.map((r) => r.deviation))),
        projectionError: Math.max(0, maxOf(reports.map((r) => r.projectionError))),
        mirrored: reports.filter((r) => r.mirrored).length,
        turned: reports.filter((r) => r.turn !== 0).length,
      },
      instances: reports.slice(0, ISLAND_DETAIL_LIMIT),
    },
  });
}

/** Handle-resident `uv.trim` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function trimUvOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: TrimUvOptions,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const valid = validateTrimOptions(options);
  if (!valid.ok) return valid;
  const cfg = valid.value;
  let groups: readonly (readonly number[])[];
  if (faces.length <= 1) {
    groups = faces.length === 0 ? [] : [[faces[0] as number]];
  } else {
    const grouped = rustMeshEdgeConnectedFaceGroups(store.rustMesh, {
      faces,
      rule: {
        kind: 'normal-angle',
        cosLimit: cos((cfg.split * Math.PI) / 180),
        respectSeam: true,
        respectSharp: true,
      },
      order: 'ascending',
    });
    if (!grouped.ok) return err(kernelErrorToModelingError(grouped.error));
    groups = grouped.value.map((g) => Array.from(g));
  }
  const v = store.views();
  const writes: [number, [number, number]][] = [];
  const colors: [number, number][] = [];
  const mirroredFaces = new Set<number>();
  const used = new Set<string>();
  const reports: TrimInstanceReport[] = [];
  for (const group of groups) {
    const mapped = mapTrimInstanceOnViews(v, group, cfg, writes, colors, mirroredFaces, used);
    if (!mapped.ok) return mapped;
    reports.push(mapped.value);
  }
  for (const [h, uv] of writes) store.setCorner(cfg.channel, h, uv);
  writeTrimColorsOnStore(store, colors);
  checkWrittenOnRustStore(store, faces, cfg.channel, 'uv.trim', diagnostics, mirroredFaces);
  emitTrimDiagnostics(cfg, faces, reports, used, diagnostics);
  return ok({ trimmed: faces.length });
}

/** Handle-resident `uv.swatch` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function swatchUvOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: SwatchUvOptions,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const checked = checkRegion(options.region);
  if (!checked.ok) return checked;
  const region = checked.value;
  const inset = region.inset;
  const channel = options.channel ?? 'uv0';
  const cell: TrimRegion = { ...region, tiling: 'none' };
  for (const f of faces) {
    const mapped = trimUvOnRustStore(
      store,
      [f],
      { region: cell, fit: { u: 'fit', v: 'fit' }, channel },
      [],
    );
    if (!mapped.ok) return mapped;
  }
  checkWrittenOnRustStore(store, faces, channel, 'uv.swatch', diagnostics);
  diagnostics.push({
    severity: 'info',
    message: `uv.swatch mapped ${faces.length} face(s) into region ${region.id} of sheet ${region.sheet}`,
    detail: { region: region.id, sheet: region.sheet, metrics: { faces: faces.length, inset } },
  });
  return ok({ swatched: faces.length });
}

export const CHANNEL_OPS = ['copy', 'swap', 'delete'] as const;
export type ChannelOp = (typeof CHANNEL_OPS)[number];

export interface ChannelOptions {
  readonly op: ChannelOp;
  /** copy: the channel read; swap: one of the two channels. */
  readonly from?: CornerChannelName;
  /** copy: the channel written; swap: the other channel; delete: the channel cleared. */
  readonly to?: CornerChannelName;
}

export interface LightmapOptions {
  /** Square lightmap size in texels. */
  readonly resolution: number;
  /** Texels between islands; default `{ mips: k }` with k the largest keeping the 128-texel mip free of bleeding. */
  readonly padding?: PackOptions['padding'];
  /** Island source (default and only value: the current uv0 islands). */
  readonly from?: 'uv0';
  /** Layout of the pack; a lightmap never stacks congruent islands. */
  readonly pack?: Pick<PackOptions, 'method' | 'rotate' | 'snap'>;
}

function protectedChannel(op: string, channel: CornerChannelName) {
  return fail(
    'model-precondition',
    `${op} leaves the protected channel ${channel} alone`,
    { code: 'channel-protected', channel },
    channel === 'domain'
      ? 'domain is an internal surface-parameter tracking channel; operate on uv0..uv7 or color'
      : 'pick another channel instead of clearing uv0',
  );
}

const known = (name: unknown): name is CornerChannelName =>
  typeof name === 'string' && name !== 'domain' && Object.hasOwn(CORNER_CHANNEL_DIMENSIONS, name);

function validateChannelOp(
  options: ChannelOptions,
  hasChannel: (name: CornerChannelName) => boolean,
): Result<void, ModelingError> {
  if (!CHANNEL_OPS.includes(options.op))
    return fail('model-invalid-argument', 'uv.channel op is copy, swap or delete', {
      op: options.op,
    });
  const { op, from, to } = options;
  if (from === 'domain' || to === 'domain') {
    return protectedChannel(`uv.channel ${op}`, 'domain');
  }
  const names = op === 'delete' ? [to] : [from, to];
  if (!names.every(known) || (op !== 'delete' && from === to))
    return fail(
      'model-invalid-argument',
      op === 'delete'
        ? 'uv.channel delete names the channel to clear as to'
        : `uv.channel ${op} names two different channels as from and to`,
      { op, from, to },
    );
  if (op === 'delete') {
    if (to === 'uv0') return protectedChannel('uv.channel delete', 'uv0');
    return ok(undefined);
  }
  if (
    CORNER_CHANNEL_DIMENSIONS[from as CornerChannelName] !==
    CORNER_CHANNEL_DIMENSIONS[to as CornerChannelName]
  )
    return fail('model-invalid-argument', `uv.channel ${op} joins channels of one dimension`, {
      op,
      from,
      to,
    });
  if (!hasChannel(from as CornerChannelName))
    return fail('model-precondition', `uv.channel ${op} reads a channel the mesh carries`, {
      code: 'channel-missing',
      channel: from,
    });
  return ok(undefined);
}

function readCornerValue(ch: CornerChannelView | undefined, h: number): number[] | undefined {
  if (ch === undefined || (ch.set[h] ?? 0) === 0) return undefined;
  const out: number[] = [];
  const base = h * ch.dim;
  for (let k = 0; k < ch.dim; k++) out.push(ch.values[base + k] as number);
  return out;
}

function writeCornerOrClearOnStore(
  store: RustEditMeshStore,
  name: CornerChannelName,
  h: number,
  val: readonly number[] | undefined,
): void {
  if (val === undefined) {
    const ch = store.channelViews(name);
    if (ch !== undefined) ch.set[h] = 0;
  } else {
    store.setCorner(name, h, val);
  }
}

/** Handle-resident `uv.channel` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function channelOpOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: ChannelOptions,
): Result<RoleCounts, ModelingError> {
  const valid = validateChannelOp(options, (name) => store.channelViews(name) !== undefined);
  if (!valid.ok) return valid;
  const { op, from, to } = options;
  const v = store.views();
  if (op === 'delete') {
    const channel = to as CornerChannelName;
    const ch = store.channelViews(channel);
    if (ch === undefined) return ok({ cleared: 0 });
    let cleared = 0;
    for (const f of faces) {
      for (const h of storeFaceHalves(v, f)) {
        if ((ch.set[h] ?? 0) === 1) cleared++;
        ch.set[h] = 0;
      }
    }
    if (faces.length === store.faceCount) store.deleteChannel(channel);
    return ok({ cleared });
  }
  const a = from as CornerChannelName;
  const b = to as CornerChannelName;
  const chA = store.channelViews(a);
  const chB = store.channelViews(b);
  const transfers: { h: number; x: number[] | undefined; y: number[] | undefined }[] = [];
  for (const f of faces) {
    for (const h of storeFaceHalves(v, f)) {
      transfers.push({ h, x: readCornerValue(chA, h), y: readCornerValue(chB, h) });
    }
  }
  for (const { h, x, y } of transfers) {
    writeCornerOrClearOnStore(store, b, h, x);
    if (op === 'swap') writeCornerOrClearOnStore(store, a, h, y);
  }
  return ok({ [op === 'copy' ? 'copied' : 'swapped']: transfers.length });
}

function validateLightmapOptions(options: LightmapOptions): Result<void, ModelingError> {
  const { resolution } = options;
  if (!(Number.isFinite(resolution) && resolution > 0))
    return fail('model-invalid-argument', 'uv.lightmap resolution is a positive number of texels', {
      resolution,
    });
  if (options.from !== undefined && options.from !== 'uv0')
    return fail('model-invalid-argument', 'uv.lightmap from is uv0', {
      from: options.from,
    });
  return ok(undefined);
}

function copyChannelOnStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  from: CornerChannelName,
  to: CornerChannelName,
): void {
  const v = store.views();
  const src = store.channelViews(from);
  if (src === undefined) return;
  const writes: [number, number[]][] = [];
  for (const f of faces) {
    for (const h of storeFaceHalves(v, f)) {
      const val = readCornerValue(src, h);
      if (val !== undefined) writes.push([h, val]);
    }
  }
  for (const [h, val] of writes) store.setCorner(to, h, val);
}

/** Handle-resident `uv.lightmap` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function lightmapOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: LightmapOptions,
  packRunner: (packOpts: PackOptions) => Result<RoleCounts, ModelingError>,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const valid = validateLightmapOptions(options);
  if (!valid.ok) return valid;
  const v = store.views();
  const uv0 = store.channelViews('uv0');
  const missing = faces.find((f) =>
    storeFaceHalves(v, f).some((h) => uv0 === undefined || (uv0.set[h] ?? 0) === 0),
  );
  if (missing !== undefined)
    return fail(
      'model-precondition',
      'every lightmapped face has uv0 islands',
      { code: 'no-source-uv', face: missing },
      'project or unwrap these faces into uv0 first',
    );
  copyChannelOnStore(store, faces, 'uv0', 'uv1');
  const { resolution } = options;
  const padding = options.padding ?? { mips: Math.min(10, defaultProtectMip(resolution)) };
  const packed = packRunner({
    resolution,
    padding,
    normalize: true,
    stack: false,
    channel: 'uv1',
    ...(options.pack?.method === undefined ? {} : { method: options.pack.method }),
    ...(options.pack?.rotate === undefined ? {} : { rotate: options.pack.rotate }),
    ...(options.pack?.snap === undefined ? {} : { snap: options.pack.snap }),
  });
  if (!packed.ok) return packed;
  diagnostics.push({
    severity: 'info',
    message: `uv.lightmap packed uv1 at ${resolution} texels`,
    detail: { resolution, padding },
  });
  return packed;
}

export const PATCH_UV_MODES = ['intrinsic', 'conformalScaled'] as const;
export type PatchUvMode = (typeof PATCH_UV_MODES)[number];

export interface FromPatchOptions {
  /** Texture set to write. Defaults to uv0. Select uv1 to keep tiling coordinates on uv0. */
  readonly channel?: UvChannel;
  /** `intrinsic` writes normalized patch coordinates. `conformalScaled` uses metres and a shared period. */
  readonly mode: PatchUvMode;
  /** Material cell `[i, j]` added to the texture coordinates (the P2-S1 zone rule), integers within +-1024, default `[0, 0]`. */
  readonly zone?: readonly [number, number];
  /** conformalScaled: metres per cell. Default: the largest patch extent, so no group leaves its cell. */
  readonly period?: number;
}

interface Group {
  readonly faces: readonly number[];
  area: number;
  lu: number;
  lv: number;
  min: [number, number];
  max: [number, number];
}

const DEGENERATE = 1e-12;
/** float32 keeps 14 bits of the local fraction at this cell index; beyond it uv0 loses its texel position. */
const MAX_CELL = 1024;

function validateFromPatchOptions(
  options: FromPatchOptions,
): Result<{ readonly zone: readonly [number, number] }, ModelingError> {
  if (options.channel !== undefined && options.channel !== 'uv0' && options.channel !== 'uv1')
    return __uv_patch_fail('uv.fromPatch writes uv0 or uv1', {
      code: 'channel',
      channel: options.channel,
    });
  if (!PATCH_UV_MODES.includes(options.mode))
    return __uv_patch_fail('uv.fromPatch mode is intrinsic or conformalScaled', {
      code: 'mode',
      mode: options.mode,
    });
  const zone = options.zone ?? [0, 0];
  if (
    !Number.isInteger(zone[0]) ||
    !Number.isInteger(zone[1]) ||
    Math.abs(zone[0]) > MAX_CELL ||
    Math.abs(zone[1]) > MAX_CELL
  )
    return __uv_patch_fail(`uv.fromPatch zone is an integer cell within +-${MAX_CELL}`, {
      code: 'zone',
      zone,
    });
  if (options.period !== undefined && !(Number.isFinite(options.period) && options.period > 0))
    return __uv_patch_fail('uv.fromPatch period is a positive number of meters', {
      code: 'period',
      period: options.period,
    });
  if (options.period !== undefined && options.mode === 'intrinsic')
    return __uv_patch_fail('uv.fromPatch period applies to conformalScaled only', {
      code: 'period',
      mode: options.mode,
    });
  return ok({ zone });
}

/** Area-weighted squared isoparm lengths of one face from its triangle fan: [area, |dP/ds|^2, |dP/dt|^2]. */
function faceMetricOnViews(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  f: number,
): readonly [number, number, number] {
  const halves = storeFaceHalves(v, f);
  const p = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  const dim = ch.dim;
  const uOff = dim === 3 ? 1 : 0;
  let area = 0;
  let su = 0;
  let sv = 0;
  const h0 = halves[0] as number;
  const s0 = ch.values[h0 * dim + uOff] as number;
  const t0 = ch.values[h0 * dim + uOff + 1] as number;
  for (let k = 1; k + 1 < halves.length; k++) {
    const e1 = sub(p[k] as Tuple3, p[0] as Tuple3);
    const e2 = sub(p[k + 1] as Tuple3, p[0] as Tuple3);
    const a = length(cross(e1, e2)) / 2;
    const hk = halves[k] as number;
    const hk1 = halves[k + 1] as number;
    const ds1 = (ch.values[hk * dim + uOff] as number) - s0;
    const dt1 = (ch.values[hk * dim + uOff + 1] as number) - t0;
    const ds2 = (ch.values[hk1 * dim + uOff] as number) - s0;
    const dt2 = (ch.values[hk1 * dim + uOff + 1] as number) - t0;
    const det = ds1 * dt2 - dt1 * ds2;
    if (Math.abs(det) < DEGENERATE || a === 0) continue;
    const ps: Tuple3 = [
      (e1[0] * dt2 - e2[0] * dt1) / det,
      (e1[1] * dt2 - e2[1] * dt1) / det,
      (e1[2] * dt2 - e2[2] * dt1) / det,
    ];
    const pt: Tuple3 = [
      (e2[0] * ds1 - e1[0] * ds2) / det,
      (e2[1] * ds1 - e1[1] * ds2) / det,
      (e2[2] * ds1 - e1[2] * ds2) / det,
    ];
    area += a;
    su += a * (ps[0] * ps[0] + ps[1] * ps[1] + ps[2] * ps[2]);
    sv += a * (pt[0] * pt[0] + pt[1] * pt[1] + pt[2] * pt[2]);
  }
  return [area, su, sv];
}

function measureOnViews(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  faces: readonly number[],
): Group {
  const g: Group = {
    faces,
    area: 0,
    lu: 0,
    lv: 0,
    min: [Infinity, Infinity],
    max: [-Infinity, -Infinity],
  };
  let su = 0;
  let sv = 0;
  const dim = ch.dim;
  const uOff = dim === 3 ? 1 : 0;
  for (const f of faces) {
    const [a, u, vl] = faceMetricOnViews(v, ch, f);
    g.area += a;
    su += u;
    sv += vl;
    for (const h of storeFaceHalves(v, f)) {
      const s = ch.values[h * dim + uOff] as number;
      const t = ch.values[h * dim + uOff + 1] as number;
      g.min = [Math.min(g.min[0], s), Math.min(g.min[1], t)];
      g.max = [Math.max(g.max[0], s), Math.max(g.max[1], t)];
    }
  }
  if (g.area > 0) {
    g.lu = Math.sqrt(su / g.area);
    g.lv = Math.sqrt(sv / g.area);
  }
  return g;
}

function uvAreaOnViews(
  v: EditMeshSoaViews,
  uv0: CornerChannelView,
  faces: readonly number[],
): number {
  let area = 0;
  const dim = uv0.dim;
  for (const f of faces) {
    const halves = storeFaceHalves(v, f);
    const h0 = halves[0] as number;
    const a0 = uv0.values[h0 * dim] as number;
    const a1 = uv0.values[h0 * dim + 1] as number;
    for (let k = 1; k + 1 < halves.length; k++) {
      const hb = halves[k] as number;
      const hc = halves[k + 1] as number;
      const b0 = uv0.values[hb * dim] as number;
      const b1 = uv0.values[hb * dim + 1] as number;
      const c0 = uv0.values[hc * dim] as number;
      const c1 = uv0.values[hc * dim + 1] as number;
      area += Math.abs((b0 - a0) * (c1 - a1) - (c0 - a0) * (b1 - a1)) / 2;
    }
  }
  return area;
}

function collectPatchWrites(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  live: readonly Group[],
  mode: PatchUvMode,
  zone: readonly [number, number],
  period: number,
): Result<{ readonly h: number; readonly uv: [number, number] }[], ModelingError> {
  const writes: { h: number; uv: [number, number] }[] = [];
  const dim = ch.dim;
  const uOff = dim === 3 ? 1 : 0;
  for (const g of live) {
    for (const f of g.faces) {
      for (const h of storeFaceHalves(v, f)) {
        const s = ch.values[h * dim + uOff] as number;
        const t = ch.values[h * dim + uOff + 1] as number;
        const u = mode === 'intrinsic' ? s : ((s - g.min[0]) * g.lu) / period;
        const vv = mode === 'intrinsic' ? t : ((t - g.min[1]) * g.lv) / period;
        const uv: [number, number] = [zone[0] + u, zone[1] + vv];
        if (!Number.isFinite(Math.fround(uv[0])) || !Number.isFinite(Math.fround(uv[1]))) {
          return __uv_patch_fail(
            'uv.fromPatch would write a non-finite uv0 (period too small for the domain)',
            {
              code: 'overflow',
              period,
            },
          );
        }
        writes.push({ h, uv });
      }
    }
  }
  return ok(writes);
}

function finishFromPatchDiagnostics(
  v: EditMeshSoaViews,
  output: CornerChannelView | undefined,
  channel: UvChannel,
  live: readonly Group[],
  skipped: number,
  mode: PatchUvMode,
  period: number,
  diagnostics: OpDiagnostic[],
): RoleCounts {
  const density =
    output === undefined
      ? []
      : live.map((g) => Math.sqrt(uvAreaOnViews(v, output, g.faces) / g.area));
  const spread = density.length === 0 ? 1 : maxOf(density) / minOf(density);
  const patched = live.reduce((n, g) => n + g.faces.length, 0);
  if (skipped > 0)
    diagnostics.push({
      severity: 'warn',
      message: `uv.fromPatch: ${skipped} patch group(s) have a degenerate domain and keep their ${channel}`,
      detail: { code: 'degenerate-domain', skipped },
    });
  diagnostics.push({
    severity: 'info',
    message: `uv.fromPatch (${mode}) wrote ${channel} of ${live.length} patch group(s), density spread ${spread.toFixed(3)}`,
    detail: {
      mode,
      channel,
      groups: live.length,
      faces: patched,
      skipped,
      period,
      densitySpread: spread,
    },
  });
  return { patched };
}

function sameDomainCorner(ch: CornerChannelView, ha: number, hb: number): boolean {
  if ((ch.set[ha] ?? 0) === 0 || (ch.set[hb] ?? 0) === 0) return false;
  const dim = ch.dim;
  for (let k = 0; k < dim; k++) {
    if (Math.abs((ch.values[ha * dim + k] ?? 0) - (ch.values[hb * dim + k] ?? 0)) > 1e-6) {
      return false;
    }
  }
  return true;
}

function buildConnectedDomainGroups(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  faces: readonly number[],
): number[][] {
  const faceSet = new Set(faces);
  const visited = new Set<number>();
  const faceGroups: number[][] = [];
  for (const seed of faces) {
    if (visited.has(seed)) continue;
    visited.add(seed);
    const comp: number[] = [seed];
    for (let q = 0; q < comp.length; q++) {
      const f = comp[q] as number;
      for (const h of storeFaceHalves(v, f)) {
        const t = h ^ 1;
        const other = v.hFace[t] ?? NONE;
        if (other === NONE || visited.has(other) || !faceSet.has(other)) continue;
        const nh = v.hNext[h] ?? NONE;
        const nt = v.hNext[t] ?? NONE;
        if (
          nh !== NONE &&
          nt !== NONE &&
          sameDomainCorner(ch, h, nt) &&
          sameDomainCorner(ch, nh, t)
        ) {
          visited.add(other);
          comp.push(other);
        }
      }
    }
    faceGroups.push(comp);
  }
  return faceGroups;
}

function groupExtent(g: Group): number {
  return Math.max((g.max[0] - g.min[0]) * g.lu, (g.max[1] - g.min[1]) * g.lv);
}

/** Handle-resident `uv.fromPatch` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function uvFromPatchOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: FromPatchOptions,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const channel = 'domain';
  const validated = validateFromPatchOptions(options);
  if (!validated.ok) return validated;
  if (faces.length === 0) return ok({ patched: 0 });
  const v = store.views();
  const ch = store.channelViews(channel);
  const missing =
    ch === undefined
      ? [...faces]
      : faces.filter((f) => storeFaceHalves(v, f).some((h) => (ch.set[h] ?? 0) === 0));
  if (ch === undefined || missing.length > 0)
    return failedPrecondition(
      `uv.fromPatch needs the patch domain in ${channel} (m.surface writes it)`,
      {
        code: 'no-patch-domain',
        carrier: channel,
        faces: missing.slice(0, 32),
      },
    );
  const faceGroups = buildConnectedDomainGroups(v, ch, faces);
  const groups = faceGroups.map((list) => measureOnViews(v, ch, list));
  const live = groups.filter((g) => g.lu > 0 && g.lv > 0);
  const skipped = groups.length - live.length;
  const period =
    options.mode === 'intrinsic'
      ? 1
      : (options.period ?? (live.length === 0 ? 1 : maxOf(live.map(groupExtent))));
  const writes = collectPatchWrites(v, ch, live, options.mode, validated.value.zone, period);
  if (!writes.ok) return writes;
  const target = options.channel ?? 'uv0';
  for (const { h, uv } of writes.value) store.setCorner(target, h, uv);
  return ok(
    finishFromPatchDiagnostics(
      store.views(),
      store.channelViews(target),
      target,
      live,
      skipped,
      options.mode,
      period,
      diagnostics,
    ),
  );
}

/** Largest side of a diagnostic texture; keeps a request inside memory a session can hold. */
const MAX_SIZE = 8192;
const DEFAULT_SIZE = 1024;
const DEFAULT_CELLS = 32;
/** Stretch that takes the top color unless `limit` says otherwise. */
const DEFAULT_LIMIT = 2;

export interface UvCheckerOptions {
  /** Texture side in texels (default 1024). */
  readonly size?: number;
  /** Squares per side (default 32). */
  readonly cells?: number;
}

export interface UvHeatmapOptions {
  /**
   * `'density'`: texel density against the channel's mean, diverging (blue under-sampled, white average,
   * red over-sampled); `'stretch'`: island-normalized L-infinity stretch, sequential green (1) to red
   * (`limit`) with magenta for a flipped or collapsed face.
   */
  readonly metric: 'density' | 'stretch';
  /** Texture side in texels (default 1024). */
  readonly size?: number;
  /** Stretch mapped to the top color (default 2); `'stretch'` only. */
  readonly limit?: number;
  readonly channel?: CornerChannelName;
}

export function texture(size: number, data: Uint8Array): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    // Generated mips streak along triangle edges; a diagnostic texture is read at one level.
    mips: { kind: 'none' },
    data,
  };
}

export function checkSize(size: number): ModelingError | undefined {
  if (!Number.isInteger(size) || size < 1 || size > MAX_SIZE) {
    return modelingError('model-invalid-argument', `size is an integer in [1, ${MAX_SIZE}]`, {
      size,
    });
  }
  return undefined;
}

/**
 * UV test texture: `cells` x `cells` checker squares whose light squares are tinted by position (red
 * grows with u, green with v), so mirroring, rotation and stretching are visible. Row 0 is v = 0.
 * Deterministic: the same options give the same bytes.
 */
export function uvCheckerTexture(
  options: UvCheckerOptions = {},
): Result<TextureAsset, ModelingError> {
  const size = options.size ?? DEFAULT_SIZE;
  const cells = options.cells ?? Math.min(DEFAULT_CELLS, size);
  const bad = checkSize(size);
  if (bad !== undefined) return err(bad);
  if (!Number.isInteger(cells) || cells < 1 || cells > size) {
    return invalidArgument('cells is an integer in [1, size]', {
      cells,
      size,
    });
  }
  const res = rustUvCheckerRgba8(size, cells);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  return ok(texture(size, res.value));
}

/**
 * Density or stretch heat map of a UV channel, read from `measureUv` (no second metric pass). Every
 * face triangle is rasterized in UV space (u right, v down the rows, texel centers inside the triangle)
 * with its face value; the layer is then grown by one texel so thin islands and seams stay visible.
 * Texels outside every island are transparent. Overlapping triangles keep the highest face id.
 * Deterministic: integer scan conversion, no transcendental functions, fixed ramps.
 */
export function uvHeatmapTexture(
  mesh: EditMesh,
  options: UvHeatmapOptions,
): Result<TextureAsset, ModelingError> {
  const size = options.size ?? DEFAULT_SIZE;
  const channel = options.channel ?? 'uv0';
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (options.metric !== 'density' && options.metric !== 'stretch') {
    return invalidArgument("metric is 'density' or 'stretch'", {
      metric: options.metric,
    });
  }
  const bad = checkSize(size);
  if (bad !== undefined) return err(bad);
  if (!Number.isFinite(limit) || limit <= 1) {
    return invalidArgument('limit is a finite number above 1', { limit });
  }
  const measured = measureUv(mesh, channel);
  if (!measured.ok) return measured;
  const grown = faceOwners(mesh, channel, size);
  if (!grown.ok) return grown;
  const metrics =
    options.metric === 'density' ? measured.value.faceDensity : measured.value.faceStretch;
  const res = rustUvHeatmapRgba8(size, grown.value, Float64Array.from(metrics), {
    metric: options.metric,
    limit,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  return ok(texture(size, res.value));
}

/**
 * The face owning each texel of a `size` x `size` UV raster (u right, v down the rows, texel centers
 * inside the triangle), -1 outside every island; the layer is grown by one texel so thin islands and
 * seams stay visible. Overlapping triangles keep the highest face id.
 */
export function faceOwners(
  mesh: EditMesh,
  channel: CornerChannelName,
  size: number,
): Result<Int32Array, ModelingError> {
  for (const f of mesh.faces()) {
    if (mesh.faceHalves(f).some((h) => mesh.corner(channel, h) === undefined)) {
      return failedPrecondition(
        `face ${f} has no ${channel}; unwrap or project it first`,
        { code: 'no-uv', face: f, channel },
        'unwrap (m.uv.unwrap) or project (m.uv.project) the faces first',
      );
    }
  }
  const uvCoords: number[] = [];
  const faceIds: number[] = [];
  for (const f of mesh.faces()) {
    const halves = mesh.faceHalves(f);
    const indices = localFaceTriangles(mesh, halves, 'half-edge');
    if (indices === undefined) continue;
    const uv = halves.map((h) => mesh.corner(channel, h) as Float32Array);
    if (uv.some((c) => !Number.isFinite(c[0]) || !Number.isFinite(c[1]))) {
      return degenerateGeometry(
        `face ${f} has a non-finite ${channel} corner; unwrap or project it again`,
        { face: f, channel },
      );
    }
    for (let i = 0; i < indices.length; i += 3) {
      const a = uv[indices[i] as number] as Float32Array;
      const b = uv[indices[i + 1] as number] as Float32Array;
      const c = uv[indices[i + 2] as number] as Float32Array;
      uvCoords.push(
        a[0] as number,
        a[1] as number,
        b[0] as number,
        b[1] as number,
        c[0] as number,
        c[1] as number,
      );
      faceIds.push(f);
    }
  }
  const res = rustUvFaceOwners(size, new Float32Array(uvCoords), new Int32Array(faceIds));
  if (!res.ok) {
    if (res.error.code === 'kernel-degenerate') {
      return degenerateGeometry(
        `no texel is covered: every ${channel} triangle lies outside [0, 1] or has no area`,
        { channel, size },
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  return ok(res.value);
}
