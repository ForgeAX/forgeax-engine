import { maxOf, minOf, pushAll } from './arrays';
import { type BakeValidateOptions, checkBake } from './bake-checks';
import { islandParts, partList, validParts } from './compute/uv-parts';
import { measureUv } from './compute/uv-ts';
import type { DrawingCheckOptions } from './drawing-check';
import type { EdgeFlowOptions } from './edge-flow';
import {
  cross,
  dot,
  facesVolume,
  firstFaceVertex,
  length,
  newell,
  normalize,
  sub,
  type Tuple3,
  triangulateLoop,
  windingNumber,
} from './geom';
import {
  contactTolerance,
  type DesignedContact,
  FIT_TOLERANCE,
  pairInterference,
  partDistance,
  partGeometry,
} from './interference';
import { components, faceContacts } from './intersect';
import type { LayoutCheckOptions } from './layout';
import { type EditMesh, NONE } from './mesh';
import { type MeshQualityLimits, meshQuality } from './mesh-quality';
import type { CornerChannelView } from './mesh-store';
import { faceVertexSet } from './mesh-topology';
import { regionGroups } from './ops';
import { sliverFaces } from './repair';
import { type Coverage, coverageOf, type Issue, type UncheckedReason } from './report';
import type { ShutLineOptions } from './shut-lines';
import { checkSurface, type SurfaceContract } from './surface-contract';
import type { FeatureLine, SurfaceQualityOptions } from './surface-quality';
import { faceThickness } from './thickness';
import { uvOverlapPairs } from './uv-overlap';
import { VALIDATION_CODES, type ValidationCode } from './validation-code';
import { checkWatertight, type WatertightOptions, type WatertightReport } from './watertight';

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

/** The `shells` gate: crossings between edge-connected components, and the component count. */
function checkShells(
  parts: ReturnType<typeof components>,
  crossing: readonly { readonly faces: readonly [number, number] }[],
  expected: number | undefined,
  issues: Issue<ValidationCode>[],
): void {
  const between = crossing
    .map((c) => ({
      faces: c.faces,
      components: [parts.of.get(c.faces[0]), parts.of.get(c.faces[1])],
    }))
    .filter((c) => c.components[0] !== c.components[1]);
  const list = parts.faces.map((f, i) => ({
    component: i,
    faces: f.length,
    closed: parts.closed[i],
  }));
  if (between.length > 0) {
    issues.push({
      code: 'shell-overlap',
      severity: 'error',
      detail: {
        reason: 'crossing',
        crossings: between.length,
        pairs: between.slice(0, MAX_CONTACT_PAIRS),
        components: list,
        hint: 'union the bodies (lowpoly / boolean union) and triangulate the result once',
      },
    });
  }
  if (expected !== undefined && parts.faces.length !== expected) {
    issues.push({
      code: 'shell-overlap',
      severity: 'warn',
      detail: { reason: 'component-count', components: parts.faces.length, expected, list },
    });
  }
}

/** Self-intersection pairs reported in detail (the total is always reported). */
const MAX_CONTACT_PAIRS = 32;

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

/**
 * Check the half-edge invariants and the geometric facts that the modeling
 * contract relies on. Errors mean the mesh breaks a kernel invariant; warnings
 * are asset-quality facts the author should look at.
 */
