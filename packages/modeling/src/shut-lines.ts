import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustAnalysisErrorPayload,
  type RustEditMesh,
  type RustPreResolvedBreak,
  type RustTriBvhVisibilityBatchResult,
  type RustTriBvhVisibilityQuery,
  rustMeshShutLines,
} from '@forgeax/modeling-kernel/poly';
import { drawingBaseView, drawingViewFrame, type ResolvedDrawing } from './drawing';
import {
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import type { EditMesh, PartRole } from './mesh';
import { kernelErrorToModelingError, syncTsToRust } from './mesh-store-rust';

/**
 * Shut-line gauge: every seam of a dimensional technical
 * specification row is measured between two panels (face tags) along their outer edges.
 * The gap is taken on the theoretical line: each panel's skin line is the tangent of its skin
 * (its faces other than edge treatment, `FACE_EDGE_ROUND`) at the skin's last point before the
 * edge, extended to that panel's own edge wall, so edge rounds and chamfers do not change it
 * and a skin rolling tightly right past its edge is followed. The visual gap is measured where
 * each section leaves its skin line (edge rounds widen it). Flush is the larger of the step
 * between the two skin lines in their bisector frame and a lip standing proud of its skin line;
 * parallelism is the spread of the gap along the line; symmetry compares a row with its
 * mirrored row; coverage is the share of the line's stations that could be measured.
 */
export type ShutLineZone = 'A' | 'B' | 'C';

/**
 * Limits of a seam (meters): gap band, largest flush step, parallelism and symmetry deltas,
 * and the largest visual gap.
 */
export interface ShutLineLimits {
  readonly gap: readonly [number, number];
  readonly flush: number;
  readonly parallelism: number;
  readonly symmetry: number;
  readonly visualGap: number;
}

/**
 * Zones (nominal gap 3.5 mm): A visible upper and side panels, B bumpers,
 * intakes, lamps and arch lips, C the underside. The visual gap limit is the gap band's top
 * plus two of the zone's largest edge radii (R2 edge R: A 1.2, B 1.5, C 0.5 mm).
 */
export const DTS_ZONES: Readonly<Record<ShutLineZone, ShutLineLimits>> = {
  A: {
    gap: [0.00325, 0.00375],
    flush: 0.0003,
    parallelism: 0.0003,
    symmetry: 0.0003,
    visualGap: 0.00615,
  },
  B: {
    gap: [0.0031, 0.0039],
    flush: 0.0005,
    parallelism: 0.0005,
    symmetry: 0.0005,
    visualGap: 0.0069,
  },
  C: {
    gap: [0.003, 0.004],
    flush: 0.001,
    parallelism: 0.001,
    symmetry: Number.POSITIVE_INFINITY,
    visualGap: 0.005,
  },
};

/** One DTS row: a seam between two panels, named by their face tags. */
export interface DtsRow {
  readonly id: string;
  readonly parts: readonly [string, string];
  /** Default 'A'. */
  readonly zone?: ShutLineZone;
  /** Tighter limits than the zone's (each value inside the zone default). */
  readonly limits?: Partial<ShutLineLimits>;
  /**
   * The row of the mirrored seam (left/right pair), which names this row back: symmetry
   * compares their mean gaps.
   */
  readonly mirror?: string;
  /**
   * The drawn panel break this seam realises: a `break` curve of an attached drawing. The
   * seam's centre line, seen in that view, must lie on it within its tolerance over the span
   * both share, covering at least LINE_COVERAGE of it (inside its `inset`).
   */
  readonly break?: { readonly drawing: string; readonly item: string };
  /**
   * An accepted deviation: a check that fails the row's limits but stays inside these
   * explicitly looser bounds is excepted rather than failed (coverage, unmeasured and break
   * cannot be excepted).
   */
  readonly exception?: ShutLineException;
  /**
   * A clearance item instead of a gap band: a designed separation (a tyre in its arch) whose
   * smallest distance between the two parts' faces must be at least `min` (meters). Its checks
   * are `clearance` and `unmeasured` (no face of a part, or none within max(reach, 2 x min));
   * it takes no `limits`, `exception` or `mirror`.
   */
  readonly clearance?: { readonly min: number };
}

/** Looser bounds accepted for a row, with the reason and the ISO date (yyyy-mm-dd) of the decision. */
export interface ShutLineException {
  readonly limits: Partial<ShutLineLimits>;
  readonly reason: string;
  readonly date: string;
}

export interface ShutLineOptions {
  readonly table: readonly DtsRow[];
  /** Station spacing along the edges, m (default 0.01). */
  readonly step?: number;
  /** Largest distance between the two panels' edges at a station, m (default 0.012). */
  readonly reach?: number;
  /**
   * Length at each end of a seam left out of the parallelism and the coverage (three-panel
   * corners), m (default 0.01).
   */
  readonly ends?: number;
}

export type ShutLineCheck =
  | 'unmeasured'
  | 'clearance'
  | 'gap'
  | 'flush'
  | 'parallelism'
  | 'symmetry'
  | 'break'
  | 'coverage'
  | 'visual-gap';

export interface ShutLineStats {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p10: number;
  readonly median: number;
  readonly p90: number;
}

export interface ShutLineUncovered {
  /** The first out-of-reach station of the stretch. */
  readonly from: Tuple3;
  /** The last out-of-reach station of the stretch. */
  readonly to: Tuple3;
  /** Gap between the measured stations (or chain ends) that bound the stretch, m. */
  readonly length: number;
}

export interface ShutLineRow {
  readonly id: string;
  readonly parts: readonly [string, string];
  readonly zone: ShutLineZone;
  readonly limits: ShutLineLimits;
  /** Stations measured (both panels' edges). */
  readonly samples: number;
  /** Stations of the line, away from its ends, that could not be measured. */
  readonly skipped: number;
  /** Measured share of the line's stations away from its ends. */
  readonly coverage: number;
  /** Arc length of the declared chains (each chain whole, end to end), m. */
  readonly declaredLength?: number;
  /** `declaredLength` less the uncovered stretches, m. */
  readonly measuredLength?: number;
  /** Declared stretches whose stations are out of reach. */
  readonly uncovered?: readonly ShutLineUncovered[];
  /** Gap on the theoretical line along the two skin lines' mean direction, m. */
  readonly gap?: ShutLineStats;
  /** Gap between the points where sections first fall 0.1 mm below their skin lines, m. */
  readonly visualGap?: ShutLineStats;
  /** Largest flush step, m. */
  readonly flush?: number;
  /** Gap max - min away from the ends, m. */
  readonly parallelism?: number;
  /** |mean gap - mirrored row's mean gap|, m. */
  readonly symmetryDelta?: number;
  /** Station with the gap farthest from its band. */
  readonly worst?: { readonly at: Tuple3; readonly gap: number; readonly flush: number };
  /** The seam centre line against its drawn break (rows with `break`), m and share. */
  readonly break?: { readonly max: number; readonly back: number; readonly coverage: number };
  /** Checks that fail the limits and are not excepted. */
  readonly failures: readonly ShutLineCheck[];
  /** Checks that fail the limits but pass the row's exception. */
  readonly excepted: readonly ShutLineCheck[];
  readonly exception?: ShutLineException;
  /** A clearance row's smallest distance between the parts and where it is (a vertex of either). */
  readonly clearance?: { readonly min: number; readonly distance: number; readonly at: Tuple3 };
  readonly status: ShutLineStatus;
}

/** 'fail' with any non-excepted failure, 'excepted' when every deviation is excepted. */
export type ShutLineStatus = 'pass' | 'fail' | 'excepted' | 'unmeasured';

export interface ShutLineReport {
  readonly rows: readonly ShutLineRow[];
  /** No row fails or is unmeasured (excepted rows pass; a stricter gate checks counts.excepted). */
  readonly pass: boolean;
  readonly counts: Readonly<Record<ShutLineStatus, number>>;
}

const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

/** The check each limit bounds. */
const LIMIT_CHECK = {
  gap: 'gap',
  flush: 'flush',
  parallelism: 'parallelism',
  symmetry: 'symmetry',
  visualGap: 'visual-gap',
} as const satisfies Record<keyof ShutLineLimits, ShutLineCheck>;

/** The checks a set of limits bounds. */
export function shutLineChecks(limits: Partial<ShutLineLimits>): ShutLineCheck[] {
  return (Object.keys(LIMIT_CHECK) as (keyof ShutLineLimits)[]).flatMap((key) =>
    limits[key] === undefined ? [] : [LIMIT_CHECK[key]],
  );
}

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function domainErrorToModelingError(payload: RustAnalysisErrorPayload): ModelingError {
  const code: ModelingErrorCode = VALID_ERROR_CODES.has(payload.code)
    ? (payload.code as ModelingErrorCode)
    : 'model-internal';
  return modelingError(
    code,
    payload.expected || payload.message || 'shut-lines measurement succeeded',
    payload.detail,
    payload.hint ?? undefined,
  );
}

function prepareShutLineInputs(
  options: ShutLineOptions,
  drawings: readonly ResolvedDrawing[],
): Result<readonly RustPreResolvedBreak[], ModelingError> {
  const table: readonly DtsRow[] = Array.isArray(options?.table) ? options.table : [];
  if (table.length === 0) return err(invalid('a seam table has at least one row'));

  const breaks: RustPreResolvedBreak[] = [];
  for (const row of table) {
    if (row?.break === undefined) continue;
    const d = drawings.find((x) => x.name === row.break?.drawing);
    const item = d?.items.find((i) => i.id === row.break?.item);
    const view = d?.views.find((v) => v.id === item?.view);
    const line = d?.curves.find((c) => c.id === row.break?.item)?.points;
    if (
      item?.kind !== 'curve' ||
      item.role !== 'break' ||
      view === undefined ||
      line === undefined
    ) {
      return err(
        invalid('a row break names a break curve of an attached drawing', {
          row: row.id,
          break: row.break,
        }),
      );
    }
    const base = drawingBaseView(view, d?.views ?? []);
    const { frame } = drawingViewFrame(base);
    breaks.push({
      id: row.id,
      viewFrame: {
        origin: [0, 0, 0],
        right: frame.right,
        up: frame.up,
        forward: frame.toward,
      },
      polyline2d: line,
      inset: item.inset ?? 0,
      tolerance: item.tolerance ?? 0.002,
    });
  }

  const step = options.step ?? 0.01;
  const reach = options.reach ?? 0.012;
  const ends = options.ends ?? 0.01;
  for (const [name, value] of [
    ['step', step],
    ['reach', reach],
  ] as const) {
    if (!(Number.isFinite(value) && value > 0)) {
      return err(invalid(`${name} is a positive number of meters`, { [name]: value }));
    }
  }
  if (!(Number.isFinite(ends) && ends >= 0)) {
    return err(invalid('ends is a number of meters >= 0', { ends }));
  }

  for (const row of table) {
    if (row !== null && typeof row === 'object') {
      if (row.limits === null) {
        const zone = row.zone ?? 'A';
        return err(
          invalid('limits is an object', {
            id: row.id,
            zone,
            limits: row.limits,
            zoneLimits: zone in DTS_ZONES ? DTS_ZONES[zone] : undefined,
          }),
        );
      }
      if (row.exception === null) {
        return err(invalid('exception is an object', { id: row.id, exception: row.exception }));
      }
      if (row.clearance === null) {
        return err(invalid('clearance.min is a positive number of meters', { id: row.id }));
      }
    }
  }

  return ok(breaks);
}

/** @internal Measure DTS shut-lines directly on a live `RustEditMesh` handle. */
export function measureShutLinesOnRustMesh(
  rustMesh: RustEditMesh,
  options: ShutLineOptions,
  drawings: readonly ResolvedDrawing[] = [],
): Result<ShutLineReport, ModelingError> {
  const prepared = prepareShutLineInputs(options, drawings);
  if (!prepared.ok) return prepared;

  const res = rustMeshShutLines(rustMesh, options, prepared.value);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));

  const raw = res.value.value;
  const rows: ShutLineRow[] = raw.rows.map((row) => {
    const { seamPoints: _seamPoints, ...rest } = row;
    return rest as ShutLineRow;
  });
  return ok({
    rows,
    pass: raw.pass,
    counts: raw.counts,
  });
}

