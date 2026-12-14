import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustAnalysisErrorPayload,
  type RustCoverageReferenceOptions,
  type RustEditMesh,
  type RustWatertightOptions,
  rustMeshWatertight,
} from '@forgeax/modeling-kernel/poly';
import { type BakeValidateOptions, checkBake } from './bake-checks';
import type { ResolvedDrawing } from './drawing';
import { checkDrawings, type DrawingCheckOptions } from './drawing-check';
import { checkEdgeFlow, type EdgeFlowOptions } from './edge-flow';
import {
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { checkSnapshotOperand } from './fxem';
import { facesVolume, type Tuple3 } from './geom';
import type { DesignedContact } from './interference';
import {
  checkLayout,
  type LayoutCheckOptions,
  type LayoutFit,
  type ResolvedLayout,
} from './layout';
import { type EditMesh, NONE } from './mesh';
import type { MeshQualityLimits } from './mesh-quality';
import {
  createEditMeshStore,
  kernelErrorToModelingError,
  type RustEditMeshStore,
  resolveAuthorSelector,
  syncTsToRust,
} from './mesh-store-rust';
import type { Model } from './model';
import { type JournalEntry, qualityPoint } from './model-helpers';
import { canValidateCoreOptionsInRust, rustStoreValidateCore } from './model-rust-queries';
import type { NurbsSurface } from './nurbs';
import { type Coverage, coverageOf, type Issue, type UncheckedReason } from './report';
import type { EdgeSelector } from './selectors';
import { type DtsRow, measureShutLines, type ShutLineOptions, shutLineChecks } from './shut-lines';
import {
  checkSurfaceQuality,
  type FeatureLine,
  type NamedSurface,
  type SurfaceQualityOptions,
} from './surface-analysis';
import {
  checkSurface,
  type SurfaceContract,
  VALIDATION_CODES,
  type ValidationCode,
} from './surface-contract';

/**
 * What declares an open boundary: a trim or opening loop, a DTS shut line (gap row) or
 * clearance row between two parts, or the `open` selector. A shell rim or flange is designed
 * only through its source.
 */
export type DesignedBoundary = 'trim' | 'shut-line' | 'clearance' | 'open';

/**
 * `free`: edges with one face (naked edges). `rim`: a shelled panel's outer edges, where its
 * skin meets its own shell wall (`inner`, `rim`, `flange`; the edge `measureShutLines` measures):
 * a crack between shelled panels leaves two facing walls and no free edge.
 */
export type ChainKind = 'free' | 'rim';

export interface WatertightOptions {
  /** Edges open by design that no trim or shut line declares. */
  readonly open?: EdgeSelector;
  /** Gap search radius in meters (default 0.04). */
  readonly radius?: number;
  /**
   * The DTS table when `validate` gets no `shutLines` (whose table is used first): a gap row
   * designs its panels' edges within the shut-line reach of each other, a clearance row
   * (`clearance`, a designed separation such as a tyre in its arch) those within `radius`.
   */
  readonly table?: readonly DtsRow[];
  /**
   * The design surface the skin must cover: its samples farther than `tolerance` from every
   * skin face are `mesh-open` errors (`check: 'uncovered'`) outside the shut-line and trim
   * bands (`CoverageExclusion`).
   */
  readonly reference?: CoverageReference;
}

/**
 * A maximal chain of free or outer edges of one part with one classification.
 */
export interface BoundaryChain {
  readonly id: number;
  readonly kind: ChainKind;
  readonly part: string;
  readonly edges: number;
  readonly length: number;
  readonly closed: boolean;
  readonly designed?: DesignedBoundary;
  readonly gap: number | null;
  readonly partner: { readonly part: string; readonly chain: number } | null;
  /** The point halfway along the chain. */
  readonly at: Tuple3;
  readonly bounds: readonly [Tuple3, Tuple3];
}

/** Chain counts of one kind in a part. */
export interface ChainCounts {
  readonly designed: Readonly<Record<DesignedBoundary, number>>;
  readonly undesigned: number;
  readonly undesignedLength: number;
  /** Undesigned chains with a partner (seams to sew) and without (holes to fill). */
  readonly seams: number;
  readonly holes: number;
  /** Chain ids: the longest undesigned chain and the undesigned chain with the widest gap. */
  readonly longest: number | null;
  readonly widest: number | null;
}

/** Per part (a `part:` face tag, else a connected component `component:<n>`). */
export interface WatertightPart {
  readonly part: string;
  readonly free: ChainCounts;
  readonly rim: ChainCounts;
  readonly tJunctions: number;
}

/**
 * Two parts whose chains face each other (sampled partners within `radius`).
 */
export interface CrossPart {
  readonly parts: readonly [string, string];
  readonly designed?: 'shut-line' | 'clearance';
  /** Over the samples of both parts' chains whose nearest facing edge is in the other part, m. */
  readonly gap: { readonly min: number; readonly median: number; readonly max: number };
  /** Length of each part's chains facing the other, m. */
  readonly lengths: readonly [number, number];
  /** The sample with the largest gap. */
  readonly worst: Tuple3;
}

export interface WatertightReport {
  /** Search radius of the gap, m. */
  readonly radius: number;
  readonly chains: readonly BoundaryChain[];
  readonly parts: readonly WatertightPart[];
  readonly crossPart: readonly CrossPart[];
  /** With `reference`. */
  readonly coverage?: CoverageReport;
}

/** Default gap search radius, m: F1 seams reach about 30 mm. */
const RADIUS = 0.04;
const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

function domainErrorToModelingError(payload: RustAnalysisErrorPayload): ModelingError {
  const code: ModelingErrorCode = VALID_ERROR_CODES.has(payload.code)
    ? (payload.code as ModelingErrorCode)
    : 'model-internal';
  return modelingError(
    code,
    payload.expected || payload.message || 'watertightness check succeeded',
    payload.detail,
    payload.hint ?? undefined,
  );
}

/**
 * @internal Run watertightness classification and optional reference coverage directly on a
 * live `RustEditMeshStore` (zero copy for Rust-authority reference models).
 */
export function checkWatertightOnRustStore(
  store: RustEditMeshStore,
  tolerance: number,
  options: WatertightOptions,
  shutLines?: { readonly table: readonly DtsRow[]; readonly reach?: number },
  tJunctions?: readonly number[],
): Result<
  { report: WatertightReport; issues: Issue<'mesh-open' | 't-junction'>[] },
  ModelingError
> {
  const radius = options.radius ?? RADIUS;
  if (!(Number.isFinite(radius) && radius > 0)) {
    return invalidArgument('watertight.radius is a positive number of meters', {
      radius,
    });
  }
  let openEdges: number[] = [];
  if (options.open !== undefined) {
    const ids = options.open.isPureAst()
      ? store.resolveSelector(options.open)
      : resolveAuthorSelector(store, options.open);
    if (!ids.ok) return err(ids.error);
    openEdges = ids.value;
  }
  const ref =
    options.reference === undefined ? undefined : resolveWatertightReference(options.reference);
  if (ref !== undefined && !ref.ok) return err(ref.error);

  const table = shutLines?.table ?? options.table;
  const rustOptions: RustWatertightOptions = {
    tolerance,
    radius,
    ...(shutLines?.reach === undefined ? {} : { shutReach: shutLines.reach }),
    ...(table === undefined ? {} : { table }),
    ...(tJunctions === undefined ? {} : { tJunctions }),
    ...(ref === undefined ? {} : { reference: ref.value.options }),
  };

  const res = rustMeshWatertight(store.rustMesh, openEdges, rustOptions, ref?.value.surface);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));

  return ok({
    report: res.value.value.report as WatertightReport,
    issues: res.value.value.issues as Issue<'mesh-open' | 't-junction'>[],
  });
}

