import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustUvPlanParams,
  type RustUvPlanRespectSharp,
  type RustUvPlanResult,
  rustUvPlanMesh,
} from '@forgeax/modeling-kernel/poly';
import { DEFAULT_WORK_BUDGET } from './compute/job';
import { invalidArgument, ModelingError } from './errors';
import { isRespectSharp, type NormalMode } from './finish';
import { length, sub } from './geom';
import { FACE_MIRRORED } from './mesh';
import type { RustEditMeshStore } from './mesh-store-rust';
import {
  liveFaceIds,
  readRustJob,
  resolveStoreSelector,
  storeFaceHalves,
  storePosition,
} from './model-rust-jobs';
import type { OpDiagnostic, RoleCounts } from './ops';
import type { EdgeSelector } from './selectors';
import type { UvContext } from './uv';

export interface PlanSeamsOptions {
  /** Edges whose dihedral angle exceeds this many degrees are seams (default 75). */
  readonly hardAngle?: number;
  /** A face group (across soft edges) of at most this many faces gives up its angle-only seams toward a larger neighbor group (default 8; 0 keeps every hard edge). */
  readonly smallGroup?: number;
  /** Largest per-island L-infinity stretch the planner accepts before it cuts the island open (default 1.6). */
  readonly maxStretch?: number;
  /** Unwrap, measure and cut rounds before the planner gives up on the remaining islands (default 30). */
  readonly maxRounds?: number;
  /** Cone or tree-cotree cuts tried on an island before it is bisected (default 2). */
  readonly slitRounds?: number;
  /** Edges between two materials are seams (default true). */
  readonly materialBorders?: boolean;
  /** Edges between faces with different tag sets are seams (default true). */
  readonly tagBorders?: boolean;
  /**
   * Hard edges are seams too, so normal hardening and UV charts agree: `true` takes edges flagged
   * sharp, a `NormalMode` the edges its shading hardens (`edgeKinds` hard, e.g. autoSmooth
   * dihedrals) (default false). The thin-island merge never removes these seams: a hard edge with
   * continuous UVs cannot carry a baked normal map.
   */
  readonly respectSharp?: boolean | NormalMode;
  /** `'slim'`: SLIM-refine every unwrapped island (see `UnwrapOptions.refine`). */
  readonly refine?: 'slim';
  /**
   * Islands narrower than this many model units (mean width 2 * area / perimeter) or smaller than its
   * square in area are merged into the neighbor they share the longest border with, when the merged
   * island still unwraps within `maxStretch` without flips or overlap; a merged island with holes gets
   * one cut graph. Tag, material and angle seams give way; seams marked before the call and
   * `respectSharp` hard edges never do
   * (default 1.5 % of the bounding-box diagonal; 0 keeps every semantic island).
   */
  readonly minWidth?: number;
  /** `true`: only seams marked before the call define islands; angle, material and tag borders are ignored and measured cuts remain the safety net (default false). */
  readonly manual?: boolean;
  /** `true`: thin or small islands may also give up seams marked before the call (default false); the merge keeps its stretch and overlap bounds. */
  readonly mergeMarked?: boolean;
  /** Edges that become seams before planning, like seams marked by a patch network (source `patch`). */
  readonly force?: EdgeSelector;
  /** Edges the planner never cuts: no semantic, measured or arm cut uses them. A forbidden edge that is also forced or already marked is an error. */
  readonly forbid?: EdgeSelector;
  /** Edges cuts prefer to avoid: cone, tree-cotree and path cuts pay `avoidCost` times their length there. */
  readonly avoid?: EdgeSelector;
  /** Cost factor of an `avoid` edge (default 8). */
  readonly avoidCost?: number;
  /** Islands smaller than this area (model units squared) merge like thin ones (default `minWidth` squared). */
  readonly minArea?: number;
  /** Largest geodesic across an island (model units): longer islands are bisected and a merge never builds one (default unbounded). */
  readonly maxLength?: number;
  /**
   * `'mirrored'`: faces flagged `FACE_MIRRORED` that reflect an unflagged face across a coordinate
   * plane (the copies `mirror` makes, paired by position) are not planned; the original half is
   * planned alone and its seams are copied to the copies, with the mirror-plane edges as seams. The
   * copies take their partner's corners (moved aside), so `uv.pack({ stack: 'mirrored' })` can give
   * both halves one set of texels. A flagged face with no partner is planned like any other and
   * reported; `force`, `forbid` and `avoid` name edges of the original half (default `'unique'`).
   */
  readonly mirror?: 'unique' | 'mirrored';
}