export function measureShutLines(
  mesh: EditMesh,
  options: ShutLineOptions,
  drawings: readonly ResolvedDrawing[] = [],
): Result<ShutLineReport, ModelingError> {
  const prepared = prepareShutLineInputs(options, drawings);
  if (!prepared.ok) return prepared;

  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const res = rustMeshShutLines(store.rustMesh, options, prepared.value);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));

    const raw = res.value.value;
    const rows: ShutLineRow[] = raw.rows.map((row) => {
      const { seamPoints: _seamPoints, ...rest } = row;
      return rest as ShutLineRow;
    });
    return ok({
      rows,
      pass: raw.pass,
      counts: raw.counts,
    });
  } finally {
    store.dispose();
  }
}

export interface VisibilityOptions {
  /** Viewpoints on a Fibonacci sphere around the bounding box (default 96). */
  readonly views?: number;
  /** Roles that block sight (default form and detail: a tool is never part of the asset). */
  readonly occluders?: readonly PartRole[];
  /** Sample points per face: the centroid, or the centroid and three points toward its corners (default 1). */
  readonly samples?: 1 | 4;
  /** Exposure under which a part counts as hidden (default 0.02). */
  readonly minVisible?: number;
}

export const VISIBILITY_FINDINGS = ['detail-seen', 'tool-seen', 'form-hidden'] as const;
export type VisibilityFindingCode = (typeof VISIBILITY_FINDINGS)[number];