export interface CoverageReference {
  readonly surface: Model | Uint8Array;
  /**
   * Largest distance from a reference sample to the skin, m: the bound on the reference's
   * own deviation from the designed skin, measured for the reference at hand (no default;
   * `CoverageReport.covered` shows the margin).
   */
  readonly tolerance: number;
  /** Largest edge of the refined reference triangles, m (default 0.01). */
  readonly spacing?: number;
}

export interface CoverageReport {
  readonly tolerance: number;
  readonly spacing: number;
  readonly samples: number;
  /** Area of the reference, m^2. */
  readonly area: number;
  /** Area-weighted distance quantiles of the samples outside every exclusion band, m. */
  readonly interior: { readonly p50: number; readonly p95: number; readonly max: number };
  /**
   * Distance quantiles of the interior samples within `tolerance` (the margin to it), m, and
   * per part of their closest skin face.
   */
  readonly covered: CoveredDistances & {
    readonly parts: readonly (CoveredDistances & { readonly part: string | null })[];
  };
  /** Area of the interior samples farther than `tolerance`, m^2. */
  readonly uncovered: number;
  /**
   * Area of the samples a designed boundary excuses, per reason (and DTS row).
   */
  readonly excluded: readonly {
    readonly reason: DesignedBoundary;
    readonly row?: string;
    readonly area: number;
    readonly share: number;
  }[];
}

export interface CoveredDistances {
  readonly p95: number;
  readonly max: number;
}

/** A free or rim edge of the skin with its classification, as `checkWatertight` walks it. */
const SPACING = 0.01;
/** Over-tolerance samples this many spacings apart join one region. */

/** @internal Validate and resolve a `CoverageReference` without demoting a Rust-authority `Model`. */
export function resolveWatertightReference(reference: CoverageReference): Result<
  {
    readonly options: RustCoverageReferenceOptions;
    readonly surface: RustEditMesh | Uint8Array;
  },
  ModelingError
> {
  const tolerance = reference.tolerance;
  const spacing = reference.spacing ?? SPACING;
  for (const [name, value] of [
    ['tolerance', tolerance],
    ['spacing', spacing],
  ] as const) {
    if (!(Number.isFinite(value) && value > 0)) {
      return invalidArgument(`watertight.reference.${name} is a positive number of meters`, {
        [name]: value,
      });
    }
  }
  let surface: RustEditMesh | Uint8Array;
  if (reference.surface instanceof Uint8Array) {
    const clean = checkSnapshotOperand(reference.surface);
    if (!clean.ok) return clean;
    surface = reference.surface;
  } else {
    const live = reference.surface._liveRustMesh();
    if (live !== undefined) {
      surface = live;
    } else {
      const bytes = reference.surface.snapshot();
      const clean = checkSnapshotOperand(bytes);
      if (!clean.ok) return clean;
      surface = bytes;
    }
  }
  return ok({
    options: { tolerance, spacing },
    surface,
  });
}

export type { ValidationCode };