/** Where a seam came from, strongest first: between equally long borders a merge gives up the last one first. */
export const SEAM_SOURCES = ['part', 'patch', 'feature', 'curvature'] as const;

const MIN_WIDTH_FRACTION = 0.015;
const AVOID_COST = 8;

interface ValidatedPlanOptions {
  readonly mirror: 'unique' | 'mirrored';
  readonly hardAngle: number;
  readonly smallGroup: number;
  readonly maxStretch: number;
  readonly maxRounds: number;
  readonly slitRounds: number;
  readonly minWidthDisplay: number;
  readonly maxLength: number;
  readonly avoidCost: number;
  readonly respectSharp: RustUvPlanRespectSharp | undefined;
}

interface ResolvedEdgeConstraints {
  readonly force: readonly number[];
  readonly forbid: readonly number[];
  readonly avoid: readonly number[];
}

function storeFacesDiagonal(
  store: RustEditMeshStore,
  faces: readonly number[],
  excludeMirrored: boolean,
): number {
  const v = store.views();
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const f of faces) {
    if (excludeMirrored && ((v.fFlags[f] ?? 0) & FACE_MIRRORED) !== 0) continue;
    for (const h of storeFaceHalves(v, f)) {
      const p = storePosition(v, v.hVert[h] ?? 0);
      any = true;
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a] as number, p[a] as number);
        hi[a] = Math.max(hi[a] as number, p[a] as number);
      }
    }
  }
  return any ? length(sub(hi, lo)) : 0;
}

function toRustRespectSharp(
  value: boolean | NormalMode | undefined,
): RustUvPlanRespectSharp | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  if (value.mode === 'autoSmooth') return { mode: 'autoSmooth', angle: value.angle };
  return { mode: value.mode };
}

function validatePlanOptions(
  options: PlanSeamsOptions,
  diagonal: number,
): Result<ValidatedPlanOptions, ModelingError> {
  const mirror = options.mirror ?? 'unique';
  if (mirror !== 'unique' && mirror !== 'mirrored') {
    return invalidArgument("mirror is 'unique' or 'mirrored'", { mirror: options.mirror });
  }
  if (options.respectSharp !== undefined && !isRespectSharp(options.respectSharp)) {
    return invalidArgument('respectSharp is a boolean or a NormalMode', {
      respectSharp: options.respectSharp,
    });
  }
  if (options.refine !== undefined && options.refine !== 'slim') {
    return invalidArgument("refine is 'slim' when given", { refine: options.refine });
  }
  const hardAngle = options.hardAngle ?? 75;
  const smallGroup = options.smallGroup ?? 8;
  const maxStretch = options.maxStretch ?? 1.6;
  const maxRounds = options.maxRounds ?? 30;
  const slitRounds = options.slitRounds ?? 2;
  const minWidthDisplay = options.minWidth ?? MIN_WIDTH_FRACTION * diagonal;
  const minArea = options.minArea ?? minWidthDisplay * minWidthDisplay;
  const maxLength = options.maxLength ?? Number.POSITIVE_INFINITY;
  const avoidCost = options.avoidCost ?? AVOID_COST;
  for (const [name, value, min] of [
    ['hardAngle', hardAngle, 0],
    ['smallGroup', smallGroup, 0],
    ['maxStretch', maxStretch, 1],
    ['maxRounds', maxRounds, 0],
    ['slitRounds', slitRounds, 0],
    ['minWidth', minWidthDisplay, 0],
    ['minArea', minArea, 0],
    ['avoidCost', avoidCost, 1],
  ] as const) {
    if (!Number.isFinite(value) || value < min) {
      return invalidArgument(`${name} is a finite number of at least ${min}`, { [name]: value });
    }
  }
  if (!(maxLength > 0)) {
    return invalidArgument('maxLength is a positive number', { maxLength });
  }
  return ok({
    mirror,
    hardAngle,
    smallGroup,
    maxStretch,
    maxRounds,
    slitRounds,
    minWidthDisplay,
    maxLength,
    avoidCost,
    respectSharp: toRustRespectSharp(options.respectSharp),
  });
}

function resolveEdgeConstraintOnStore(
  store: RustEditMeshStore,
  name: string,
  selector: EdgeSelector | undefined,
): Result<number[], ModelingError> {
  if (selector === undefined) return ok([]);
  if (selector.domain !== 'edge') {
    return invalidArgument(`${name} is an edge selector`, { [name]: selector.description });
  }
  return resolveStoreSelector(store, selector);
}