export function validateMesh(
  mesh: EditMesh,
  tolerance: number,
  options: ValidateOptions = {},
): ValidationReport {
  const issues: Issue<ValidationCode>[] = [];
  const faces = mesh.faces();
  const ledger = new CoverageLedger();
  const faceNames = new Set<string>();
  const channel = mesh.channels.get('uv0');
  const uv = new UvValidation();
  const planar = new Set<string>();
  for (const f of faces) {
    faceNames.add(String(f));
    const halves = mesh.faceHalves(f);
    if (halves.length !== (mesh.fLen[f] as number)) {
      issues.push({
        code: 'topology-loop',
        severity: 'error',
        detail: { face: f, expected: mesh.fLen[f], actual: halves.length },
      });
    }
    for (const h of halves) {
      if (
        (mesh.hFace[h] as number) !== f ||
        (mesh.hPrev[mesh.hNext[h] as number] as number) !== h
      ) {
        issues.push({ code: 'topology-loop', severity: 'error', detail: { face: f, half: h } });
      }
      const v = mesh.hVert[h] as number;
      if (!mesh.isVertexAlive(v)) {
        issues.push({
          code: 'topology-dead-reference',
          severity: 'error',
          detail: { face: f, vertex: v },
        });
      }
      const twin = h ^ 1;
      const next = mesh.hNext[h] as number;
      if ((mesh.hVert[twin] as number) !== (mesh.hVert[next] as number)) {
        issues.push({ code: 'topology-twin', severity: 'error', detail: { half: h } });
      }
    }
    const points = halves.map((h) => mesh.position(mesh.hVert[h] as number));
    const vector = newell(points);
    const area = length(vector) / 2;
    const degenerate = area <= tolerance * tolerance;
    const triangles = degenerate && !channel ? undefined : triangulateLoop(points, vector);
    if (channel) uv.face(channel, tolerance, f, halves, points, triangles);
    if (degenerate) {
      issues.push({ code: 'face-degenerate', severity: 'error', detail: { face: f, area } });
      continue;
    }
    planar.add(String(f));
    const n = normalize(vector);
    const origin = points[0] as Tuple3;
    let deviation = -Infinity;
    for (const point of points)
      deviation = Math.max(deviation, Math.abs(dot(sub(point, origin), n)));
    if (deviation > tolerance * 10) {
      issues.push({ code: 'face-nonplanar', severity: 'warn', detail: { face: f, deviation } });
    }
    if (triangles === undefined) {
      // Export would refuse it, and the contact and UV checks cannot sample it.
      issues.push({
        code: 'face-degenerate',
        severity: 'error',
        detail: { face: f, reason: 'self-overlapping' },
      });
    }
  }
  for (const code of [
    'topology-loop',
    'topology-twin',
    'topology-dead-reference',
    'face-degenerate',
  ] as const)
    ledger.run(code, faceNames);
  ledger.run('face-nonplanar', faceNames, planar);
  for (const code of [
    'mesh-open',
    'mesh-inverted',
    'face-flipped',
    'self-intersection',
    't-junction',
    'isolated-vertex',
  ] as const) {
    if (faces.length > 0) ledger.run(code, MESH);
    else ledger.off(code, 'missing-input');
  }
  const uvIssues = channel ? uv.finish() : undefined;
  const boundary = boundaryScan(mesh);
  for (const e of boundary.dead) {
    issues.push({ code: 'topology-dead-reference', severity: 'error', detail: { edge: e } });
  }
  const counts = meshCounts(mesh, faces, boundary.boundaryEdges);
  if (!counts.closed && faces.length > 0) {
    issues.push({
      code: 'mesh-open',
      severity: 'info',
      detail: { boundaryEdges: counts.boundaryEdges },
    });
  }
  checkOrientation(mesh, faces, issues);
  const tJunctions = tJunctionVertices(mesh, tolerance);
  let watertight: WatertightReport | undefined;
  if (options.watertight === undefined) {
    if (tJunctions.length > 0)
      issues.push({
        code: 't-junction',
        severity: 'warn',
        detail: { count: tJunctions.length, vertices: tJunctions.slice(0, MAX_CONTACT_PAIRS) },
      });
  } else {
    const checked = checkWatertight(
      mesh,
      tolerance,
      options.watertight === true ? {} : options.watertight,
      options.shutLines,
      tJunctions,
    );
    if (checked.ok) {
      watertight = checked.value.report;
      pushAll(issues, checked.value.issues);
    } else
      issues.push({
        code: 'mesh-open',
        severity: 'error',
        detail: { check: 'options', error: checked.error },
      });
  }
  if (options.minThickness !== undefined) {
    checkThickness(mesh, options.minThickness, tolerance, issues);
    ledger.run('thin-wall', MESH);
  } else ledger.off('thin-wall', 'not-requested');
  if (options.slivers !== undefined) checkSlivers(mesh, faces, options.slivers, issues);
  const used = faceVertexSet(mesh, faces);
  const isolated = mesh.vertices().filter((v) => !used.has(v));
  if (isolated.length > 0) {
    issues.push({
      code: 'isolated-vertex',
      severity: 'warn',
      detail: { count: isolated.length, vertices: isolated.slice(0, MAX_CONTACT_PAIRS) },
    });
  }
  if (uvIssues) pushAll(issues, uvIssues);
  const uvReason: UncheckedReason | undefined = mesh.channels.has('uv0')
    ? undefined
    : 'missing-input';
  for (const code of ['uv-missing', 'uv-degenerate'] as const) {
    if (uvReason === undefined) ledger.run(code, MESH);
    else ledger.off(code, uvReason);
  }
  if (options.uniqueUv === true) {
    checkUvOverlap(mesh, faces, issues);
    if (uvReason === undefined) ledger.run('uv-overlap', MESH);
    else ledger.off('uv-overlap', uvReason);
  } else ledger.off('uv-overlap', 'not-requested');
  if (options.bake !== undefined) {
    checkBake(mesh, options.bake, issues);
    // The cage-clip check needs the outcome of a bake that ran; without one it is listed as not checked.
    const outcome = options.bake === true ? undefined : options.bake.outcome;
    ledger.run(
      'bake',
      ['mesh', CAGE_CLIP],
      new Set(outcome === undefined ? ['mesh'] : ['mesh', CAGE_CLIP]),
    );
    if (outcome === undefined) ledger.skip('bake', CAGE_CLIP, 'missing-input');
  } else ledger.off('bake', 'not-requested');
  if (options.surface !== undefined) {
    checkSurface(mesh, options.surface, issues);
    ledger.run('surface', MESH);
  } else ledger.off('surface', 'not-requested');
  if (options.texelDensity !== undefined) {
    checkTexelDensity(mesh, options.texelDensity, issues);
    ledger.run('texel-density', MESH);
  } else ledger.off('texel-density', 'not-requested');
  const fits = designedFits(mesh, faces, options.contacts ?? [], tolerance, issues, ledger);
  const gates = options.quality ?? [];
  if (options.quality === undefined) ledger.off('mesh-quality', 'not-requested');
  else {
    const names = gates.map((g) => g.part);
    ledger.enumerated['mesh-quality'] = names;
    ledger.evaluated['mesh-quality'] = new Set<string>();
  }
  for (const gate of gates) {
    const region = partFaces(mesh, faces, gate.part);
    const measured = region.length === 0 ? undefined : meshQuality(mesh, region, gate.limits);
    if (measured === undefined) ledger.skip('mesh-quality', gate.part, 'missing-input');
    else (ledger.evaluated['mesh-quality'] as Set<string>).add(gate.part);
    if (measured === undefined || !measured.ok) {
      issues.push({
        code: 'mesh-quality',
        severity: 'warn',
        detail: {
          part: gate.part,
          ...(measured === undefined
            ? { reason: 'unknown-part' }
            : { reason: 'invalid-limits', error: measured.error.expected }),
        },
      });
    } else if (measured.value.failed.length > 0) {
      issues.push({
        code: 'mesh-quality',
        severity: 'warn',
        detail: { part: gate.part, failed: measured.value.failed, report: measured.value },
      });
    }
  }
  const parts = options.shells === undefined ? undefined : components(mesh);
  const all = faceContacts(
    mesh,
    Number.MAX_SAFE_INTEGER,
    tolerance,
    undefined,
    parts,
  ).contacts.filter((c) => !fits.some((fit) => fit(c.faces[0], c.faces[1])));
  // Classify every contact first, then cap each class: a cap over the mixed list let touches
  // early in face order push a crossing out of the report (and a gate on warnings passed).
  const crossing = all.filter((c) => c.contact === 'cross');
  const touching = all.filter((c) => c.contact === 'touch');
  const totals = { total: all.length, crossings: crossing.length, touches: touching.length };
  if (crossing.length > 0) {
    issues.push({
      code: 'self-intersection',
      severity: 'warn',
      detail: {
        certainty: 'confirmed',
        pairs: crossing.slice(0, MAX_CONTACT_PAIRS).map((c) => c.faces),
        ...totals,
      },
    });
  }
  if (parts) {
    checkShells(parts, crossing, options.shells?.expected, issues);
    if (faces.length > 0) ledger.run('shell-overlap', MESH);
    else ledger.off('shell-overlap', 'missing-input');
  } else ledger.off('shell-overlap', 'not-requested');
  if (touching.length > 0) {
    issues.push({
      code: 'self-intersection',
      severity: 'info',
      detail: {
        certainty: 'candidate',
        pairs: touching.slice(0, MAX_CONTACT_PAIRS).map((c) => c.faces),
        ...totals,
      },
    });
  }
  const coverage = ledger.coverage();
  return {
    pass: coverage.checked.length > 0 && issues.every((issue) => issue.severity !== 'error'),
    ...counts,
    ...(counts.closed ? { solid: { source: 'mesh' as const, volume: counts.volume } } : {}),
    issues,
    coverage,
    ...(watertight === undefined ? {} : { watertight }),
  };
}