export interface PartVisibility {
  readonly part: number;
  readonly role: PartRole;
  readonly faces: number;
  readonly area: number;
  /** Area-weighted share of the viewpoints facing a face that see it (0 hidden, 1 fully exposed). */
  readonly visible: number;
  /** Viewpoints that see any face of the part. */
  readonly views: number;
  readonly tags: readonly string[];
}

export interface VisibilityFinding {
  readonly code: VisibilityFindingCode;
  readonly part: number;
  readonly role: PartRole;
  readonly visible: number;
  readonly faces: readonly number[];
  readonly hint: string;
}

export interface VisibilityAudit {
  readonly views: number;
  readonly parts: readonly PartVisibility[];
  readonly findings: readonly VisibilityFinding[];
  readonly byRole: Readonly<Record<PartRole, { parts: number; area: number; visibleArea: number }>>;
}

export interface VisibilitySceneSampler {
  (
    point: Tuple3,
    face: number,
    normal: Tuple3,
    exposure: { facing: number; seen: number },
    seenViews?: Uint8Array,
    otherFace?: number,
    otherNormal?: Tuple3,
  ): void;
  /** Vectorized batch visibility query over all eyes in a single Rust FFI call. */
  sampleBatch(
    queries: readonly RustTriBvhVisibilityQuery[],
    recordSeen?: boolean,
  ): RustTriBvhVisibilityBatchResult;
  /** Release the underlying Rust BVH handle early (also freed on GC). */
  dispose(): void;
}

export const DEFAULT_VIEWS = 96;
export const MAX_VIEWS = 4096;
