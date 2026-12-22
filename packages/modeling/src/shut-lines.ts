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
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';

/**
 * Pure geometric seam specification between two panels (named by face tags).
 * Project-specific zone tolerances, pass/fail limits and exceptions live in
 * project code rather than the general modeling library.
 */
export interface SeamPair {
  readonly id: string;
  readonly parts: readonly [string, string];
  /** Optional mirrored seam ID whose mean gap is compared for geometric symmetryDelta. */
  readonly mirror?: string;
  /** Optional drawn break curve reference (`drawing` + `item`) for geometric curve deviation. */
  readonly break?: { readonly drawing: string; readonly item: string };
  /** Measure minimum part-to-part separation instead of theoretical skin-line gap/flush. */
  readonly clearance?: boolean | { readonly min?: number };
}

/** Designed boundary pair used by watertightness checks. */
export interface DesignedSeamPair {
  readonly id: string;
  readonly parts: readonly [string, string];
  readonly zone?: 'A' | 'B' | 'C';
  readonly maxVisualGap?: number;
  readonly limits?: { readonly gap?: readonly [number, number]; readonly visualGap?: number };
  readonly exception?: {
    readonly limits: { readonly gap?: readonly [number, number]; readonly visualGap?: number };
    readonly reason: string;
    readonly date: string;
  };
  readonly clearance?: { readonly min: number };
}

export interface ShutLineMeasureOptions {
  readonly table: readonly SeamPair[];
  /** Station spacing along the edges in meters (default 0.01). */
  readonly step?: number;
  /** Maximum reach between the two panels' edges at a station in meters (default 0.012). */
  readonly reach?: number;
  /** Length at each seam end excluded from parallelism and coverage in meters (default 0.01). */
  readonly ends?: number;
  /** Optional resolved drawings when any seam specifies `break`. */
  readonly drawings?: readonly ResolvedDrawing[];
}

export interface ShutLineStats {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p10: number;
  readonly median: number;
  readonly p90: number;
}

export interface ShutLineUncovered {
  readonly from: Tuple3;
  readonly to: Tuple3;
  readonly length: number;
}

export type UnmeasuredSeamReason = 'missing-part' | 'no-stations';

export interface ShutLineMeasurementRow {
  readonly id: string;
  readonly parts: readonly [string, string];
  readonly measured: boolean;
  readonly unmeasuredReason?: UnmeasuredSeamReason;
  readonly samples: number;
  readonly skipped: number;
  readonly coverage: number;
  readonly declaredLength?: number;
  readonly measuredLength?: number;
  readonly uncovered?: readonly ShutLineUncovered[];
  readonly gap?: ShutLineStats;
  readonly visualGap?: ShutLineStats;
  readonly flush?: number;
  readonly parallelism?: number;
  readonly symmetryDelta?: number;
  readonly worst?: { readonly at: Tuple3; readonly gap: number; readonly flush: number };
  readonly break?: { readonly max: number; readonly back: number; readonly coverage: number };
  readonly clearance?: { readonly distance: number; readonly at: Tuple3 };
}

export interface ShutLineMeasurementReport {
  readonly rows: readonly ShutLineMeasurementRow[];
}

export interface ShutLineMeshSource {
  readonly poisoned?: ModelingError | undefined;
  /** @internal */
  _liveRustStore?(): RustEditMeshStore | undefined;
  /** @internal */
  _liveRustMesh?(): RustEditMesh | undefined;
  diagnostics?(): { readonly drawings: readonly ResolvedDrawing[] };
}

const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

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

function prepareSeamRow(
  row: SeamPair,
  drawings: readonly ResolvedDrawing[],
  breaks: RustPreResolvedBreak[],
): Result<Record<string, unknown>, ModelingError> {
  if (row === null || typeof row !== 'object') {
    return err(invalid('each seam row is an object'));
  }
  if (row.clearance === null) {
    return err(invalid('clearance is a boolean or { min }', { id: row.id }));
  }
  if (row.break !== undefined) {
    const resolved = resolveBreak(row, drawings);
    if (!resolved.ok) return resolved;
    breaks.push(resolved.value);
  }
  const isClearance =
    row.clearance === true || (typeof row.clearance === 'object' && row.clearance !== undefined);
  const minClearance =
    typeof row.clearance === 'object' && row.clearance !== undefined
      ? (row.clearance.min ?? 1e-6)
      : 1e-6;
  if (isClearance && !(Number.isFinite(minClearance) && minClearance > 0)) {
    return err(invalid('clearance.min is a positive number of meters', { id: row.id }));
  }
  return ok({
    id: row.id,
    parts: row.parts,
    ...(row.mirror === undefined ? {} : { mirror: row.mirror }),
    ...(row.break === undefined ? {} : { break: row.break }),
    ...(isClearance ? { clearance: { min: minClearance } } : {}),
  });
}

