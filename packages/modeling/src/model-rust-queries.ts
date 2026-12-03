import {
  err,
  type MeshAsset,
  type MeshMaterialSlot,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  type RustExportPacket,
  rustMeshAuditVisibility,
  rustMeshEncodeFxem,
  rustMeshExport,
  rustMeshQualityReport,
  rustMeshSeamVisibility,
  rustMeshValidateCore,
} from '@forgeax/modeling-kernel';
import {
  degenerateGeometry,
  invalidArgument,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type {
  ExportOptions,
  ExportReport,
  ExportResult,
  ExportSidecar,
  NormalMode,
} from './finish';
import type { MeshQualityLimits, MeshQualityReport } from './mesh-quality';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import type { ExportTopology } from './mesh-topology';
import type { OpDiagnostic } from './ops';
import type { Coverage, Issue } from './report';
import type { SeamVisibilityOptions, SeamVisibilityReport } from './seam-visibility';
import type {
  MeshSolidReport,
  ValidateOptions,
  ValidationCode,
  ValidationReport,
} from './validate';
import { MAX_VIEWS, type VisibilityAudit, type VisibilityOptions } from './visibility-audit';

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

interface RawExportSubmesh {
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly materialSlot: number;
}

interface RawExportReportJson {
  readonly faces: number;
  readonly triangles: number;
  readonly gpuVertices: number;
  readonly slivers: number;
  readonly materialSlots: readonly string[];
  readonly aabb: readonly [number, number, number, number, number, number];
  readonly submeshes: readonly RawExportSubmesh[];
  readonly topology?: ExportTopology;
  readonly sidecar: {
    readonly tagWords: number;
    readonly tagNames: readonly string[];
    readonly labelNames: readonly string[];
    readonly roleNames: readonly string[];
    readonly materialNames: readonly string[];
  };
  readonly diagnostics?: readonly OpDiagnostic[];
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

const TS_ONLY_VALIDATE_KEYS = [
  'watertight',
  'contacts',
  'surface',
  'bake',
  'texelDensity',
  'edgeFlow',
  'drawing',
  'shutLines',
] as const;

function hasTsOnlyMeshCheck(options: ValidateOptions): boolean {
  return TS_ONLY_VALIDATE_KEYS.some((key) => options[key] !== undefined);
}

/** Whether `validateMesh` can execute entirely on the Rust core validation path. */
export function canValidateCoreInRust(options: ValidateOptions | undefined): boolean {
  if (options === undefined) return true;
  if (hasTsOnlyMeshCheck(options)) return false;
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

function buildValidateCoreOptionsJson(
  options: RustValidateCoreOptions | undefined,
  tolerance?: number,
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

/** Run core `validateMesh` checks directly on a `RustEditMeshStore`. */
export function rustStoreValidateCore(
  store: RustEditMeshStore,
  options: RustValidateCoreOptions | undefined,
  tolerance?: number,
): ValidationReport {
  const optionsJson = buildValidateCoreOptionsJson(options, tolerance);
  const res = rustMeshValidateCore(store.rustMesh, optionsJson);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  if (!res.value.ok) throw modelingError('model-invalid-argument', res.value.errorText, {});
  const raw = JSON.parse(res.value.json) as RawValidateCoreReport;
  return {
    pass: raw.pass,
    faces: raw.faces,
    edges: raw.edges,
    vertices: raw.vertices,
    boundaryEdges: raw.boundaryEdges,
    closed: raw.closed,
    volume: raw.volume,
    ...(raw.solid === undefined ? {} : { solid: raw.solid }),
    issues: normalizeValidateCoreIssues(raw.issues),
    coverage: normalizeValidateCoreCoverage(raw.coverage),
  };
}

// ---- 7 & 8. Render mesh export (`toMesh` / `finish`) -------------------------------

/** Whether `exportMesh` can execute directly on the Rust export path. */
export function canExportInRust(options: ExportOptions | undefined): boolean {
  if (options === undefined) return true;
  if (options.surface !== undefined) return false;
  if (options.normals?.mode === 'surface') return false;
  if (options.normals?.mode === 'transfer' && options.normals.sourceNormals?.mode === 'surface') {
    return false;
  }
  return true;
}

interface SnapshotLike {
  snapshot(): Uint8Array;
}

function extractTransferBytes(from: unknown): Uint8Array | undefined {
  if (from instanceof Uint8Array) return from;
  if (
    from !== null &&
    typeof from === 'object' &&
    typeof (from as Partial<SnapshotLike>).snapshot === 'function'
  ) {
    return (from as SnapshotLike).snapshot();
  }
  return undefined;
}

function serializeFaceWeight(
  faceWeight: Readonly<Record<string, number>>,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const [tag, weight] of Object.entries(faceWeight)) {
    if (weight === undefined) continue;
    out[tag] = serializeNumberOrNull(weight);
  }
  return out;
}

function serializeNormalMode(
  normals: NormalMode,
  allowTransferBytes: boolean,
): { readonly json: Record<string, unknown>; readonly transferFrom?: Uint8Array } {
  const out: Record<string, unknown> = { mode: normals.mode };
  if (normals.split !== undefined) {
    out.split = typeof normals.split === 'string' ? normals.split : String(normals.split);
  }
  if (normals.mode === 'autoSmooth') {
    out.angle = serializeNumberOrNull(normals.angle);
  } else if (normals.mode === 'weighted') {
    if (normals.bevelBorrow !== undefined) {
      out.bevelBorrow = serializeNumberOrNull(normals.bevelBorrow);
    }
    if (normals.faceWeight !== undefined) {
      out.faceWeight = serializeFaceWeight(normals.faceWeight);
    }
  } else if (normals.mode === 'transfer') {
    if (normals.sourceNormals !== undefined) {
      out.sourceNormals = serializeNormalMode(normals.sourceNormals, false).json;
    }
    if (allowTransferBytes) {
      const transferFrom = extractTransferBytes(normals.from);
      return transferFrom === undefined ? { json: out } : { json: out, transferFrom };
    }
  }
  return { json: out };
}

function validateMaterialSlotNames(slotNames: readonly string[]): Result<void, ModelingError> {
  if (slotNames.length === 0) {
    return degenerateGeometry('the exported buffers form a valid MeshAsset', {
      cause: 'asset-invalid-value',
      detail: {
        field: 'materialSlots',
        value: 0,
        reason: 'at least one material slot is required',
      },
    });
  }
  const seen = new Set<string>();
  for (let i = 0; i < slotNames.length; i++) {
    const trimmed = (slotNames[i] ?? '').trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      return degenerateGeometry('the exported buffers form a valid MeshAsset', {
        cause: 'asset-invalid-value',
        detail: {
          field: `materialSlots[${i}].slotName`,
          value: trimmed,
          reason: 'must be non-empty and unique',
        },
      });
    }
    seen.add(trimmed);
  }
  return ok(undefined);
}

function buildMeshAssetFromPacket(packet: RustExportPacket, meta: RawExportReportJson): MeshAsset {
  const vertices =
    packet.interleaved !== undefined && packet.interleaved.byteLength > 0
      ? new Float32Array(
          packet.interleaved.buffer,
          packet.interleaved.byteOffset,
          packet.interleaved.byteLength / 4,
        )
      : new Float32Array(0);

  const attributes: Record<string, Float32Array> = {
    position: packet.position,
    normal: packet.normal,
  };
  if (packet.uvs.uv0 !== undefined) attributes.uv = packet.uvs.uv0;
  attributes.tangent = packet.tangent;
  for (let i = 1; i < 8; i++) {
    const uv = packet.uvs[`uv${i}`];
    if (uv !== undefined) attributes[`uv${i}`] = uv;
  }
  if (packet.color !== undefined) attributes.color = packet.color;

  const submeshes: readonly Submesh[] = Object.freeze(
    meta.submeshes.map((sm) =>
      Object.freeze({
        indexOffset: sm.indexOffset,
        indexCount: sm.indexCount,
        vertexCount: packet.vertexCount,
        topology: 'triangle-list' as const,
        materialSlot: sm.materialSlot,
      }),
    ),
  );
  const materialSlots: readonly MeshMaterialSlot[] = Object.freeze(
    meta.materialSlots.map((slotName) => ({ slotName })),
  );

  return Object.freeze({
    kind: 'mesh' as const,
    vertices,
    ...(packet.indexCount === 0 ? {} : { indices: packet.indices }),
    attributes: attributes as VertexAttributeMap,
    aabb: packet.aabb,
    submeshes,
    materialSlots,
  });
}

function buildExportResultFromPacket(
  packet: RustExportPacket,
): Result<ExportResult, ModelingError> {
  const meta = JSON.parse(packet.reportJson) as RawExportReportJson;
  const slotsOk = validateMaterialSlotNames(meta.materialSlots);
  if (!slotsOk.ok) return slotsOk;

  const mesh = buildMeshAssetFromPacket(packet, meta);
  const aabb: readonly [number, number, number, number, number, number] =
    packet.aabb.length >= 6
      ? [
          packet.aabb[0] as number,
          packet.aabb[1] as number,
          packet.aabb[2] as number,
          packet.aabb[3] as number,
          packet.aabb[4] as number,
          packet.aabb[5] as number,
        ]
      : [0, 0, 0, 0, 0, 0];
  const diagnostics = meta.diagnostics ?? [];

  const report: ExportReport = {
    faces: meta.faces,
    triangles: meta.triangles,
    gpuVertices: meta.gpuVertices,
    slivers: meta.slivers,
    ...(meta.topology === undefined ? {} : { topology: meta.topology }),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    materialSlots: meta.materialSlots,
    aabb,
  };

  const sidecar: ExportSidecar = {
    vertexCorner: packet.vertexCorner,
    triangleFace: packet.triangleFace,
    triangleEdge: packet.triangleEdge,
    faceLabel: packet.fLabel,
    faceRole: packet.fRole,
    faceFlags: packet.fFlags,
    faceTags: packet.fTags,
    tagWords: meta.sidecar.tagWords,
    edgeFlags: packet.eFlags,
    tagNames: [...meta.sidecar.tagNames],
    labelNames: [...meta.sidecar.labelNames],
    roleNames: [...meta.sidecar.roleNames],
  };

  return ok({ mesh, report, sidecar });
}

/** Run full `exportMesh` (`toMesh` / `finish`) directly on a `RustEditMeshStore`. */
export function rustStoreExportMesh(
  store: RustEditMeshStore,
  options: ExportOptions | undefined,
  compact: boolean,
): Result<ExportResult, ModelingError> {
  const normalSpec =
    options?.normals === undefined ? undefined : serializeNormalMode(options.normals, true);
  const payload: Record<string, unknown> = {
    checkTopology: options?.checkTopology === true,
    compact,
    interleaved: true,
    ...(normalSpec === undefined ? {} : { normals: normalSpec.json }),
  };

  const res = rustMeshExport(store.rustMesh, JSON.stringify(payload), normalSpec?.transferFrom);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(structuredRustErrorToModelingError(res.value.error));
  return buildExportResultFromPacket(res.value.packet);
}