/** The warning families `strict: true` gates: findings about the shape of the surface, not declared intent. */
export const STRICT_QUALITY_CODES: readonly ValidationCode[] = [
  'surface-quality',
  'edge-flow',
  'patch-layout',
  'drawing',
];

/** Opt-in checks whose threshold or intent depends on the asset. */
export interface ValidateOptions {
  /**
   * Gate warnings: `true` makes a warning of `STRICT_QUALITY_CODES` fail `pass`; a code list
   * names the gated codes. Issues, severities and coverage are unchanged.
   */
  readonly strict?: boolean | readonly ValidationCode[];
  /** Report faces whose wall (distance to the next surface behind them) is thinner (meters). */
  readonly minThickness?: number;
  /**
   * Gate zero slivers: every face narrower than this (meters, height over the longest
   * edge: the faces `cleanup.slivers` removes) is one `face-degenerate` error with
   * `detail.reason: 'sliver'`, the count and the first faces. A width that is not a finite
   * length above 0 is the same error with `reason: 'invalid-width'`. `part` (a face tag, else
   * a label, as for `quality`) limits the check to that part; an unknown part is the same
   * error with `reason: 'unknown-part'`.
   */
  readonly slivers?: { readonly width: number; readonly part?: string };
  /**
   * Gate the union-then-triangulate-once rule: a surface built from several overlapping
   * bodies is one component, with its intersection curves resolved, before any triangle
   * leaves the session (`lowpoly`, `boolean`). Faces of different edge-connected components
   * that cross are one `shell-overlap` error with `detail.reason: 'crossing'` (the signature of
   * instances appended or triangulated separately: no shared edge at the join, a crack or a
   * non-manifold weld at export), the crossing count, the first face pairs with their component
   * indices, and the component list (`faces`, `closed`). `expected` is the number of components
   * the design intends (separate hoses, rams, springs and rods count); another number is a
   * `shell-overlap` warning with `detail.reason: 'component-count'`.
   */
  readonly shells?: { readonly expected?: number };
  /** The asset needs non-overlapping uv0 (lightmaps, baking): report overlapping UV triangles. */
  readonly uniqueUv?: boolean;
  /**
   * Assembly fits: part pairs designed to touch or nest (a tube through a bushing, a pin
   * in its bore, a press fit), each part named by a face tag, or else by a label. Their contact is a
   * `designed-contact` when the measured penetration stays within the pair's tolerance
   * (default 1e-3 m, as for `interference`); deeper, it stays a confirmed crossing.
   */
  readonly contacts?: readonly DesignedContact[];
  /**
   * Check the session's NURBS patches and feature lines (`checkSurfaceQuality`): each
   * failed check is a `surface-quality` warning whose `detail.check` names it.
   */
  readonly surfaceQuality?: boolean | SurfaceQualityOptions;
  /**
   * Check every declared `patchLayout` (`checkLayout`): the plan, and once built, each
   * declared side as measured. Each finding is a `patch-layout` warning whose
   * `detail.check` names it.
   */
  readonly layout?: boolean | LayoutCheckOptions;
  /**
   * Measure the shut lines of a DTS table (`measureShutLines`): each row that fails, an
   * unmeasured one included, is a `shut-line` error with its failed checks and measurements;
   * an excepted row and a stale exception limit are `shut-line` warnings.
   */
  readonly shutLines?: ShutLineOptions;
  /**
   * Watertightness per part (`part:` face tag, else connected component): maximal chains of
   * free (naked) edges and of shelled panels' outer edges (skin against its own shell wall),
   * each with its `gap` to the facing edge elsewhere within `radius` and its partner, plus the
   * `crossPart` seams between parts. A chain that no trim, DTS row (`shutLines` table first,
   * else `table`; gap or clearance row) or `open` edge declares is a `mesh-open` error, as is a
   * cross-part seam without a row; T-junctions are errors per part. The summary is
   * `report.watertight`. Mesh gaps below the weld/snap distance are collapsed by tessellation;
   * NURBS seam gaps and weld moves come with the edge-first seam table. The T-junction reach is max(tolerance,
   * 0.2 % of the edge): wider cracks show as chains, not T-junctions.
   */
  readonly watertight?: true | WatertightOptions;
  /**
   * Check the session state against its design drawings (`m.drawing`): each failed section,
   * silhouette, feature or dimension check is a `drawing` warning whose `detail.check` names
   * it (`DrawingFinding`). Tolerances are the items' own.
   */
  readonly drawing?: boolean | DrawingCheckOptions;
  /**
   * Check the edge flow (`checkEdgeFlow`) against the session's feature lines: `edge-flow`
   * warnings for feature lines without a continuous edge loop, stretched faces and size
   * jumps, infos for triangles and poles; `detail.check` names the check. `lines` adds feature
   * lines to check next to the session's (a name already in the session is rejected).
   */
  readonly edgeFlow?: boolean | (EdgeFlowOptions & { readonly lines?: readonly FeatureLine[] });
  /**
   * Triangle tiling gates (`meshQuality`): each part (a face tag, else a label) that exceeds
   * its limits (default the R5 faceting thresholds) is a `mesh-quality` warning with the
   * failed limits and the measured report; an unknown part is a warning too.
   */
  /**
   * Bake pitfalls (BK-V): each finding is a `bake` warning whose
   * `detail.check` names the check; `true` runs every check with the default settings.
   */
  readonly bake?: true | BakeValidateOptions;
  /**
   * The P2-S1 surface contract: colour lanes in [0, 1], uv0 integer cell = material zone, uv1 in the
   * unit square. Each finding is a `surface` issue whose `detail.check` names it.
   */
  readonly surface?: SurfaceContract;
  readonly quality?: readonly {
    readonly part: string;
    readonly limits?: Partial<MeshQualityLimits>;
  }[];
  /**
   * Texel density budget: every UV island's density, the one `measureUv` /
   * `uv.pack` / `uv.trim` measure (resolution x sqrt(UV area / 3D area)), within
   * `tolerance` (default 0.2) of `target` texels per meter. Islands outside it are one
   * `texel-density` warning with the range and the worst islands; a face without the
   * channel is a `texel-density` warning too.
   */
  readonly texelDensity?: {
    readonly resolution: number;
    readonly target: number;
    readonly tolerance?: number;
    readonly channel?: 'uv0' | 'uv1';
    /**
     * Per face tag, the density multiplier of its islands (the `uv.pack` `density.parts` table):
     * an island whose faces mostly carry the tag is checked against target x multiplier. The warning
     * then adds `byPart`, one row per part with its target, islands, islands outside, min and max.
     */
    readonly parts?: Readonly<Record<string, number>>;
  };
}