export type ValidationCounts = Pick<
  ValidationReport,
  'faces' | 'edges' | 'vertices' | 'boundaryEdges' | 'closed' | 'volume'
>;

function isValidationCounts(mesh: EditMesh | ValidationCounts): mesh is ValidationCounts {
  return typeof mesh.faces === 'number';
}

/**
 * The report of a poisoned session: the partial mesh's counts (from the same `validateMesh`
 * count authority), one `session-poisoned` error first, and every code left out with that
 * reason. No check runs on the partial mesh.
 */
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

/** The one boundary scan: one-sided edges are boundary; edges with no face on either side are dead references. */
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

/**
 * The counts of a mesh that every validation report carries: one definition for the full
 * report and the poisoned-session report, so the two cannot disagree.
 */
function meshCounts(
  mesh: EditMesh,
  faces = mesh.faces(),
  boundaryEdges = boundaryScan(mesh).boundaryEdges,
): Pick<ValidationReport, 'faces' | 'edges' | 'vertices' | 'boundaryEdges' | 'closed' | 'volume'> {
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

/** A part of an assembly: the faces tagged `name`, else the faces whose label is `name`. */
function partFaces(mesh: EditMesh, faces: readonly number[], name: string): number[] {
  const tag = mesh.tagIndex(name, false);
  const label = mesh.labelNames.indexOf(name);
  return tag >= 0
    ? faces.filter((f) => mesh.hasTag(f, tag))
    : label > 0
      ? faces.filter((f) => (mesh.fLabel[f] as number) === label)
      : [];
}

/**
 * Measure each declared fit with the `interference` penetration test (surface depth
 * for closed parts) and report it. A fit within its tolerance returns a predicate that
 * excuses the face pairs between its two parts from self-intersection; a deeper one,
 * or a part name that tags no face, is a warning and excuses nothing.
 */
function designedFits(
  mesh: EditMesh,
  faces: readonly number[],
  declared: readonly DesignedContact[],
  tolerance: number,
  issues: Issue<ValidationCode>[],
  ledger: CoverageLedger,
): ((a: number, b: number) => boolean)[] {
  const names = declared.map((c) => c.parts.join('+'));
  const done = new Set<string>();
  ledger.enumerated['designed-contact'] = names;
  ledger.evaluated['designed-contact'] = done;
  const excused: ((a: number, b: number) => boolean)[] = [];
  const reports: Record<string, unknown>[] = [];
  let exceeded = false;
  for (const contact of declared) {
    const [nameA, nameB] = contact.parts;
    const subject = contact.parts.join('+');
    const limit = contactTolerance(contact);
    const part = (name: string) => {
      const set = new Set(partFaces(mesh, faces, name));
      const closed =
        set.size > 0 &&
        [...set].every((f) =>
          mesh.faceHalves(f).every((h) => set.has(mesh.hFace[h ^ 1] as number)),
        );
      return { set, geometry: partGeometry(mesh, name, [...set], closed) };
    };
    const a = part(nameA);
    const b = part(nameB);
    if (a.set.size === 0 || b.set.size === 0) {
      exceeded = true;
      ledger.skip('designed-contact', subject, 'missing-input');
      reports.push({ parts: [nameA, nameB], status: 'unknown-part', tolerance: limit });
      continue;
    }
    done.add(subject);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] as const;
    const pair = pairInterference(
      [a.geometry, b.geometry],
      0,
      1,
      { deltas: [identity, identity], relative: () => identity },
      new Map([[nameA < nameB ? `${nameA}\n${nameB}` : `${nameB}\n${nameA}`, limit]]),
      tolerance,
    );
    const depth = pair?.depth ?? 0;
    const within = depth <= limit;
    if (!within) exceeded = true;
    // A fit with a declared band must also sit at its designed distance (a mis-sized bore).
    let distance: number | undefined;
    let mismatch = false;
    if (contact.kind === 'fit' && contact.gap !== undefined) {
      distance = partDistance(
        [a.geometry, b.geometry],
        0,
        1,
        { deltas: [identity, identity], relative: () => identity },
        contact.gap[1] + 0.01,
      );
      mismatch =
        distance < contact.gap[0] - FIT_TOLERANCE || distance > contact.gap[1] + FIT_TOLERANCE;
      if (mismatch) exceeded = true;
    }
    reports.push({
      parts: [nameA, nameB],
      status: !within
        ? 'exceeded'
        : mismatch
          ? 'mismatch'
          : pair === undefined
            ? 'apart'
            : 'within',
      depth,
      tolerance: limit,
      ...(distance === undefined ? {} : { distance, gap: contact.gap }),
    });
    if (within) {
      excused.push((x, y) => (a.set.has(x) && b.set.has(y)) || (a.set.has(y) && b.set.has(x)));
    }
  }
  if (reports.length > 0) {
    issues.push({
      code: 'designed-contact',
      severity: exceeded ? 'warn' : 'info',
      detail: { fits: reports },
    });
  }
  return excused;
}

