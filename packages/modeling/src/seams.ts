import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustUvPlanParams,
  type RustUvPlanRespectSharp,
  type RustUvPlanResult,
  rustUvPlanMesh,
} from '@forgeax/modeling-kernel';
import { DEFAULT_WORK_BUDGET } from './compute/job';
import { invalidArgument, type ModelingError } from './errors';
import { isRespectSharp, type NormalMode } from './finish';
import { length, sub } from './geom';
import { EDGE_SEAM, type EditMesh, FACE_MIRRORED, NONE } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import {
  liveFaceIds,
  mapRustFullOpError,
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
export type SeamSourceKind = (typeof SEAM_SOURCES)[number];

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

function resolveEdgeConstraintOnMesh(
  mesh: EditMesh,
  name: string,
  selector: EdgeSelector | undefined,
): Result<number[], ModelingError> {
  if (selector === undefined) return ok([]);
  if (selector.domain !== 'edge') {
    return invalidArgument(`${name} is an edge selector`, { [name]: selector.description });
  }
  return selector.resolve(mesh);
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
  if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
  if (!raw.value.ok) return err(mapRustFullOpError(raw.value.error, budget));
  const res = raw.value.value;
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

function buildEdgeToRustMap(mesh: EditMesh): Map<number, number> {
  const map = new Map<number, number>();
  let destEdge = 0;
  for (const e of mesh.edges()) {
    const a = mesh.hVert[e * 2] as number;
    const b = mesh.hVert[e * 2 + 1] as number;
    if (a === NONE || b === NONE || a === b) continue;
    map.set(e, destEdge++);
  }
  return map;
}

function copyPlanResultToMesh(
  store: RustEditMeshStore,
  mesh: EditMesh,
  faceMap: readonly number[],
  edgeMap: ReadonlyMap<number, number>,
): void {
  const views = store.views();
  for (const [srcEdge, rustEdge] of edgeMap) {
    const isSeam = ((views.eFlags[rustEdge] ?? 0) & EDGE_SEAM) !== 0;
    const cur = mesh.eFlags[srcEdge] as number;
    mesh.eFlags[srcEdge] = isSeam ? cur | EDGE_SEAM : cur & ~EDGE_SEAM;
  }
  const uv0 = store.channelViews('uv0');
  if (uv0 === undefined) return;
  for (const f of mesh.faces()) {
    const rf = faceMap[f];
    if (rf === undefined) continue;
    const dstHalves = mesh.faceHalves(f);
    const srcHalves = storeFaceHalves(views, rf);
    const count = Math.min(dstHalves.length, srcHalves.length);
    for (let i = 0; i < count; i++) {
      const sh = srcHalves[i] as number;
      if ((uv0.set[sh] ?? 0) !== 0) {
        mesh.setCorner('uv0', dstHalves[i] as number, [
          uv0.values[sh * 2] as number,
          uv0.values[sh * 2 + 1] as number,
        ]);
      }
    }
  }
}

/**
 * Seam planner. Seams come from the surface's semantics first (marked seams, material and tag
 * borders, edges sharper than `hardAngle`), then from measurement: every island is unwrapped
 * and each one whose stretch exceeds `maxStretch` (or that flips, collapses or overlaps itself) is cut open
 * along a geodesic cone cut or a tree-cotree cut graph, and only the changed islands are
 * unwrapped again. The measurement loop is a safety net; the semantic seams do the work.
 * Seams are written as `markSeam` intent; the island layouts are left unpacked.
 */
export function planSeams(
  mesh: EditMesh,
  faces: readonly number[],
  options: PlanSeamsOptions,
  context: UvContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const force = resolveEdgeConstraintOnMesh(mesh, 'force', options.force);
  if (!force.ok) return force;
  const forbid = resolveEdgeConstraintOnMesh(mesh, 'forbid', options.forbid);
  if (!forbid.ok) return forbid;
  const avoid = resolveEdgeConstraintOnMesh(mesh, 'avoid', options.avoid);
  if (!avoid.ok) return avoid;
  const faceMap: number[] = [];
  const synced = syncTsToRust(mesh, { domain: 'face', ids: faceMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const edgeMap = buildEdgeToRustMap(mesh);
    const mapEdges = (list: readonly number[]) =>
      list.map((e) => edgeMap.get(e)).filter((re): re is number => re !== undefined);
    const rustFaces = faces.map((f) => faceMap[f]).filter((rf): rf is number => rf !== undefined);
    const planned = executePlanOnRustStore(
      store,
      rustFaces,
      options,
      {
        force: mapEdges(force.value),
        forbid: mapEdges(forbid.value),
        avoid: mapEdges(avoid.value),
      },
      context,
      diagnostics,
    );
    if (!planned.ok) return planned;
    copyPlanResultToMesh(store, mesh, faceMap, edgeMap);
    return planned;
  } finally {
    store.dispose();
  }
}