/** Solid facts of a closed mesh; the mesh-side counterpart of the exact Shape report. */
export interface MeshSolidReport {
  readonly source: 'mesh';
  readonly volume: number;
}

export interface ValidationReport {
  readonly pass: boolean;
  readonly faces: number;
  readonly edges: number;
  readonly vertices: number;
  readonly boundaryEdges: number;
  readonly closed: boolean;
  /** Signed volume; meaningful only for closed meshes. */
  readonly volume: number;
  /** Present only for a closed mesh; mirrors `volume` with its source. */
  readonly solid?: MeshSolidReport;
  readonly issues: readonly Issue<ValidationCode>[];
  /**
   * What the run looked at, by issue code: faces, declared fits, quality gates, shut-line rows,
   * layouts, drawings, feature lines and shell operations checked, and the ones left out with
   * their reason. A check whose option is off is one `mesh` subject, `not-requested`.
   */
  readonly coverage: Coverage<ValidationCode>;
  /** With `watertight`: free-edge chains and per-part counts. */
  readonly watertight?: WatertightReport;
}

const MESH: readonly string[] = ['mesh'];

type Skipped = { code: ValidationCode; subject: string; reason: UncheckedReason };

/** Subject names of the `bake` code: its mesh-time run, and the cage-clip check that needs an outcome. */
const CAGE_CLIP = 'cage-clip';

/** Coverage of the codes one validation stage owns; its subjects are enumerated before it runs. */
export class CoverageLedger {
  readonly enumerated: Partial<Record<ValidationCode, readonly string[] | ReadonlySet<string>>> =
    {};
  readonly evaluated: Partial<Record<ValidationCode, ReadonlySet<string>>> = {};
  readonly skipped: Skipped[] = [];

  /** Every listed subject was evaluated (or only `done` of them). */
  run(
    code: ValidationCode,
    subjects: readonly string[] | ReadonlySet<string>,
    done?: ReadonlySet<string>,
  ): void {
    this.enumerated[code] = subjects;
    this.evaluated[code] = done ?? (subjects instanceof Set ? subjects : new Set(subjects));
  }

  /** The check did not run on the whole mesh. */
  off(code: ValidationCode, reason: UncheckedReason): void {
    this.enumerated[code] = MESH;
    this.skipped.push({ code, subject: 'mesh', reason });
  }

  skip(code: ValidationCode, subject: string, reason: UncheckedReason): void {
    this.skipped.push({ code, subject, reason });
  }

  coverage(): Coverage<ValidationCode> {
    return coverageOf(this.enumerated, this.evaluated, this.skipped);
  }
}

/** Two stages' coverage in one: subjects of the same code and reason add up. */
export function mergeCoverage(
  a: Coverage<ValidationCode>,
  b: Coverage<ValidationCode>,
): Coverage<ValidationCode> {
  const checked = new Map<ValidationCode, number>();
  for (const c of [...a.checked, ...b.checked])
    checked.set(c.code, (checked.get(c.code) ?? 0) + c.subjects);
  const unchecked = new Map<string, Coverage<ValidationCode>['unchecked'][number]>();
  for (const u of [...a.unchecked, ...b.unchecked]) {
    const key = `${u.code}\n${u.reason}`;
    const had = unchecked.get(key);
    unchecked.set(
      key,
      had === undefined
        ? u
        : {
            ...u,
            subjects: had.subjects + u.subjects,
            sample: [...had.sample, ...u.sample].slice(0, 8),
          },
    );
  }
  return {
    checked: [...checked].map(([code, subjects]) => ({ code, subjects })),
    unchecked: [...unchecked.values()],
  };
}