/** A UV triangle below this fraction of the area its 3D size predicts has collapsed. */
const UV_COLLAPSE = 1e-3;

/**
 * UV facts on uv0 when the channel exists: faces with unset corners (export would
 * refuse them) and faces whose UV triangles collapse: UV area below UV_COLLAPSE of
 * the area the channel's own scale (UV area over 3D area) predicts, so a correctly
 * mapped face that is merely small in a normalized atlas is no defect. A triangle
 * already degenerate in 3D at the tolerance (corners closer than it, or an area of at
 * most its square, as face-degenerate measures faces) may map to a point.
 */
class UvValidation {
  private missing = 0;
  private areaUv = 0;
  private area3d = 0;
  private readonly triangles: { face: number; uv: number; doubled: number }[] = [];
  face(
    channel: CornerChannelView,
    tolerance: number,
    face: number,
    halves: readonly number[],
    points: readonly Tuple3[],
    tris: readonly number[] | undefined,
  ): void {
    const { values, set } = channel;
    if (halves.some((h) => set[h] === 0)) {
      this.missing++;
      return;
    }
    if (!tris) return;
    for (let i = 0; i < tris.length; i += 3) {
      const a = tris[i] as number,
        b = tris[i + 1] as number,
        c = tris[i + 2] as number;
      const u = (halves[a] as number) * 2,
        v = (halves[b] as number) * 2,
        w = (halves[c] as number) * 2;
      const x = values[u] as number,
        y = values[u + 1] as number;
      const uv =
        ((values[v] as number) - x) * ((values[w + 1] as number) - y) -
        ((values[v + 1] as number) - y) * ((values[w] as number) - x);
      const p = points[a] as Tuple3,
        q = points[b] as Tuple3,
        r = points[c] as Tuple3;
      const pq = sub(q, p),
        pr = sub(r, p);
      const doubled = length(cross(pq, pr));
      this.areaUv += Math.abs(uv);
      this.area3d += doubled;
      const t = tolerance;
      if (doubled / 2 <= t * t || length(pq) < t || length(sub(r, q)) < t || length(pr) < t)
        continue;
      this.triangles.push({ face, uv, doubled });
    }
  }

