import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustCoverageReferenceOptions,
  type RustEditMesh,
  rustMeshWatertight,
} from '@forgeax/modeling-kernel';
import {
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { checkSnapshotOperand } from './fxem';
import { length, sub, type Tuple3 } from './geom';
import type { EditMesh } from './mesh';
import { kernelErrorToModelingError, syncTsToRust } from './mesh-store-rust';
import type { Model } from './model';
import type { Issue } from './report';
import type { DtsRow } from './shut-lines';
import type { DesignedBoundary } from './watertight';

/**
 * The design surface the skin must cover (`watertight.reference`): a model or FXEM snapshot,
 * every face. Its samples farther than `tolerance` from every skin face are uncovered unless
 * a designed boundary excuses them (see `CoverageReport.excluded`).
 */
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
export interface CoverageEdge {
  readonly from: Tuple3;
  readonly to: Tuple3;
  readonly face: number;
  readonly designed: DesignedBoundary | undefined;
  readonly row: DtsRow | undefined;
  readonly chain: number;
}

const SPACING = 0.01;
/** Over-tolerance samples this many spacings apart join one region. */
const LINK = 1.5;
const NEIGHBORS = [0, -1, 1] as const;
const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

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

/**
 * Reference coverage of the skin (`checkWatertight` with `reference`): uncovered regions are
 * `mesh-open` errors (`check: 'uncovered'`), regions wholly inside exclusion bands infos.
 * Delegated to the Rust modeling kernel (`rustMeshWatertight`).
 */
export function checkCoverage(
  mesh: EditMesh,
  _skin: readonly number[],
  _partOf: ReadonlyMap<number, string>,
  _edges: readonly CoverageEdge[],
  _chains: readonly { readonly bounds: readonly [Tuple3, Tuple3] }[],
  radius: number,
  reference: CoverageReference,
): Result<{ report: CoverageReport; issues: Issue<'mesh-open'>[] }, ModelingError> {
  const ref = resolveWatertightReference(reference);
  if (!ref.ok) return ref;
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const res = rustMeshWatertight(
      store.rustMesh,
      [],
      { radius, reference: ref.value.options },
      ref.value.surface,
    );
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) {
      const payload = res.value.error;
      const code: ModelingErrorCode = VALID_ERROR_CODES.has(payload.code)
        ? (payload.code as ModelingErrorCode)
        : 'model-internal';
      return err(
        modelingError(
          code,
          payload.expected || payload.message || 'watertight coverage check succeeded',
          payload.detail,
          payload.hint ?? undefined,
        ),
      );
    }
    const { report, issues } = res.value.value;
    const coverageIssues = issues.filter(
      (i) => i.code === 'mesh-open' && i.detail.check === 'uncovered',
    ) as Issue<'mesh-open'>[];
    return ok({
      report: report.coverage as CoverageReport,
      issues: coverageIssues,
    });
  } finally {
    store.dispose();
  }
}

/** @internal Over-tolerance samples linked within LINK spacings, largest area first. */
export function coverageRegions(
  samples: readonly Tuple3[],
  distance: Float64Array,
  weight: Float64Array,
  excluded: Int32Array,
  tolerance: number,
  spacing: number,
): number[][] {
  const over: number[] = [];
  for (let i = 0; i < samples.length; i++) if ((distance[i] as number) > tolerance) over.push(i);
  const parent = new Int32Array(over.length).map((_, k) => k);
  const find = (k: number): number => {
    while (parent[k] !== k) {
      parent[k] = parent[parent[k] as number] as number;
      k = parent[k] as number;
    }
    return k;
  };
  const link = LINK * spacing;
  const cells = new Map<string, number[][]>();
  const cellOf = (p: Tuple3) => p.map((x) => Math.floor(x / link)) as Tuple3;
  for (const [k, i] of over.entries()) {
    const p = samples[i] as Tuple3;
    const c = cellOf(p);
    let root = k;
    for (const dx of NEIGHBORS)
      for (const dy of NEIGHBORS)
        for (const dz of NEIGHBORS)
          for (const members of cells.get(`${c[0] + dx},${c[1] + dy},${c[2] + dz}`) ?? []) {
            const other = find(members[0] as number);
            if (root === other) continue;
            for (const m of members) {
              if (!(length(sub(samples[over[m] as number] as Tuple3, p)) <= link)) continue;
              const previous = root;
              root = Math.min(root, other);
              parent[Math.max(previous, other)] = root;
              break;
            }
          }
    const key = `${c[0]},${c[1]},${c[2]}`;
    const bucket = cells.get(key) ?? [];
    // Every list is already connected, so one new edge joins all its members.
    const members = bucket.find((list) => find(list[0] as number) === root);
    if (members === undefined) bucket.push([k]);
    else members.push(k);
    cells.set(key, bucket);
  }
  const groups = new Map<number, number[]>();
  for (const [k, i] of over.entries()) {
    const r = find(k);
    const g = groups.get(r);
    if (g === undefined) groups.set(r, [i]);
    else g.push(i);
  }
  const size = (g: readonly number[]) => g.reduce((s, i) => s + (weight[i] as number), 0);
  const open = (g: readonly number[]) => g.some((i) => (excluded[i] as number) < 0);
  return [...groups.values()].sort(
    (a, b) =>
      Number(open(b)) - Number(open(a)) || size(b) - size(a) || (a[0] as number) - (b[0] as number),
  );
}