function scanHalfEdgeFaceIssues(
  mesh: EditMesh,
  f: number,
  issues: Issue<ValidationCode>[],
): readonly number[] | undefined {
  const expectedLen = mesh.fLen[f] as number;
  const halves = mesh.faceHalves(f);
  let okLoop = halves.length === expectedLen && expectedLen >= 3;
  const verts: number[] = [];
  for (const h of halves) {
    if ((mesh.hFace[h] as number) !== f || (mesh.hPrev[mesh.hNext[h] as number] as number) !== h) {
      issues.push({ code: 'topology-loop', severity: 'error', detail: { face: f, half: h } });
      okLoop = false;
    }
    const v = mesh.hVert[h] as number;
    if (!mesh.isVertexAlive(v)) {
      issues.push({
        code: 'topology-dead-reference',
        severity: 'error',
        detail: { face: f, vertex: v },
      });
      okLoop = false;
    } else {
      verts.push(v);
    }
    const twin = h ^ 1;
    const next = mesh.hNext[h] as number;
    if ((mesh.hVert[twin] as number) !== (mesh.hVert[next] as number)) {
      issues.push({ code: 'topology-twin', severity: 'error', detail: { half: h } });
      okLoop = false;
    }
  }
  if (halves.length !== expectedLen) {
    issues.push({
      code: 'topology-loop',
      severity: 'error',
      detail: { face: f, expected: expectedLen, actual: halves.length },
    });
  }
  return okLoop ? verts : undefined;
}

function scanDeadEdgeEndpoints(mesh: EditMesh, issues: Issue<ValidationCode>[]): void {
  const edgeHigh = mesh.halfHighWater >> 1;
  for (let e = 0; e < edgeHigh; e += 1) {
    const h0 = e * 2;
    const h1 = h0 + 1;
    const f0 = mesh.hFace[h0] as number;
    const f1 = mesh.hFace[h1] as number;
    if (f0 === NONE && f1 === NONE) continue;
    const v0 = mesh.hVert[h0] as number;
    const v1 = mesh.hVert[h1] as number;
    if (!mesh.isVertexAlive(v0) || !mesh.isVertexAlive(v1)) {
      issues.push({ code: 'topology-dead-reference', severity: 'error', detail: { edge: e } });
    }
  }
}

function buildSanitizedRustStore(
  mesh: EditMesh,
  validLoops: readonly { readonly face: number; readonly verts: readonly number[] }[],
): RustEditMeshStore {
  const store = createEditMeshStore('rust').unwrap() as RustEditMeshStore;
  for (const name of mesh.tagNames) store.internTag(name, true);
  for (let i = 1; i < mesh.labelNames.length; i += 1) store.internLabel(mesh.labelNames[i] ?? '');
  for (let i = 1; i < mesh.roleNames.length; i += 1) store.internRole(mesh.roleNames[i] ?? '');
  for (let i = 1; i < mesh.materialNames.length; i += 1)
    store.internMaterial(mesh.materialNames[i] ?? '');
  const vMap = new Int32Array(mesh.vertexHighWater).fill(NONE);
  for (const v of mesh.vertices()) {
    const p = mesh.position(v);
    vMap[v] = store.addVertex(p[0], p[1], p[2]);
  }
  for (const { face, verts } of validLoops) {
    const mapped = verts.map((v) => vMap[v] as number);
    store.addFace(mapped, mesh.fMaterial[face] as number);
  }
  return store;
}

function applyMeshAddonsToReport(
  mesh: EditMesh,
  base: ValidationReport,
  options: ValidateOptions,
): ValidationReport {
  if (options.bake === undefined && options.surface === undefined) return base;
  const ledger = new CoverageLedger();
  const extra: Issue<ValidationCode>[] = [];
  const replaced = new Set<ValidationCode>();
  if (options.bake !== undefined) {
    replaced.add('bake');
    checkBake(mesh, options.bake, extra);
    const outcome = options.bake === true ? undefined : options.bake.outcome;
    ledger.run(
      'bake',
      ['mesh', CAGE_CLIP],
      new Set(outcome === undefined ? ['mesh'] : ['mesh', CAGE_CLIP]),
    );
    if (outcome === undefined) ledger.skip('bake', CAGE_CLIP, 'missing-input');
  }
  if (options.surface !== undefined) {
    replaced.add('surface');
    checkSurface(mesh, options.surface, extra);
    ledger.run('surface', MESH);
  }
  const baseCoverage: Coverage<ValidationCode> = {
    checked: base.coverage.checked,
    unchecked: base.coverage.unchecked.filter(
      (entry) => !(replaced.has(entry.code) && entry.reason === 'not-requested'),
    ),
  };
  const coverage = mergeCoverage(baseCoverage, ledger.coverage());
  const issues = extra.length > 0 ? [...base.issues, ...extra] : base.issues;
  return {
    ...base,
    coverage,
    pass: coverage.checked.length > 0 && issues.every((i) => i.severity !== 'error'),
    issues,
  };
}

function sanitizeInvalidNumericValidateOptions(
  options: ValidateOptions,
  extraIssues: Issue<ValidationCode>[],
): ValidateOptions {
  let next = options;
  if (options.minThickness !== undefined && !Number.isFinite(options.minThickness)) {
    extraIssues.push({
      code: 'thin-wall',
      severity: 'error',
      detail: { check: 'options', minThickness: options.minThickness },
    });
    const { minThickness: _, ...rest } = next;
    next = rest;
  }
  if (
    options.slivers !== undefined &&
    typeof options.slivers.width === 'number' &&
    !Number.isFinite(options.slivers.width)
  ) {
    extraIssues.push({
      code: 'face-degenerate',
      severity: 'error',
      detail: { reason: 'invalid-width', width: options.slivers.width },
    });
    const { slivers: _, ...rest } = next;
    next = rest;
  }
  if (
    options.shells?.expected !== undefined &&
    !(Number.isFinite(options.shells.expected) && options.shells.expected >= 0)
  ) {
    extraIssues.push({
      code: 'shell-overlap',
      severity: 'error',
      detail: { reason: 'invalid-expected', expected: options.shells.expected },
    });
    next = { ...next, shells: {} };
  }
  return next;
}