  finish(): Issue<ValidationCode>[] {
    const issues: Issue<ValidationCode>[] = [];
    const scale = this.area3d > 0 ? this.areaUv / this.area3d : 0;
    const faces: number[] = [];
    let count = 0,
      previous: number | undefined;
    for (const t of this.triangles) {
      if (Math.abs(t.uv) > UV_COLLAPSE * scale * t.doubled || previous === t.face) continue;
      previous = t.face;
      count++;
      if (faces.length < MAX_CONTACT_PAIRS) faces.push(t.face);
    }
    this.triangles.length = 0;
    if (this.missing > 0)
      issues.push({ code: 'uv-missing', severity: 'info', detail: { faces: this.missing } });
    if (count > 0)
      issues.push({ code: 'uv-degenerate', severity: 'warn', detail: { count, faces } });
    return issues;
  }
}

/**
 * Orientation facts. A closed component with negative volume is inverted unless it
 * is a cavity, that is enclosed by the rest of the mesh (winding number > 1/2). A
 * face pair whose open edges coincide in position and run the same direction is a
 * flipped patch: welded, the two faces would traverse their shared edge the same way.
 */
function checkOrientation(
  mesh: EditMesh,
  faces: readonly number[],
  issues: Issue<ValidationCode>[],
) {
  const components = regionGroups(mesh, faces, 'perIsland');
  const inverted: { faces: number; volume: number }[] = [];
  for (const component of components) {
    const isClosed = component.every((f) =>
      mesh.faceHalves(f).every((h) => (mesh.hFace[h ^ 1] as number) !== NONE),
    );
    if (!isClosed) continue;
    const volume = facesVolume(mesh, component);
    if (volume >= 0) continue;
    const inside = new Set(component);
    const others = faces.filter((f) => !inside.has(f));
    const probe = mesh.position(firstFaceVertex(mesh, component[0] as number));
    if (others.length > 0 && windingNumber(mesh, others, probe) > 0.5) continue;
    inverted.push({ faces: component.length, volume });
  }
  if (inverted.length > 0) {
    issues.push({
      code: 'mesh-inverted',
      severity: 'error',
      detail: {
        components: inverted.length,
        volume: inverted.reduce((s, c) => s + c.volume, 0),
        parts: inverted.slice(0, MAX_CONTACT_PAIRS),
      },
    });
  }
  // Open edges grouped by undirected position: exactly two running the same way is a
  // flipped patch; stacks with both directions (several double-sided pieces) are legal.
  const key = (v: number) => mesh.position(v).join(',');
  const shape = (f: number) => mesh.faceVertices(f).map(key).sort().join('|');
  const open = new Map<string, number[]>();
  for (const e of mesh.edges()) {
    for (const h of [e * 2, e * 2 + 1]) {
      if ((mesh.hFace[h] as number) !== NONE) continue;
      const a = key(mesh.hVert[h] as number);
      const b = key(mesh.hVert[h ^ 1] as number);
      const k = a < b ? `${a}|${b}` : `${b}|${a}`;
      const list = open.get(k) ?? [];
      list.push(h);
      open.set(k, list);
    }
  }
  const flipped: [number, number][] = [];
  for (const halves of open.values()) {
    if (halves.length !== 2) continue;
    const [h, g] = halves as [number, number];
    if (key(mesh.hVert[h] as number) !== key(mesh.hVert[g] as number)) continue;
    const pair: [number, number] = [mesh.hFace[h ^ 1] as number, mesh.hFace[g ^ 1] as number];
    // Coincident duplicates also run the same way; self-intersection reports them.
    if (shape(pair[0]) !== shape(pair[1])) flipped.push(pair);
  }
  if (flipped.length > 0) {
    issues.push({
      code: 'face-flipped',
      severity: 'warn',
      detail: {
        certainty: 'confirmed',
        edges: flipped.length,
        pairs: flipped.slice(0, MAX_CONTACT_PAIRS),
      },
    });
  }
}