function emitPlanDiagnostics(
  res: RustUvPlanResult,
  validated: ValidatedPlanOptions,
  diagnostics: OpDiagnostic[],
): void {
  if (res.unresolved > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.plan: ${res.unresolved} island(s) still exceed maxStretch ${validated.maxStretch} or maxLength${res.stuck ? ' and no cut applies to them' : ` after ${validated.maxRounds} round(s)`}; raise maxStretch, maxLength or maxRounds, or mark seams that cut them`,
      detail: {
        unresolved: res.unresolved,
        stuck: res.stuck,
        maxRounds: validated.maxRounds,
      },
    });
  }
  diagnostics.push({
    severity: 'info',
    message: `uv.plan: ${res.semantic} semantic seam(s), ${res.merged} merge(s) of thin or small islands, ${res.pruned} thin arm(s) detached and ${res.cuts} stretch cut(s) made ${res.islands} island(s), worst stretch ${res.stretchLinf.toPrecision(3)}${res.thin > 0 ? `, ${res.thin} island(s) still thinner than minWidth ${validated.minWidthDisplay.toPrecision(3)}` : ''}`,
    detail: {
      semantic: res.semantic,
      merged: res.merged,
      pruned: res.pruned,
      cuts: res.cuts,
      islands: res.islands,
      unresolved: res.unresolved,
      stretchLinf: res.stretchLinf,
      thin: res.thin,
      sources: res.sources,
    },
  });
  if (res.mirror !== undefined) {
    diagnostics.push({
      severity: 'info',
      message: `uv.plan mirror: ${res.mirror.pairs} copy face(s) follow their partner's seams and ${res.mirror.unpaired.length} flagged face(s) have no partner`,
      detail: {
        pairs: res.mirror.pairs,
        unpaired: res.mirror.unpaired.length,
        asymmetric: res.mirror.asymmetric.length,
      },
    });
    if (res.mirror.unpaired.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.plan mirror: ${res.mirror.unpaired.length} mirrored face(s) reflect no unmirrored face (moved or edited after mirroring) and are planned on their own`,
        detail: { faces: res.mirror.unpaired.slice(0, 32) },
      });
    }
  }
}

function executePlanOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
  options: PlanSeamsOptions,
  edges: ResolvedEdgeConstraints,
  context: UvContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const targetFaces = faces ?? liveFaceIds(store);
  const diagonal = storeFacesDiagonal(store, targetFaces, options.mirror === 'mirrored');
  const validated = validatePlanOptions(options, diagonal);
  if (!validated.ok) return validated;
  const v = validated.value;
  const budget = context.budget ?? DEFAULT_WORK_BUDGET;
  const params: RustUvPlanParams = {
    ...(faces === undefined ? {} : { faces }),
    mirror: v.mirror,
    hardAngle: v.hardAngle,
    smallGroup: v.smallGroup,
    maxStretch: v.maxStretch,
    maxRounds: v.maxRounds,
    slitRounds: v.slitRounds,
    materialBorders: options.materialBorders ?? true,
    tagBorders: options.tagBorders ?? true,
    ...(v.respectSharp === undefined ? {} : { respectSharp: v.respectSharp }),
    ...(options.refine === undefined ? {} : { refine: options.refine }),
    ...(options.minWidth === undefined ? {} : { minWidth: options.minWidth }),
    ...(options.minArea === undefined ? {} : { minArea: options.minArea }),
    ...(options.maxLength === undefined ? {} : { maxLength: options.maxLength }),
    manual: options.manual === true,
    mergeMarked: options.mergeMarked === true,
    ...(edges.force.length === 0 ? {} : { force: edges.force }),
    ...(edges.forbid.length === 0 ? {} : { forbid: edges.forbid }),
    ...(edges.avoid.length === 0 ? {} : { avoid: edges.avoid }),
    avoidCost: v.avoidCost,
    tolerance: context.tolerance,
    budget,
  };
  const raw = rustUvPlanMesh(store.rustMesh, params);
  const res = readRustJob(raw, budget);
  if (res instanceof ModelingError) return err(res);
  emitPlanDiagnostics(res, v, diagnostics);
  return ok({ planned: res.planned, seams: res.seams });
}

/** Handle-resident `uv.plan` seam planner directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function planSeamsOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
  options: PlanSeamsOptions,
  context: UvContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const force = resolveEdgeConstraintOnStore(store, 'force', options.force);
  if (!force.ok) return force;
  const forbid = resolveEdgeConstraintOnStore(store, 'forbid', options.forbid);
  if (!forbid.ok) return forbid;
  const avoid = resolveEdgeConstraintOnStore(store, 'avoid', options.avoid);
  if (!avoid.ok) return avoid;
  return executePlanOnRustStore(
    store,
    faces,
    options,
    { force: force.value, forbid: forbid.value, avoid: avoid.value },
    context,
    diagnostics,
  );
}
