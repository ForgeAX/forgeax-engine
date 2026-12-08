import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustAnalysisErrorPayload,
  type RustWatertightOptions,
  rustMeshWatertight,
} from '@forgeax/modeling-kernel';
import {
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import { type EditMesh, NONE } from './mesh';
import {
  kernelErrorToModelingError,
  type MeshSelectionMapping,
  type RustEditMeshStore,
  resolveAuthorSelector,
  syncTsToRust,
} from './mesh-store-rust';
import type { Issue } from './report';
import type { EdgeSelector } from './selectors';
import type { DtsRow } from './shut-lines';
import {
  type CoverageReference,
  type CoverageReport,
  resolveWatertightReference,
} from './watertight-coverage';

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

/**
 * Free-edge chains per part with their gaps and classification, and the T-junction
 * vertices attributed to their parts (`validate({ watertight })`). Delegated to the Rust
 * modeling kernel (`rustMeshWatertight`).
 */
export function checkWatertight(
  mesh: EditMesh,
  tolerance: number,
  options: WatertightOptions,
  shutLines: { readonly table: readonly DtsRow[]; readonly reach?: number } | undefined,
  tJunctions: readonly number[],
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
  let openOrig: number[] = [];
  if (options.open !== undefined) {
    const ids = options.open.resolve(mesh);
    if (!ids.ok) return err(ids.error);
    openOrig = ids.value;
  }
  const ref =
    options.reference === undefined ? undefined : resolveWatertightReference(options.reference);
  if (ref !== undefined && !ref.ok) return err(ref.error);

  const vertMapping: MeshSelectionMapping = { domain: 'vert', ids: [] };
  const synced = syncTsToRust(mesh, vertMapping);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const openRust: number[] = [];
    for (const e of openOrig) {
      const [va, vb] = mesh.edgeVertices(e);
      const rva = vertMapping.ids[va];
      const rvb = vertMapping.ids[vb];
      if (rva === undefined || rvb === undefined) continue;
      const h = store.findHalf(rva, rvb);
      if (h !== NONE) openRust.push(h >> 1);
    }

    const mappedTJunctions: number[] = [];
    const reverseVert = new Map<number, number>();
    for (let origV = 0; origV < vertMapping.ids.length; origV++) {
      const rv = vertMapping.ids[origV];
      if (rv !== undefined) reverseVert.set(rv, origV);
    }
    for (const v of tJunctions) {
      const rv = vertMapping.ids[v];
      if (rv !== undefined) mappedTJunctions.push(rv);
    }

    const table = shutLines?.table ?? options.table;
    const rustOptions: RustWatertightOptions = {
      tolerance,
      radius,
      ...(shutLines?.reach === undefined ? {} : { shutReach: shutLines.reach }),
      ...(table === undefined ? {} : { table }),
      tJunctions: mappedTJunctions,
      ...(ref === undefined ? {} : { reference: ref.value.options }),
    };

    const res = rustMeshWatertight(store.rustMesh, openRust, rustOptions, ref?.value.surface);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));

    const raw = res.value.value;
    const issues = (raw.issues as Issue<'mesh-open' | 't-junction'>[]).map((issue) => {
      if (issue.code !== 't-junction' || !Array.isArray(issue.detail.vertices)) return issue;
      const remapped = (issue.detail.vertices as number[]).map((rv) => reverseVert.get(rv) ?? rv);
      return { ...issue, detail: { ...issue.detail, vertices: remapped } };
    });
    return ok({
      report: raw.report as WatertightReport,
      issues,
    });
  } finally {
    store.dispose();
  }
}