/**
 * Open-boundary vertices that lie strictly inside another open edge: the faces meet
 * geometrically but not topologically, which leaves a crack in the render (T-junction).
 * The reach is relative (0.2 % of the edge, at least `tolerance`): on a curved seam the
 * T-vertex lies on the curve while the edge is its chord.
 */
function tJunctionVertices(mesh: EditMesh, tolerance: number): number[] {
  const edges: { a: number; b: number; lo: number; hi: number; reach: number }[] = [];
  const vertices = new Set<number>();
  for (const e of mesh.edges()) {
    if (!mesh.isBoundaryEdge(e)) continue;
    const [a, b] = mesh.edgeVertices(e);
    vertices.add(a);
    vertices.add(b);
    const pa = mesh.position(a);
    const pb = mesh.position(b);
    const reach = Math.max(tolerance, 0.002 * length(sub(pb, pa)));
    edges.push({
      a,
      b,
      lo: Math.min(pa[0], pb[0]) - reach,
      hi: Math.max(pa[0], pb[0]) + reach,
      reach,
    });
  }
  if (edges.length === 0) return [];
  edges.sort((x, y) => x.lo - y.lo);
  const maxReach = maxOf(edges.map((e) => e.reach));
  const found: number[] = [];
  for (const v of [...vertices].sort((x, y) => x - y)) {
    const p = mesh.position(v);
    for (const edge of edges) {
      if (edge.lo > p[0] + maxReach) break;
      if (edge.hi < p[0] || edge.lo > p[0] || edge.a === v || edge.b === v) continue;
      const pa = mesh.position(edge.a);
      const d = sub(mesh.position(edge.b), pa);
      const span = dot(d, d);
      const t = dot(sub(p, pa), d) / span;
      const len = Math.sqrt(span);
      if (t * len <= edge.reach || (1 - t) * len <= edge.reach) continue;
      const q = sub(p, [pa[0] + d[0] * t, pa[1] + d[1] * t, pa[2] + d[2] * t]);
      if (length(q) <= edge.reach) {
        found.push(v);
        break;
      }
    }
  }
  return found;
}

