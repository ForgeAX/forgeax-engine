import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustUvMeasureResult,
  rustMeshAuditVisibility,
  rustMeshEncodeFxem,
  rustMeshQualityReport,
  rustMeshSeamVisibility,
  rustMeshValidateContacts,
  rustMeshValidateCore,
  rustUvMeasureMesh,
} from '@forgeax/modeling-kernel';
import { maxOf, minOf } from './arrays';
import { type PartList, partList, validParts } from './compute/uv-parts';
import type { ResolvedDrawing } from './drawing';
import {
  degenerateGeometry,
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { EditMesh, NONE } from './mesh';
import type { MeshQualityLimits, MeshQualityReport } from './mesh-quality';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import {
  applyTsMeshAddonsValidation,
  runValidationChecks,
  type ValidationInputs,
  type ValidationSessionInputs,
} from './model-validation';
import type { Coverage, Issue } from './report';

export { canExportInRust, rustStoreExportMesh } from './rust-mesh-export';

import type { SeamVisibilityOptions, SeamVisibilityReport } from './seam-visibility';
import {
  measureShutLinesOnRustMesh,
  type ShutLineOptions,
  type ShutLineReport,
  shutLineChecks,
} from './shut-lines';
import {
  CoverageLedger,
  type MeshSolidReport,
  mergeCoverage,
  type ValidateOptions,
  type ValidationCode,
  type ValidationReport,
} from './validate';
import { MAX_VIEWS, type VisibilityAudit, type VisibilityOptions } from './visibility-audit';
import { checkWatertightOnRustStore, type WatertightReport } from './watertight';

const ALIVE = 0x80000000;
const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));
const QUALITY_LIMIT_ERROR_RE = /^limits\.([^\s]+) is a finite number >= 0$/;
const NON_FINITE_VERTEX_MSG = 'every measured vertex position is finite';

const TS_ONLY_CORE_UNCHECKED: readonly Coverage<ValidationCode>['unchecked'][number][] = [
  { code: 'bake', reason: 'not-requested', subjects: 1, sample: ['mesh'] },
  { code: 'surface', reason: 'not-requested', subjects: 1, sample: ['mesh'] },
  { code: 'texel-density', reason: 'not-requested', subjects: 1, sample: ['mesh'] },
];

interface RawRustErrorPayload {
  readonly code?: string;
  readonly expected?: string;
  readonly message?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly hint?: string | null;
}

interface RawValidateCoreReport {
  readonly pass: boolean;
  readonly faces: number;
  readonly edges: number;
  readonly vertices: number;
  readonly boundaryEdges: number;
  readonly closed: boolean;
  readonly volume: number;
  readonly solid?: MeshSolidReport;
  readonly issues: readonly Issue<ValidationCode>[];
  readonly coverage: Coverage<ValidationCode>;
}

/** Extended options accepted by `rustStoreValidateCore`. */
export type RustValidateCoreOptions = ValidateOptions & {
  readonly tolerance?: number;
  readonly touches?: boolean;
  readonly maxFindings?: number;
};

// ---- Shared error & JSON helpers ---------------------------------------------------

function toModelingErrorCode(code: string | undefined): ModelingErrorCode {
  return code !== undefined && VALID_ERROR_CODES.has(code)
    ? (code as ModelingErrorCode)
    : 'model-internal';
}

function structuredRustErrorToModelingError(payload: RawRustErrorPayload): ModelingError {
  const code = toModelingErrorCode(payload.code);
  const expected = payload.expected ?? payload.message ?? 'modeling kernel operation succeeded';
  return modelingError(code, expected, payload.detail, payload.hint ?? undefined);
}

function parseJsonErrorToModelingError(errorText: string): ModelingError {
  try {
    const parsed = JSON.parse(errorText) as RawRustErrorPayload;
    if (parsed !== null && typeof parsed === 'object') {
      return structuredRustErrorToModelingError(parsed);
    }
  } catch {
    // Plain-text fallback below.
  }
  return modelingError('model-invalid-argument', errorText, {});
}

function serializeNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function serializeQualityLimits(
  limits: Partial<MeshQualityLimits> | undefined,
): Record<string, unknown> {
  if (limits === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(limits)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'number' ? serializeNumberOrNull(value) : value;
  }
  return out;
}