/**
 * Check the half-edge invariants and the geometric facts that the modeling
 * contract relies on, delegating core geometric validation to the Rust kernel.
 */
export function validateMesh(
  mesh: EditMesh,
  tolerance: number,
  options: ValidateOptions = {},
): ValidationReport {
  const topoIssues: Issue<ValidationCode>[] = [];
  const faces = mesh.faces();
  const validLoops: { readonly face: number; readonly verts: readonly number[] }[] = [];
  for (const f of faces) {
    const verts = scanHalfEdgeFaceIssues(mesh, f, topoIssues);
    if (verts !== undefined) validLoops.push({ face: f, verts });
  }
  scanDeadEdgeEndpoints(mesh, topoIssues);

  const optionIssues: Issue<ValidationCode>[] = [];
  const safeOptions = canValidateCoreOptionsInRust(options)
    ? options
    : sanitizeInvalidNumericValidateOptions(options, optionIssues);

  let store: RustEditMeshStore;
  if (topoIssues.length === 0) {
    const synced = syncTsToRust(mesh);
    store = synced.ok ? synced.value : buildSanitizedRustStore(mesh, validLoops);
  } else {
    store = buildSanitizedRustStore(mesh, validLoops);
  }

  try {
    let report = rustStoreValidateCore(store, safeOptions, tolerance);
    report = applyMeshAddonsToReport(mesh, report, safeOptions);
    if (topoIssues.length === 0 && optionIssues.length === 0) return report;
    const combinedIssues = [...topoIssues, ...optionIssues, ...report.issues];
    const totalFaces = faces.length;
    const checked = report.coverage.checked.map((entry) =>
      entry.code === 'topology-loop' ||
      entry.code === 'topology-twin' ||
      entry.code === 'topology-dead-reference'
        ? { code: entry.code, subjects: Math.max(entry.subjects, totalFaces) }
        : entry,
    );
    const hasTopoChecked = checked.some((c) => c.code === 'topology-loop');
    const finalChecked =
      !hasTopoChecked && totalFaces > 0
        ? [
            ...checked,
            { code: 'topology-loop' as const, subjects: totalFaces },
            { code: 'topology-twin' as const, subjects: totalFaces },
            { code: 'topology-dead-reference' as const, subjects: totalFaces },
          ]
        : checked;
    const unchecked =
      totalFaces > 0
        ? report.coverage.unchecked.filter(
            (u) =>
              u.code !== 'topology-loop' &&
              u.code !== 'topology-twin' &&
              u.code !== 'topology-dead-reference',
          )
        : report.coverage.unchecked;
    return {
      ...report,
      coverage: { checked: finalChecked, unchecked },
      pass: false,
      issues: combinedIssues,
    };
  } finally {
    store.dispose();
  }
}

/**
 * The report of a poisoned session: the partial mesh's counts (from the same `validateMesh`
 * count authority), one `session-poisoned` error first, and every code left out with that
 * reason. No check runs on the partial mesh.
 */
export type ValidationCounts = Pick<
  ValidationReport,
  'faces' | 'edges' | 'vertices' | 'boundaryEdges' | 'closed' | 'volume'
>;

function isValidationCounts(mesh: EditMesh | ValidationCounts): mesh is ValidationCounts {
  return typeof mesh.faces === 'number';
}

function boundaryScan(mesh: EditMesh): {
  readonly boundaryEdges: number;
  readonly dead: readonly number[];
} {
  let boundaryEdges = 0;
  const dead: number[] = [];
  for (const e of mesh.edges()) {
    const a = mesh.hFace[e * 2] as number;
    const b = mesh.hFace[e * 2 + 1] as number;
    if (a === NONE && b === NONE) dead.push(e);
    else if (a === NONE || b === NONE) boundaryEdges++;
  }
  return { boundaryEdges, dead };
}

function meshCounts(
  mesh: EditMesh,
  faces = mesh.faces(),
  boundaryEdges = boundaryScan(mesh).boundaryEdges,
): ValidationCounts {
  const closed = boundaryEdges === 0 && faces.length > 0;
  return {
    faces: faces.length,
    edges: mesh.edgeCount,
    vertices: mesh.vertexCount,
    boundaryEdges,
    closed,
    volume: closed ? facesVolume(mesh, faces) : 0,
  };
}

export function poisonedReport(
  mesh: EditMesh | ValidationCounts,
  cause: { readonly code: string; readonly opIndex?: number },
): ValidationReport {
  const counts: ValidationCounts = isValidationCounts(mesh) ? mesh : meshCounts(mesh);
  const ledger = new CoverageLedger();
  for (const code of VALIDATION_CODES) ledger.off(code, 'session-poisoned');
  return {
    pass: false,
    ...counts,
    issues: [
      {
        code: 'session-poisoned',
        severity: 'error',
        detail: {
          cause: cause.code,
          ...(cause.opIndex === undefined ? {} : { opIndex: cause.opIndex }),
        },
      },
    ],
    coverage: ledger.coverage(),
  };
}

/** A declared patch layout, with its matched patches once `surface({ layout })` built them. */
export interface DeclaredLayout {
  resolved: ResolvedLayout;
  opIndex: number;
  built?: Map<string, NurbsSurface>;
  /** Quads of the layout's setback corners, by corner name. */
  corners?: Map<string, NurbsSurface[]>;
  fits?: Map<string, LayoutFit>;
}