function checkSlivers(
  mesh: EditMesh,
  faces: readonly number[],
  { width, part }: { readonly width: number; readonly part?: string },
  issues: Issue<ValidationCode>[],
) {
  const fail = (detail: Record<string, unknown>) =>
    issues.push({ code: 'face-degenerate', severity: 'error', detail });
  if (!(Number.isFinite(width) && width > 0)) {
    fail({ reason: 'invalid-width', width });
    return;
  }
  const region = part === undefined ? faces : partFaces(mesh, faces, part);
  if (part !== undefined && region.length === 0) {
    fail({ reason: 'unknown-part', part });
    return;
  }
  const found = sliverFaces(mesh, region, width);
  if (found.length === 0) return;
  fail({
    reason: 'sliver',
    width,
    ...(part === undefined ? {} : { part }),
    count: found.length,
    faces: found.slice(0, MAX_CONTACT_PAIRS),
  });
}

function checkThickness(
  mesh: EditMesh,
  minThickness: number,
  tolerance: number,
  issues: Issue<ValidationCode>[],
) {
  const thin = [...faceThickness(mesh, minThickness, tolerance)].filter(
    ([, d]) => d < minThickness,
  );
  if (thin.length === 0) return;
  issues.push({
    code: 'thin-wall',
    severity: 'warn',
    detail: {
      minThickness,
      count: thin.length,
      thinnest: minOf(thin.map(([, d]) => d)),
      faces: thin.map(([f]) => f).slice(0, MAX_CONTACT_PAIRS),
    },
  });
}