function resolveBreak(
  row: SeamPair,
  drawings: readonly ResolvedDrawing[],
): Result<RustPreResolvedBreak, ModelingError> {
  const d = drawings.find((x) => x.name === row.break?.drawing);
  const item = d?.items.find((i) => i.id === row.break?.item);
  const view = d?.views.find((v) => v.id === item?.view);
  const line = d?.curves.find((c) => c.id === row.break?.item)?.points;
  if (item?.kind !== 'curve' || item.role !== 'break' || view === undefined || line === undefined) {
    return err(
      invalid('a row break names a break curve of an attached drawing', {
        row: row.id,
        break: row.break,
      }),
    );
  }
  const base = drawingBaseView(view, d?.views ?? []);
  const { frame } = drawingViewFrame(base);
  return ok({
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

function prepareSeamMeasurementInputs(
  options: ShutLineMeasureOptions,
  drawings: readonly ResolvedDrawing[],
): Result<
  {
    readonly rustOptions: {
      readonly table: readonly Record<string, unknown>[];
      readonly step?: number;
      readonly reach?: number;
      readonly ends?: number;
    };
    readonly breaks: readonly RustPreResolvedBreak[];
  },
  ModelingError
> {
  const table: readonly SeamPair[] = Array.isArray(options?.table) ? options.table : [];
  if (table.length === 0) return err(invalid('a seam table has at least one row'));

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

  const breaks: RustPreResolvedBreak[] = [];
  const rustTable: Record<string, unknown>[] = [];
  for (const row of table) {
    const encoded = prepareSeamRow(row, drawings, breaks);
    if (!encoded.ok) return encoded;
    rustTable.push(encoded.value);
  }

  return ok({
    rustOptions: {
      table: rustTable,
      ...(options.step === undefined ? {} : { step: options.step }),
      ...(options.reach === undefined ? {} : { reach: options.reach }),
      ...(options.ends === undefined ? {} : { ends: options.ends }),
    },
    breaks,
  });
}

function toPureGeometricReport(
  rawRows: readonly Record<string, unknown>[],
  hasPartTag: (tag: string) => boolean,
): ShutLineMeasurementReport {
  const rows: ShutLineMeasurementRow[] = rawRows.map((raw) => {
    const id = raw.id as string;
    const parts = raw.parts as readonly [string, string];
    const samples = raw.samples as number;
    const skipped = raw.skipped as number;
    const coverage = raw.coverage as number;
    const clearanceRaw = raw.clearance as
      | { readonly distance: number; readonly at: Tuple3 }
      | undefined;
    const measured = samples > 0 || clearanceRaw !== undefined;
    const unmeasuredReason: UnmeasuredSeamReason | undefined = measured
      ? undefined
      : !hasPartTag(parts[0]) || !hasPartTag(parts[1])
        ? 'missing-part'
        : 'no-stations';
    return {
      id,
      parts,
      measured,
      ...(unmeasuredReason === undefined ? {} : { unmeasuredReason }),
      samples,
      skipped,
      coverage,
      ...(raw.declaredLength === undefined ? {} : { declaredLength: raw.declaredLength as number }),
      ...(raw.measuredLength === undefined ? {} : { measuredLength: raw.measuredLength as number }),
      ...(raw.uncovered === undefined
        ? {}
        : { uncovered: raw.uncovered as readonly ShutLineUncovered[] }),
      ...(raw.gap === undefined ? {} : { gap: raw.gap as ShutLineStats }),
      ...(raw.visualGap === undefined ? {} : { visualGap: raw.visualGap as ShutLineStats }),
      ...(raw.flush === undefined ? {} : { flush: raw.flush as number }),
      ...(raw.parallelism === undefined ? {} : { parallelism: raw.parallelism as number }),
      ...(raw.symmetryDelta === undefined ? {} : { symmetryDelta: raw.symmetryDelta as number }),
      ...(raw.worst === undefined
        ? {}
        : {
            worst: raw.worst as {
              readonly at: Tuple3;
              readonly gap: number;
              readonly flush: number;
            },
          }),
      ...(raw.break === undefined
        ? {}
        : {
            break: raw.break as {
              readonly max: number;
              readonly back: number;
              readonly coverage: number;
            },
          }),
      ...(clearanceRaw === undefined
        ? {}
        : { clearance: { distance: clearanceRaw.distance, at: clearanceRaw.at } }),
    };
  });
  return { rows };
}

function isModelSource(source: EditMesh | ShutLineMeshSource): source is ShutLineMeshSource {
  return typeof (source as ShutLineMeshSource)._liveRustMesh === 'function';
}

/**
 * Pure geometric shut-line and clearance measurement: samples seam stations, measures
 * theoretical and visual two-side gaps, signed/bisector flush step, parallelism, symmetry delta,
 * curve break deviation and unmeasured reasons without applying project-specific zone tolerances.
 */
export function measureShutLines(
  source: EditMesh | ShutLineMeshSource,
  options: ShutLineMeasureOptions,
  drawingsArg?: readonly ResolvedDrawing[],
): Result<ShutLineMeasurementReport, ModelingError> {
  if (isModelSource(source)) {
    if (source.poisoned !== undefined) return err(source.poisoned);
    const drawings = drawingsArg ?? source.diagnostics?.().drawings ?? [];
    const prepared = prepareSeamMeasurementInputs(options, drawings);
    if (!prepared.ok) return prepared;
    const liveStore = source._liveRustStore?.();
    const rustMesh = liveStore?.rustMesh ?? source._liveRustMesh?.();
    if (rustMesh === undefined) {
      return err(modelingError('model-precondition', 'the session owns an active mesh', {}));
    }
    const res = rustMeshShutLines(
      rustMesh,
      prepared.value.rustOptions as unknown as Parameters<typeof rustMeshShutLines>[1],
      prepared.value.breaks,
    );
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));
    const views = rustMesh.views();
    const tagList = liveStore?.tagNames ?? [];
    const hasTag = (name: string): boolean => {
      const idx = tagList.indexOf(name);
      if (idx < 0) return false;
      const word = idx >>> 5;
      const mask = 1 << (idx & 31);
      for (let f = 0; f < views.faceHighWater; f++) {
        if (((views.fGen[f] ?? 0) & 0x80000000) === 0) continue;
        if (((views.fTags[f * views.tagWords + word] ?? 0) & mask) !== 0) return true;
      }
      return false;
    };
    return ok(
      toPureGeometricReport(
        res.value.value.rows as unknown as readonly Record<string, unknown>[],
        hasTag,
      ),
    );
  }

  const drawings = drawingsArg ?? options.drawings ?? [];
  const prepared = prepareSeamMeasurementInputs(options, drawings);
  if (!prepared.ok) return prepared;
  const synced = syncTsToRust(source);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const res = rustMeshShutLines(
      store.rustMesh,
      prepared.value.rustOptions as unknown as Parameters<typeof rustMeshShutLines>[1],
      prepared.value.breaks,
    );
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(domainErrorToModelingError(res.value.error));
    const hasTag = (name: string): boolean => {
      const idx = source.tagIndex(name, false);
      return idx >= 0 && source.faces().some((f) => source.hasTag(f, idx));
    };
    return ok(
      toPureGeometricReport(
        res.value.value.rows as unknown as readonly Record<string, unknown>[],
        hasTag,
      ),
    );
  } finally {
    store.dispose();
  }
}

export interface VisibilityOptions {
  readonly views?: number;
  readonly occluders?: readonly PartRole[];
  readonly samples?: 1 | 4;
  readonly minVisible?: number;
}

export const VISIBILITY_FINDINGS = ['detail-seen', 'tool-seen', 'form-hidden'] as const;
export type VisibilityFindingCode = (typeof VISIBILITY_FINDINGS)[number];

export interface PartVisibility {
  readonly part: number;
  readonly role: PartRole;
  readonly faces: number;
  readonly area: number;
  readonly visible: number;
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
  sampleBatch(
    queries: readonly RustTriBvhVisibilityQuery[],
    recordSeen?: boolean,
  ): RustTriBvhVisibilityBatchResult;
  dispose(): void;
}

export const DEFAULT_VIEWS = 96;
export const MAX_VIEWS = 4096;