export interface ValidationInputs {
  readonly mesh: EditMesh;
  readonly tolerance: number;
  readonly entries: readonly JournalEntry[];
  readonly drawings: readonly ResolvedDrawing[];
  readonly surfaces: readonly NamedSurface[];
  readonly featureLines: readonly FeatureLine[];
  readonly qualitySources: ReadonlyMap<string, number>;
  readonly layouts: readonly DeclaredLayout[];
}

/** Session-scoped validation inputs independent of a materialized TypeScript `EditMesh` mirror. */
export type ValidationSessionInputs = Omit<ValidationInputs, 'mesh'>;

const __model_validation_CAGE_CLIP = 'cage-clip';
const MESH_SUBJECT: readonly string[] = ['mesh'];

interface SessionChecks {
  ledger: CoverageLedger;
  issues: Issue<ValidationCode>[];
  pass: boolean;
}

function declared(ledger: CoverageLedger, code: ValidationCode, names: readonly string[]): void {
  if (names.length > 0) ledger.run(code, names);
  else ledger.off(code, 'missing-input');
}

function invalidOptions(
  checks: SessionChecks,
  code: ValidationCode,
  error: ModelingError,
  subjects: readonly string[] = ['mesh'],
): void {
  checks.issues.push({ code, severity: 'error', detail: { check: 'options', error } });
  checks.ledger.enumerated[code] = subjects;
  for (const subject of subjects) checks.ledger.skip(code, subject, 'missing-input');
  checks.pass = false;
}

function validateShutLines(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  const { ledger, issues } = checks;
  if (options.shutLines === undefined) {
    ledger.off('shut-line', 'not-requested');
    return;
  }
  const measured = measureShutLines(inputs.mesh, options.shutLines, inputs.drawings);
  const rows = options.shutLines.table.map((row) => row.id);
  if (!measured.ok) {
    invalidOptions(checks, 'shut-line', measured.error, rows);
    return;
  }
  checks.pass &&= measured.value.pass;
  ledger.enumerated['shut-line'] = rows;
  const done = new Set<string>();
  for (const row of measured.value.rows) {
    if (row.status === 'unmeasured') ledger.skip('shut-line', row.id, 'missing-input');
    else done.add(row.id);
    if (row.status === 'fail' || row.status === 'unmeasured')
      issues.push({ code: 'shut-line', severity: 'error', detail: { ...row } });
    if (row.status === 'excepted')
      issues.push({ code: 'shut-line', severity: 'warn', detail: { check: 'excepted', ...row } });
    if (row.exception !== undefined && row.status !== 'unmeasured') {
      const unused = shutLineChecks(row.exception.limits).filter(
        (check) => !row.excepted.includes(check) && !row.failures.includes(check),
      );
      if (unused.length > 0)
        issues.push({
          code: 'shut-line',
          severity: 'warn',
          detail: { check: 'exception-unused', id: row.id, unused, exception: row.exception },
        });
    }
  }
  ledger.evaluated['shut-line'] = done;
}

function validateDrawings(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.drawing === undefined || options.drawing === false) {
    checks.ledger.off('drawing', 'not-requested');
    return;
  }
  const findings = checkDrawings(
    inputs.mesh,
    inputs.tolerance,
    inputs.drawings,
    inputs.featureLines,
    options.drawing === true ? {} : options.drawing,
  );
  for (const finding of findings)
    checks.issues.push({ code: 'drawing', severity: 'warn', detail: { ...finding } });
  declared(
    checks.ledger,
    'drawing',
    inputs.drawings.map((drawing) => drawing.name),
  );
}

function validateShellClearance(inputs: ValidationInputs, checks: SessionChecks): void {
  const shells: string[] = [];
  for (const entry of inputs.entries) {
    if (entry.op === 'shell' && entry.status === 'ok') shells.push(`op${entry.opIndex}`);
    if (!entry.diagnostics) continue;
    for (const diagnostic of entry.diagnostics) {
      const detail = diagnostic.detail;
      if (detail?.nearWalls === undefined) continue;
      checks.issues.push({
        code: 'thin-wall',
        severity: 'warn',
        detail: {
          check: 'shell-clearance',
          opIndex: entry.opIndex,
          thickness: detail.thickness,
          clearance: detail.clearance,
          relieved: detail.relieved,
          count: detail.nearCount,
          walls: detail.nearWalls,
          point: detail.point,
        },
      });
    }
  }
  if (shells.length > 0) checks.ledger.run('thin-wall', shells);
}

function validateLayouts(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.layout === undefined || options.layout === false) {
    checks.ledger.off('patch-layout', 'not-requested');
    return;
  }
  const config = options.layout === true ? {} : options.layout;
  for (const layout of inputs.layouts) {
    const findings = checkLayout(layout.resolved, inputs.featureLines, config, layout);
    for (const issue of findings)
      checks.issues.push({
        code: 'patch-layout',
        severity: 'warn',
        detail: {
          check: issue.code,
          layout: layout.resolved.name,
          opIndex: layout.opIndex,
          ...issue.detail,
        },
      });
  }
  declared(
    checks.ledger,
    'patch-layout',
    inputs.layouts.map((l) => l.resolved.name),
  );
}