function restoreAspectInfinity(report: MeshQualityReport): MeshQualityReport {
  if (report.triangles <= 0) return report;
  const { aspect } = report;
  if (aspect.p50 !== null && aspect.p90 !== null && aspect.max !== null) return report;
  return {
    ...report,
    aspect: {
      ...aspect,
      p50: aspect.p50 === null ? Infinity : aspect.p50,
      p90: aspect.p90 === null ? Infinity : aspect.p90,
      max: aspect.max === null ? Infinity : aspect.max,
    },
  };
}

function findNonFiniteInFace(
  v: ReturnType<RustEditMeshStore['views']>,
  f: number,
): { readonly face: number; readonly vertex: number } | undefined {
  const start = v.fHalf[f] ?? -1;
  if (start < 0) return undefined;
  let h = start;
  do {
    const vert = v.hVert[h] ?? -1;
    if (vert >= 0) {
      const base = vert * 3;
      const x = v.pos[base] ?? 0;
      const y = v.pos[base + 1] ?? 0;
      const z = v.pos[base + 2] ?? 0;
      if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) {
        return { face: f, vertex: vert };
      }
    }
    h = v.hNext[h] ?? -1;
  } while (h >= 0 && h !== start);
  return undefined;
}

function findFirstNonFiniteVertex(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
): { readonly face: number; readonly vertex: number } | undefined {
  const v = store.views();
  if (faces !== undefined) {
    for (const f of faces) {
      if (f < 0 || f >= v.faceHighWater || ((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
      const found = findNonFiniteInFace(v, f);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const found = findNonFiniteInFace(v, f);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ---- 1. FXEM binary snapshot encoding ----------------------------------------------

/** Encode a live `RustEditMeshStore` directly into FXEM v1 binary bytes. */
export function encodeRustStoreFxem(store: RustEditMeshStore): Uint8Array {
  const tagWords = Math.max(1, Math.ceil(store.tagNames.length / 32));
  const encoded = rustMeshEncodeFxem(store.rustMesh, {
    tags: [...store.tagNames],
    labels: [...store.labelNames],
    roles: [...store.roleNames],
    materials: [...store.materialNames],
    tagWords,
  });
  if (!encoded.ok) throw kernelErrorToModelingError(encoded.error);
  return encoded.value;
}

// ---- 2. Mesh quality report --------------------------------------------------------

/** Compute `meshQuality` directly on a `RustEditMeshStore` (no flow guides). */
export function rustStoreMeshQuality(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
  limits: Partial<MeshQualityLimits> | undefined,
): Result<MeshQualityReport, ModelingError> {
  const limitsJson = limits === undefined ? '{}' : JSON.stringify(serializeQualityLimits(limits));
  const res = rustMeshQualityReport(store.rustMesh, faces, limitsJson);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const errorText = res.value.errorText;
    if (errorText === NON_FINITE_VERTEX_MSG) {
      const bad = findFirstNonFiniteVertex(store, faces);
      return degenerateGeometry(errorText, bad ?? {});
    }
    const match = QUALITY_LIMIT_ERROR_RE.exec(errorText);
    if (match !== null) {
      const name = match[1] as string;
      const detail =
        limits !== undefined && Object.hasOwn(limits, name)
          ? { [name]: (limits as Record<string, unknown>)[name] }
          : {};
      return invalidArgument(errorText, detail);
    }
    return invalidArgument(errorText, {});
  }
  const parsed = JSON.parse(res.value.json) as MeshQualityReport;
  return ok(restoreAspectInfinity(parsed));
}

// ---- 3. Visibility audit -----------------------------------------------------------

function validateNonFiniteAuditOptions(
  options: VisibilityOptions | undefined,
): Result<void, ModelingError> {
  if (options === undefined) return ok(undefined);
  if (typeof options.views === 'number' && !Number.isFinite(options.views)) {
    return invalidArgument(`views is an integer in [6, ${MAX_VIEWS}]`, {
      code: 'views',
      views: options.views,
    });
  }
  if (typeof options.samples === 'number' && !Number.isFinite(options.samples)) {
    return invalidArgument('samples is 1 or 4', {
      code: 'samples',
      samples: options.samples,
    });
  }
  if (typeof options.minVisible === 'number' && !Number.isFinite(options.minVisible)) {
    return invalidArgument('minVisible is in [0, 1]', {
      code: 'minVisible',
      minVisible: options.minVisible,
    });
  }
  return ok(undefined);
}

/** Run `auditVisibility` directly on a `RustEditMeshStore`. */
export function rustStoreAuditVisibility(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
  options: VisibilityOptions | undefined,
): Result<VisibilityAudit, ModelingError> {
  const checked = validateNonFiniteAuditOptions(options);
  if (!checked.ok) return checked;
  const payload: Record<string, unknown> = {};
  if (options?.views !== undefined) payload.views = options.views;
  if (options?.occluders !== undefined) payload.occluders = options.occluders;
  if (options?.samples !== undefined) payload.samples = options.samples;
  if (options?.minVisible !== undefined) payload.minVisible = options.minVisible;
  if (faces !== undefined) payload.faces = [...faces];

  const res = rustMeshAuditVisibility(store.rustMesh, JSON.stringify(payload));
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(parseJsonErrorToModelingError(res.value.errorText));
  return ok(JSON.parse(res.value.json) as VisibilityAudit);
}

// ---- 4. Seam visibility ------------------------------------------------------------

function validateNonFiniteSeamOptions(
  options: SeamVisibilityOptions | undefined,
): Result<void, ModelingError> {
  if (options === undefined) return ok(undefined);
  if (typeof options.views === 'number' && !Number.isFinite(options.views)) {
    return invalidArgument(`views is an integer in [6, ${MAX_VIEWS}]`, {
      code: 'views',
      views: options.views,
    });
  }
  if (typeof options.minHidden === 'number' && !Number.isFinite(options.minHidden)) {
    return invalidArgument('minHidden is in [0, 1]', {
      code: 'minHidden',
      minHidden: options.minHidden,
    });
  }
  if (typeof options.resolution === 'number' && !Number.isFinite(options.resolution)) {
    return invalidArgument('resolution is a positive number', {
      code: 'resolution',
      resolution: options.resolution,
    });
  }
  return ok(undefined);
}

/** Run `measureSeamVisibility` directly on a `RustEditMeshStore`. */
export function rustStoreSeamVisibility(
  store: RustEditMeshStore,
  options: SeamVisibilityOptions | undefined,
): Result<SeamVisibilityReport, ModelingError> {
  const checked = validateNonFiniteSeamOptions(options);
  if (!checked.ok) return checked;
  const payload: Record<string, unknown> = {};
  if (options?.channel !== undefined) payload.channel = options.channel;
  if (options?.views !== undefined) payload.views = options.views;
  if (options?.occluders !== undefined) payload.occluders = options.occluders;
  if (options?.minHidden !== undefined) payload.minHidden = options.minHidden;
  if (options?.resolution !== undefined) payload.resolution = options.resolution;

  const res = rustMeshSeamVisibility(store.rustMesh, JSON.stringify(payload));
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(parseJsonErrorToModelingError(res.value.errorText));
  return ok(JSON.parse(res.value.json) as SeamVisibilityReport);
}

// ---- 5 & 6. Core mesh validation ---------------------------------------------------

function isRustSupportedQualityGates(quality: ValidateOptions['quality']): boolean {
  if (quality === undefined) return true;
  if (!Array.isArray(quality)) return false;
  for (const gate of quality) {
    if (gate === null || typeof gate !== 'object' || typeof gate.part !== 'string') return false;
    const rawGate = gate as Record<string, unknown>;
    if (rawGate.flow !== undefined) return false;
    if (gate.limits !== undefined) {
      if (gate.limits === null || typeof gate.limits !== 'object') return false;
      if ((gate.limits as Record<string, unknown>).flow !== undefined) return false;
    }
  }
  return true;
}

const EMPTY_EDIT_MESH = new EditMesh();
const MAX_TEXEL_WORST = 32;

/** Whether mirror-requiring TS validation add-ons (`surface`, `bake`, `edgeFlow`, `drawing`) are requested. */
export function needsMirrorForValidate(options: ValidateOptions | undefined): boolean {
  if (options === undefined) return false;
  return (
    options.surface !== undefined ||
    options.bake !== undefined ||
    (options.edgeFlow !== undefined && options.edgeFlow !== false) ||
    (options.drawing !== undefined && options.drawing !== false)
  );
}

/**
 * Whether core validation options (`minThickness`, `shells`, `slivers`, `quality`, `watertight`,
 * `contacts`, `uniqueUv`, `texelDensity`, `shutLines`) are all Rust-supported -- even when
 * mirror-requiring TS add-ons (`surface`, `bake`, `edgeFlow`, `drawing`) are also requested.
 */
export function canValidateCoreOptionsInRust(options: ValidateOptions | undefined): boolean {
  if (options === undefined) return true;
  if (options.minThickness !== undefined && !Number.isFinite(options.minThickness)) return false;
  if (
    options.shells?.expected !== undefined &&
    !(Number.isFinite(options.shells.expected) && options.shells.expected >= 0)
  ) {
    return false;
  }
  if (
    options.slivers !== undefined &&
    typeof options.slivers.width === 'number' &&
    !Number.isFinite(options.slivers.width)
  ) {
    return false;
  }
  return isRustSupportedQualityGates(options.quality);
}

/** Whether `validateMesh` can execute entirely on the zero-mirror Rust core validation path. */
export function canValidateCoreInRust(options: ValidateOptions | undefined): boolean {
  return canValidateCoreOptionsInRust(options) && !needsMirrorForValidate(options);
}

function buildValidateCoreOptionsJson(
  options: RustValidateCoreOptions | undefined,
  tolerance?: number,
  excusedPartPairs?: readonly (readonly [string, string])[],
  skipTJunctionIssue?: boolean,
): string {
  const payload: Record<string, unknown> = {};
  const effectiveTolerance = tolerance ?? options?.tolerance;
  if (effectiveTolerance !== undefined) payload.tolerance = effectiveTolerance;
  if (options?.shells !== undefined) {
    payload.shells =
      options.shells.expected === undefined ? {} : { expected: options.shells.expected };
  }
  if (options?.minThickness !== undefined) payload.minThickness = options.minThickness;
  if (options?.slivers !== undefined) {
    payload.slivers = {
      width: serializeNumberOrNull(options.slivers.width),
      ...(options.slivers.part === undefined ? {} : { part: options.slivers.part }),
    };
  }
  if (options?.uniqueUv === true) payload.uniqueUv = true;
  if (options?.quality !== undefined) {
    payload.quality = options.quality.map((gate) => ({
      part: gate.part,
      ...(gate.limits === undefined ? {} : { limits: serializeQualityLimits(gate.limits) }),
    }));
  }
  if (options?.touches !== undefined) payload.touches = options.touches;
  if (options?.maxFindings !== undefined) payload.maxFindings = options.maxFindings;
  if (skipTJunctionIssue === true) payload.skipTJunctionIssue = true;
  if (excusedPartPairs !== undefined && excusedPartPairs.length > 0) {
    payload.excusedPartPairs = excusedPartPairs;
  }
  return JSON.stringify(payload);
}

function normalizeValidateCoreIssues(
  issues: readonly Issue<ValidationCode>[],
): readonly Issue<ValidationCode>[] {
  let changed = false;
  const out = issues.map((issue) => {
    if (issue.code !== 'mesh-quality') return issue;
    const report = issue.detail.report as MeshQualityReport | undefined;
    if (report === undefined) return issue;
    const restored = restoreAspectInfinity(report);
    if (restored === report) return issue;
    changed = true;
    return { ...issue, detail: { ...issue.detail, report: restored } };
  });
  return changed ? out : issues;
}

function normalizeValidateCoreCoverage(
  coverage: Coverage<ValidationCode>,
): Coverage<ValidationCode> {
  const present = new Set<ValidationCode>();
  for (const entry of coverage.checked) present.add(entry.code);
  for (const entry of coverage.unchecked) present.add(entry.code);
  const missing = TS_ONLY_CORE_UNCHECKED.filter((entry) => !present.has(entry.code));
  if (missing.length === 0) return coverage;
  const insertAt = coverage.unchecked.findIndex(
    (entry) => entry.code === 'mesh-quality' || entry.code === 'shell-overlap',
  );
  const unchecked =
    insertAt < 0
      ? [...coverage.unchecked, ...missing]
      : [
          ...coverage.unchecked.slice(0, insertAt),
          ...missing,
          ...coverage.unchecked.slice(insertAt),
        ];
  return { checked: coverage.checked, unchecked };
}

/** Measure DTS shut-lines directly on a `RustEditMeshStore`. */
export function rustStoreShutLines(
  store: RustEditMeshStore,
  options: ShutLineOptions,
  drawings: readonly ResolvedDrawing[] = [],
): Result<ShutLineReport, ModelingError> {
  return measureShutLinesOnRustMesh(store.rustMesh, options, drawings);
}

/** Merge Rust-measured shut-lines validation results into an already computed `ValidationReport`. */
export function applyRustShutLinesValidation(
  store: RustEditMeshStore,
  base: ValidationReport,
  shutLines: ShutLineOptions,
  drawings: readonly ResolvedDrawing[],
): ValidationReport {
  const ledger = new CoverageLedger();
  const extraIssues: Issue<ValidationCode>[] = [];
  let pass = base.pass;

  const measured = rustStoreShutLines(store, shutLines, drawings);
  const rows = Array.isArray(shutLines?.table) ? shutLines.table.map((row) => row.id) : [];
  if (!measured.ok) {
    extraIssues.push({
      code: 'shut-line',
      severity: 'error',
      detail: { check: 'options', error: measured.error },
    });
    ledger.enumerated['shut-line'] = rows;
    for (const subject of rows) ledger.skip('shut-line', subject, 'missing-input');
    pass = false;
  } else {
    pass &&= measured.value.pass;
    ledger.enumerated['shut-line'] = rows;
    const done = new Set<string>();
    for (const row of measured.value.rows) {
      if (row.status === 'unmeasured') ledger.skip('shut-line', row.id, 'missing-input');
      else done.add(row.id);
      if (row.status === 'fail' || row.status === 'unmeasured') {
        extraIssues.push({ code: 'shut-line', severity: 'error', detail: { ...row } });
      }
      if (row.status === 'excepted') {
        extraIssues.push({
          code: 'shut-line',
          severity: 'warn',
          detail: { check: 'excepted', ...row },
        });
      }
      if (row.exception !== undefined && row.status !== 'unmeasured') {
        const unused = shutLineChecks(row.exception.limits).filter(
          (check) => !row.excepted.includes(check) && !row.failures.includes(check),
        );
        if (unused.length > 0) {
          extraIssues.push({
            code: 'shut-line',
            severity: 'warn',
            detail: { check: 'exception-unused', id: row.id, unused, exception: row.exception },
          });
        }
      }
    }
    ledger.evaluated['shut-line'] = done;
  }

  const baseCoverage: Coverage<ValidationCode> = {
    checked: base.coverage.checked,
    unchecked: base.coverage.unchecked.filter(
      (entry) => !(entry.code === 'shut-line' && entry.reason === 'not-requested'),
    ),
  };
  const coverage = mergeCoverage(baseCoverage, ledger.coverage());
  return {
    ...base,
    coverage,
    pass: pass && coverage.checked.length > 0,
    issues: extraIssues.length > 0 ? [...base.issues, ...extraIssues] : base.issues,
  };
}

function islandPartsOnRustStore(
  store: RustEditMeshStore,
  measured: RustUvMeasureResult,
  parts: PartList,
): readonly number[] {
  const tagIds = parts.map(([tag]) => store.internTag(tag, false));
  const v = store.views();
  const islandFaces: number[][] = measured.islands.map(() => []);
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const island = measured.faceIsland[f] ?? NONE;
    if (island !== NONE) (islandFaces[island] as number[]).push(f);
  }
  const tw = v.tagWords;
  return islandFaces.map((faces) => {
    let best = tagIds.length;
    let most = 0;
    for (let k = 0; k < tagIds.length; k++) {
      const id = tagIds[k] as number;
      if (id < 0) continue;
      const word = id >>> 5;
      const mask = 1 << (id & 31);
      let count = 0;
      for (const f of faces) {
        if (((v.fTags[f * tw + word] ?? 0) & mask) !== 0) count++;
      }
      if (count > most) {
        most = count;
        best = k;
      }
    }
    return best;
  });
}

function checkTexelDensityOnRustStore(
  store: RustEditMeshStore,
  budget: NonNullable<ValidateOptions['texelDensity']>,
  issues: Issue<ValidationCode>[],
): void {
  const tolerance = budget.tolerance ?? 0.2;
  const channel = budget.channel ?? 'uv0';
  const channelId = channel === 'uv1' ? 1 : 0;
  const measuredRes = rustUvMeasureMesh(store.rustMesh, channelId);
  if (!measuredRes.ok) throw kernelErrorToModelingError(measuredRes.error);
  if (!measuredRes.value.ok) {
    issues.push({
      code: 'texel-density',
      severity: 'warn',
      detail: { check: 'missing-channel', channel, ...measuredRes.value.error.detail },
    });
    return;
  }
  const measured = measuredRes.value.value;
  const firstFace = new Map<number, number>();
  for (let f = 0; f < measured.faceIsland.length; f++) {
    const island = measured.faceIsland[f] as number;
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
  const owner = parts === undefined ? undefined : islandPartsOnRustStore(store, measured, parts);
  const islands = measured.islands.map((x, island) => {
    const part = owner === undefined ? undefined : (owner[island] as number);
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
        .slice(0, MAX_TEXEL_WORST)
        .map(({ island, face, faces, density }) => ({ island, face, faces, density })),
    },
  });
}

/** Merge zero-mirror Rust `texelDensity` validation onto an already computed `ValidationReport`. */
export function applyRustTexelDensityValidation(
  store: RustEditMeshStore,
  base: ValidationReport,
  budget: NonNullable<ValidateOptions['texelDensity']>,
): ValidationReport {
  const extraIssues: Issue<ValidationCode>[] = [];
  checkTexelDensityOnRustStore(store, budget, extraIssues);
  const ledger = new CoverageLedger();
  ledger.run('texel-density', ['mesh']);
  const baseCoverage: Coverage<ValidationCode> = {
    checked: base.coverage.checked,
    unchecked: base.coverage.unchecked.filter(
      (entry) => !(entry.code === 'texel-density' && entry.reason === 'not-requested'),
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

interface RustContactCheckOutcome {
  readonly excusedPartPairs: [string, string][];
  readonly issue?: Issue<ValidationCode>;
  readonly coverage?: Coverage<ValidationCode>;
}

function evaluateRustContacts(
  store: RustEditMeshStore,
  contacts: NonNullable<ValidateOptions['contacts']>,
  tolerance: number,
): RustContactCheckOutcome {
  const contactRes = rustMeshValidateContacts(store.rustMesh, contacts, tolerance);
  if (!contactRes.ok) throw kernelErrorToModelingError(contactRes.error);
  const contactReport = contactRes.value;
  const ledger = new CoverageLedger();
  const names = contacts.map((c) => c.parts.join('+'));
  const done = new Set<string>();
  ledger.enumerated['designed-contact'] = names;
  ledger.evaluated['designed-contact'] = done;
  const excusedPartPairs: [string, string][] = [];
  const reports: Record<string, unknown>[] = [];
  for (const entry of contactReport.entries) {
    const subject = entry.parts.join('+');
    if (entry.status === 'unknown-part') {
      ledger.skip('designed-contact', subject, 'missing-input');
      reports.push({
        parts: [entry.parts[0], entry.parts[1]],
        status: 'unknown-part',
        tolerance: entry.tolerance,
      });
      continue;
    }
    done.add(subject);
    reports.push({
      parts: [entry.parts[0], entry.parts[1]],
      status: entry.status,
      depth: entry.depth,
      tolerance: entry.tolerance,
      ...(entry.distance === undefined ? {} : { distance: entry.distance, gap: entry.gap }),
    });
    if (entry.excusedFaces !== undefined || entry.status !== 'exceeded') {
      excusedPartPairs.push([entry.parts[0], entry.parts[1]]);
    }
  }
  const issue: Issue<ValidationCode> | undefined =
    reports.length > 0
      ? {
          code: 'designed-contact',
          severity: contactReport.exceeded ? 'warn' : 'info',
          detail: { fits: reports },
        }
      : undefined;
  return {
    excusedPartPairs,
    ...(issue === undefined ? {} : { issue }),
    coverage: ledger.coverage(),
  };
}

/** Run core `validateMesh` checks (including Rust `contacts`, `watertight`, and `texelDensity`) directly on a `RustEditMeshStore`. */
export function rustStoreValidateCore(
  store: RustEditMeshStore,
  options: RustValidateCoreOptions | undefined,
  tolerance?: number,
): ValidationReport {
  const effectiveTolerance = tolerance ?? options?.tolerance ?? 1e-5;
  const contactsOutcome: RustContactCheckOutcome =
    options?.contacts !== undefined && options.contacts.length > 0
      ? evaluateRustContacts(store, options.contacts, effectiveTolerance)
      : { excusedPartPairs: [] };

  const hasWatertight = options?.watertight !== undefined;
  const optionsJson = buildValidateCoreOptionsJson(
    options,
    effectiveTolerance,
    contactsOutcome.excusedPartPairs,
    hasWatertight,
  );
  const res = rustMeshValidateCore(store.rustMesh, optionsJson);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  if (!res.value.ok) throw modelingError('model-invalid-argument', res.value.errorText, {});
  const raw = JSON.parse(res.value.json) as RawValidateCoreReport;

  const issues: Issue<ValidationCode>[] = [...normalizeValidateCoreIssues(raw.issues)];
  let watertight: WatertightReport | undefined;
  if (hasWatertight && options?.watertight !== undefined) {
    const wt = checkWatertightOnRustStore(
      store,
      effectiveTolerance,
      options.watertight === true ? {} : options.watertight,
      options.shutLines,
    );
    if (wt.ok) {
      watertight = wt.value.report;
      for (const issue of wt.value.issues) issues.push(issue);
    } else {
      issues.push({
        code: 'mesh-open',
        severity: 'error',
        detail: { check: 'options', error: wt.error },
      });
    }
  }
  if (contactsOutcome.issue !== undefined) issues.push(contactsOutcome.issue);

  let coverage = normalizeValidateCoreCoverage(raw.coverage);
  if (contactsOutcome.coverage !== undefined) {
    coverage = mergeCoverage(coverage, contactsOutcome.coverage);
  }
  const pass = coverage.checked.length > 0 && issues.every((issue) => issue.severity !== 'error');

  const baseReport: ValidationReport = {
    pass,
    faces: raw.faces,
    edges: raw.edges,
    vertices: raw.vertices,
    boundaryEdges: raw.boundaryEdges,
    closed: raw.closed,
    volume: raw.volume,
    ...(raw.solid === undefined ? {} : { solid: raw.solid }),
    issues,
    coverage,
    ...(watertight === undefined ? {} : { watertight }),
  };

  return options?.texelDensity !== undefined
    ? applyRustTexelDensityValidation(store, baseReport, options.texelDensity)
    : baseReport;
}

/**
 * Decoupled hybrid validation pipeline: ALWAYS runs all Rust-supported core checks
 * (`boundaryScan`, `faceThickness`, `tJunctionVertices`, `uvOverlapPairs`, `faceContacts`,
 * `meshQuality`, `watertight`, `contacts`, `texelDensity`, `shutLines`) directly on
 * `RustEditMeshStore`, and only materializes the TS mirror via `readMirror()` when a
 * mirror-requiring TS add-on (`surface`, `bake`, `edgeFlow`, `drawing`) is also requested.
 */
export function runHybridRustValidate(
  store: RustEditMeshStore,
  options: ValidateOptions,
  sessionInputs: ValidationSessionInputs,
  readMirror: () => EditMesh,
): ValidationReport {
  let report = rustStoreValidateCore(store, options, sessionInputs.tolerance);
  const mesh = needsMirrorForValidate(options) ? readMirror() : EMPTY_EDIT_MESH;
  if (options.bake !== undefined || options.surface !== undefined) {
    report = applyTsMeshAddonsValidation(mesh, report, options);
  }
  const inputs: ValidationInputs = { mesh, ...sessionInputs };
  if (options.shutLines === undefined) {
    return runValidationChecks(inputs, options, report);
  }
  const { shutLines, ...restOptions } = options;
  const base = runValidationChecks(inputs, restOptions, report);
  return applyRustShutLinesValidation(store, base, shutLines, sessionInputs.drawings);
}
