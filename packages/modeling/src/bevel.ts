import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustBevelFullReport,
  type RustFullOpError,
  rustExtBevelFull,
} from '@forgeax/modeling-kernel/poly';
import { maxOf } from './arrays';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  resolveAuthorSelector,
} from './mesh-store-rust';
import {
  type Attribution,
  type OpDiagnostic,
  type RoleCounts,
  requirePositive,
  requireSegments,
} from './ops';
import type { EdgeSelector } from './selectors';

export interface BevelOptions {
  /**
   * Distance of the new edges from the bevelled edge, measured in each adjacent face; or
   * per-edge widths: each selected edge takes the width of the first entry whose edges
   * contain it, and selected edges no entry contains stay unbevelled.
   */
  readonly width: number | readonly { readonly edges: EdgeSelector; readonly width: number }[];
  /** 1 = flat chamfer; more = a round profile tangent to both faces. */
  readonly segments: number;
}

const MAX_SEGMENTS = 64;

/**
 * @internal Resolve a per-edge `width` list over the selected edges directly on a `RustEditMeshStore`.
 */
export function resolveWidthsOnRustStore(
  store: RustEditMeshStore,
  selected: readonly number[],
  entries: Exclude<BevelOptions['width'], number>,
): Result<
  {
    readonly edges: number[];
    readonly widest: number;
    readonly perEdge: Map<number, { width: number }>;
  },
  ModelingError
> {
  if (entries.length === 0) {
    return err(
      modelingError('model-invalid-argument', 'width lists at least one { edges, width } entry', {
        entries: 0,
      }),
    );
  }
  const candidates = new Set(selected);
  const perEdge = new Map<number, { width: number }>();
  for (const [entry, { edges, width }] of entries.entries()) {
    const positive = requirePositive(`width[${entry}].width`, width);
    if (!positive.ok) return positive;
    const ids = resolveAuthorSelector(store, edges);
    if (!ids.ok) return ids;
    const inside = ids.value.filter((e) => candidates.has(e));
    if (inside.length === 0) {
      return err(
        modelingError(
          'model-selection-empty',
          `width[${entry}].edges matches at least one selected edge`,
          { entry, selector: edges.description, matched: ids.value.length },
          'the call selection is the candidate set; widen it or fix the entry selector',
        ),
      );
    }
    for (const e of inside) if (!perEdge.has(e)) perEdge.set(e, { width });
  }
  const edges = [...perEdge.keys()].sort((a, b) => a - b);
  return ok({
    edges,
    widest: maxOf(edges.map((e) => (perEdge.get(e) as { width: number }).width)),
    perEdge,
  });
}

export function fullOpErrorToModelingError(error: RustFullOpError): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

export function emitBevelDiagnostics(
  report: RustBevelFullReport,
  diagnostics: OpDiagnostic[],
): void {
  if (report.clampedCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${report.clampedCount} of ${report.totalEdges} bevelled edge(s) were clamped below width ${report.requested} (smallest ${report.minWidth}) so no face inverts, folds or crosses`,
      detail: {
        requested: report.requested,
        clamped: report.clampedCount,
        minWidth: report.minWidth,
        edges: report.clampedEdges,
      },
    });
  }
  if (report.crossingTotal > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `the bevel self-intersects: ${report.crossingTotal} face pair(s) cross (partial result); inspect detail.points`,
      detail: {
        certainty: 'confirmed',
        total: report.crossingTotal,
        pairs: report.crossingPairs,
        points: report.crossingPoints,
      },
    });
  }
  if (report.planarizedFaces > 0) {
    diagnostics.push({
      severity: 'info',
      message: `${report.planarizedFaces} non-planar bevel face(s) were split into triangles`,
      detail: { faces: report.planarizedFaces },
    });
  }
  if (report.channels.length > 0) {
    diagnostics.push({
      severity: 'info',
      message: 'bevel and corner faces have no corner values (UVs); project them again',
      detail: { channels: [...report.channels] },
    });
  }
}

/** Run full-contract bevel directly on a `RustEditMeshStore`. */
export function bevelOnRustStore(
  store: RustEditMeshStore,
  selected: readonly number[],
  options: Omit<BevelOptions, 'width'> & { readonly width: number },
  attribution: Attribution,
  material: number | undefined,
  tolerance: number,
  diagnostics: OpDiagnostic[],
  perEdge?: ReadonlyMap<number, { readonly width: number; readonly role?: string }>,
): Result<{ readonly counts: RoleCounts; readonly report: RustBevelFullReport }, ModelingError> {
  const widthOk = requirePositive('width', options.width);
  if (!widthOk.ok) return widthOk;
  const segOk = requireSegments('segments', options.segments, 1);
  if (!segOk.ok) return segOk;
  if (options.segments > MAX_SEGMENTS) {
    return err(
      modelingError('model-invalid-argument', `segments is at most ${MAX_SEGMENTS}`, {
        segments: options.segments,
      }),
    );
  }
  if (attribution.label !== 0) {
    store.internRole('bevel');
    store.internRole('corner');
    if (perEdge !== undefined) {
      for (const entry of perEdge.values()) {
        if (entry.role !== undefined && entry.role.length > 0) {
          store.internRole(entry.role);
        }
      }
    }
  }
  const perEdgeList =
    perEdge === undefined
      ? undefined
      : [...perEdge.entries()].map(([edge, entry]) => ({
          edge,
          width: entry.width,
          ...(entry.role === undefined ? {} : { role: entry.role }),
        }));
  const res = rustExtBevelFull(store.rustMesh, selected, {
    width: options.width,
    segments: options.segments,
    ...(material === undefined ? {} : { material }),
    tolerance,
    label: attribution.label,
    tag: attribution.tag,
    ...(perEdgeList === undefined ? {} : { perEdge: perEdgeList }),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  emitBevelDiagnostics(res.value.report, diagnostics);
  return ok({ counts: { ...res.value.report.counts }, report: res.value.report });
}