/** uv0 triangles of different faces whose interiors overlap (exact 2D predicates). */
function checkUvOverlap(mesh: EditMesh, faces: readonly number[], issues: Issue<ValidationCode>[]) {
  if (!mesh.channels.has('uv0')) return;
  const pairs = uvOverlapPairs(mesh, faces);
  if (pairs.length > 0) {
    issues.push({
      code: 'uv-overlap',
      severity: 'warn',
      detail: { pairs: pairs.length, faces: pairs.slice(0, MAX_CONTACT_PAIRS) },
    });
  }
}

/** Islands outside the density budget, as one `texel-density` warning. */
function checkTexelDensity(
  mesh: EditMesh,
  budget: NonNullable<ValidateOptions['texelDensity']>,
  issues: Issue<ValidationCode>[],
): void {
  const tolerance = budget.tolerance ?? 0.2;
  const channel = budget.channel ?? 'uv0';
  const measured = measureUv(mesh, channel);
  if (!measured.ok) {
    issues.push({
      code: 'texel-density',
      severity: 'warn',
      detail: { check: 'missing-channel', channel, ...measured.error.detail },
    });
    return;
  }
  const firstFace = new Map<number, number>();
  for (const [f, island] of measured.value.faceIsland.entries()) {
    if (island !== NONE && !firstFace.has(island)) firstFace.set(island, f);
  }
  const parts = partList(budget.parts);
  if (parts !== undefined && !validParts(parts)) {
    issues.push({
      code: 'texel-density',
      severity: 'warn',
      detail: { check: 'bad-parts', parts: budget.parts },
    });
    return;
  }
  const owner = parts === undefined ? undefined : islandParts(mesh, measured.value, parts);
  const islands = measured.value.islands.map((x, island) => {
    const part = owner === undefined ? undefined : (owner.part[island] as number);
    const multiplier = parts === undefined || part === undefined ? 1 : (parts[part]?.[1] ?? 1);
    return {
      island,
      face: firstFace.get(island) as number,
      faces: x.faces,
      part,
      target: budget.target * multiplier,
      density: x.area3d > 0 ? budget.resolution * Math.sqrt(x.areaUv / x.area3d) : 0,
    };
  });
  const off = (x: { density: number; target: number }) => Math.abs(x.density / x.target - 1);
  const outside = islands.filter((x) => off(x) > tolerance);
  if (outside.length === 0) return;
  const densities = islands.map((x) => x.density);
  const rows =
    parts === undefined
      ? {}
      : {
          byPart: [...parts.map(([tag]) => tag), null].flatMap((tag, k) => {
            const mine = islands.filter((x) => x.part === k);
            if (mine.length === 0) return [];
            const own = mine.map((x) => x.density);
            return [
              {
                part: tag,
                target: (mine[0] as { target: number }).target,
                islands: mine.length,
                outside: mine.filter((x) => off(x) > tolerance).length,
                min: minOf(own),
                max: maxOf(own),
              },
            ];
          }),
        };
  issues.push({
    code: 'texel-density',
    severity: 'warn',
    detail: {
      target: budget.target,
      tolerance,
      min: minOf(densities),
      max: maxOf(densities),
      islands: islands.length,
      outside: outside.length,
      ...rows,
      worst: [...outside]
        .sort((a, b) => off(b) - off(a))
        .slice(0, MAX_CONTACT_PAIRS)
        .map(({ island, face, faces, density }) => ({ island, face, faces, density })),
    },
  });
}