function validateEdgeFlow(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.edgeFlow === undefined || options.edgeFlow === false) {
    checks.ledger.off('edge-flow', 'not-requested');
    return;
  }
  const { lines: extra = [], ...flowOptions } = options.edgeFlow === true ? {} : options.edgeFlow;
  const named = new Set(inputs.featureLines.map((line) => line.name));
  const clash = extra.find((line) => {
    if (named.has(line.name)) return true;
    named.add(line.name);
    return false;
  });
  const lines = [...inputs.featureLines, ...extra];
  const flow =
    clash === undefined
      ? checkEdgeFlow(inputs.mesh, lines, flowOptions)
      : invalidArgument('edgeFlow line names are unique', { line: clash.name });
  const subjects = ['mesh', ...lines.map((line) => line.name)];
  if (!flow.ok) {
    invalidOptions(checks, 'edge-flow', flow.error, subjects);
    return;
  }
  for (const issue of flow.value.issues)
    checks.issues.push({
      code: 'edge-flow',
      severity: issue.severity,
      detail: {
        check: issue.code,
        ...issue.detail,
        ...(issue.code === 'feature-loop'
          ? { opIndex: inputs.qualitySources.get(issue.detail.line as string) }
          : {}),
      },
    });
  checks.ledger.run('edge-flow', subjects);
}

function validateSurfaceQuality(
  inputs: ValidationInputs,
  checks: SessionChecks,
  options: ValidateOptions,
): void {
  if (options.surfaceQuality === undefined || options.surfaceQuality === false) {
    checks.ledger.off('surface-quality', 'not-requested');
    return;
  }
  const quality = checkSurfaceQuality(
    { surfaces: inputs.surfaces, curves: inputs.featureLines },
    options.surfaceQuality === true ? {} : options.surfaceQuality,
  );
  if (!quality.ok) {
    invalidOptions(checks, 'surface-quality', quality.error);
    return;
  }
  for (const issue of quality.value.issues) {
    const owner = (issue.detail.subject as string).split(':')[0] as string;
    const opIndex = inputs.qualitySources.get(owner);
    const point = qualityPoint(issue, inputs.surfaces);
    checks.issues.push({
      code: 'surface-quality',
      severity: 'warn',
      detail: {
        check: issue.code,
        ...(point === undefined ? {} : { point }),
        ...(opIndex === undefined ? {} : { opIndex }),
        ...issue.detail,
      },
    });
  }
  const subjects = [
    ...inputs.surfaces.map((s) => s.name),
    ...inputs.featureLines.map((l) => l.name),
  ];
  checks.ledger.run('surface-quality', subjects.length === 0 ? ['mesh'] : subjects);
}

/**
 * Run only the mirror-requiring mesh-stage TS add-ons (`bake`, `surface`) and merge
 * their issues and coverage onto a Rust-computed core `ValidationReport`.
 */
export function applyTsMeshAddonsValidation(
  mesh: EditMesh,
  base: ValidationReport,
  options: ValidateOptions,
): ValidationReport {
  if (options.bake === undefined && options.surface === undefined) return base;
  const ledger = new CoverageLedger();
  const extraIssues: Issue<ValidationCode>[] = [];
  const replaced = new Set<ValidationCode>();

  if (options.bake !== undefined) {
    replaced.add('bake');
    checkBake(mesh, options.bake, extraIssues);
    const outcome = options.bake === true ? undefined : options.bake.outcome;
    ledger.run(
      'bake',
      ['mesh', __model_validation_CAGE_CLIP],
      new Set(outcome === undefined ? ['mesh'] : ['mesh', __model_validation_CAGE_CLIP]),
    );
    if (outcome === undefined) ledger.skip('bake', __model_validation_CAGE_CLIP, 'missing-input');
  }

  if (options.surface !== undefined) {
    replaced.add('surface');
    checkSurface(mesh, options.surface, extraIssues);
    ledger.run('surface', MESH_SUBJECT);
  }

  const baseCoverage: Coverage<ValidationCode> = {
    checked: base.coverage.checked,
    unchecked: base.coverage.unchecked.filter(
      (entry) => !(replaced.has(entry.code) && entry.reason === 'not-requested'),
    ),
  };
  const coverage = mergeCoverage(baseCoverage, ledger.coverage());
  const issues = extraIssues.length > 0 ? [...base.issues, ...extraIssues] : base.issues;
  return {
    ...base,
    coverage,
    pass: coverage.checked.length > 0 && issues.every((issue) => issue.severity !== 'error'),
    issues,
  };
}

/** Run every validation check requested on the session's current mesh and annotations. */
export function runValidationChecks(
  inputs: ValidationInputs,
  options: ValidateOptions,
  precomputedMeshReport?: ValidationReport,
): ValidationReport {
  const mesh = precomputedMeshReport ?? validateMesh(inputs.mesh, inputs.tolerance, options);
  const checks: SessionChecks = { ledger: new CoverageLedger(), issues: [], pass: mesh.pass };
  validateEdgeFlow(inputs, checks, options);
  validateLayouts(inputs, checks, options);
  validateShutLines(inputs, checks, options);
  validateDrawings(inputs, checks, options);
  validateShellClearance(inputs, checks);
  validateSurfaceQuality(inputs, checks, options);
  const coverage = mergeCoverage(mesh.coverage, checks.ledger.coverage());
  return {
    ...mesh,
    coverage,
    pass: checks.pass && coverage.checked.length > 0,
    issues: checks.issues.length ? [...mesh.issues, ...checks.issues] : mesh.issues,
  };
}
