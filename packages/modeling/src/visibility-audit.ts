import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createRustTriangleBvh,
  type RustTriangleBvh,
  type RustTriBvhVisibilityBatchResult,
  type RustTriBvhVisibilityQuery,
  rustMeshAuditVisibility,
} from '@forgeax/modeling-kernel';
import { cos, sin } from './dmath';
import {
  invalidArgument as fail,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { occlusionFaces } from './face-triangles';
import { dot, length, sub, type Tuple3 } from './geom';
import { type EditMesh, PART_ROLES, type PartRole } from './mesh';
import { kernelErrorToModelingError, syncTsToRust } from './mesh-store-rust';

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
/** A viewpoint counts as facing a face when it is this far (cosine) above the face plane. */
export const FACING = 0.15;
const RANGE = 2;
const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

function parseAuditError(errorText: string): ModelingError {
  try {
    const parsed = JSON.parse(errorText) as {
      readonly code?: string;
      readonly expected?: string;
      readonly message?: string;
      readonly detail?: Readonly<Record<string, unknown>>;
      readonly hint?: string | null;
    };
    if (parsed !== null && typeof parsed === 'object') {
      const code =
        parsed.code !== undefined && VALID_ERROR_CODES.has(parsed.code)
          ? (parsed.code as ModelingErrorCode)
          : 'model-internal';
      const expected = parsed.expected ?? parsed.message ?? 'visibility audit failed';
      return modelingError(code, expected, parsed.detail, parsed.hint ?? undefined);
    }
  } catch {
    // Plain-text fallback below.
  }
  return modelingError('model-invalid-argument', errorText, {});
}

function buildFibonacciEyes(
  lo: Tuple3,
  hi: Tuple3,
  views: number,
): { readonly eyes: Tuple3[]; readonly eyesFlat: Float64Array } {
  const diagonal = Math.max(1e-9, length(sub(hi, lo)));
  const center: Tuple3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const golden = Math.PI * (3 - Math.sqrt(5));
  const eyes: Tuple3[] = new Array(views);
  const eyesFlat = new Float64Array(views * 3);
  for (let i = 0; i < views; i++) {
    const y = 1 - (2 * (i + 0.5)) / views;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const x = center[0] + cos(golden * i) * r * RANGE * diagonal;
    const py = center[1] + y * RANGE * diagonal;
    const z = center[2] + sin(golden * i) * r * RANGE * diagonal;
    eyes[i] = [x, py, z];
    eyesFlat[i * 3] = x;
    eyesFlat[i * 3 + 1] = py;
    eyesFlat[i * 3 + 2] = z;
  }
  return { eyes, eyesFlat };
}

function sampleBatchWithoutOccluders(
  eyes: readonly Tuple3[],
  queries: readonly RustTriBvhVisibilityQuery[],
  recordSeen: boolean,
): RustTriBvhVisibilityBatchResult {
  const exposures = new Uint32Array(queries.length * 2);
  const seenViews = recordSeen ? new Uint8Array(eyes.length) : undefined;
  const dir: Tuple3 = [0, 0, 0];
  for (let qi = 0; qi < queries.length; qi++) {
    const q = queries[qi] as RustTriBvhVisibilityQuery;
    let facing = 0;
    for (let v = 0; v < eyes.length; v++) {
      const eye = eyes[v] as Tuple3;
      dir[0] = eye[0] - q.point[0];
      dir[1] = eye[1] - q.point[1];
      dir[2] = eye[2] - q.point[2];
      const dist = length(dir);
      if (dist > 0) {
        dir[0] /= dist;
        dir[1] /= dist;
        dir[2] /= dist;
      } else {
        dir[0] = 0;
        dir[1] = 0;
        dir[2] = 0;
      }
      if (
        dot(dir, q.normal) < FACING &&
        (q.otherNormal === undefined || dot(dir, q.otherNormal) < FACING)
      ) {
        continue;
      }
      facing++;
      if (seenViews !== undefined) seenViews[v] = 1;
    }
    exposures[qi * 2] = facing;
    exposures[qi * 2 + 1] = facing;
  }
  return seenViews === undefined ? { exposures } : { exposures, seenViews };
}

export function visibilityScene(
  mesh: EditMesh,
  blocking: readonly PartRole[],
  views: number,
): VisibilitySceneSampler {
  const { positions, indices, triangleFace, lo, hi } = occlusionFaces(mesh, mesh.faces(), blocking);
  const { eyes, eyesFlat } = buildFibonacciEyes(lo, hi, views);
  let bvh: RustTriangleBvh | undefined;
  if (indices.length > 0) {
    const created = createRustTriangleBvh(positions, indices);
    if (!created.ok) throw kernelErrorToModelingError(created.error);
    const attached = created.value.setGroups(triangleFace);
    if (!attached.ok) {
      created.value.dispose();
      throw kernelErrorToModelingError(attached.error);
    }
    bvh = created.value;
  }
  const direction: Tuple3 = [0, 0, 0];

  /** Accumulate viewpoints for this sample using Rust BVH `anyHit` raycasts. */
  const sample = (
    point: Tuple3,
    face: number,
    normal: Tuple3,
    exposure: { facing: number; seen: number },
    seenViews?: Uint8Array,
    otherFace = -1,
    otherNormal?: Tuple3,
  ) => {
    for (let v = 0; v < eyes.length; v++) {
      const eye = eyes[v] as Tuple3;
      direction[0] = eye[0] - point[0];
      direction[1] = eye[1] - point[1];
      direction[2] = eye[2] - point[2];
      const distance = length(direction);
      if (distance > 0) {
        direction[0] /= distance;
        direction[1] /= distance;
        direction[2] /= distance;
      } else direction.fill(0);
      if (dot(direction, normal) < FACING && (!otherNormal || dot(direction, otherNormal) < FACING))
        continue;
      exposure.facing++;
      if (bvh !== undefined) {
        const hit = bvh.raycastExclude(point, direction, distance, face, otherFace, {
          anyHit: true,
        });
        if (!hit.ok) throw kernelErrorToModelingError(hit.error);
        if (hit.value !== undefined) continue;
      }
      exposure.seen++;
      if (seenViews) seenViews[v] = 1;
    }
  };

  const sampleBatch = (
    queries: readonly RustTriBvhVisibilityQuery[],
    recordSeen = false,
  ): RustTriBvhVisibilityBatchResult => {
    if (bvh === undefined) return sampleBatchWithoutOccluders(eyes, queries, recordSeen);
    const res = bvh.visibilityBatch(eyesFlat, queries, FACING, { recordSeen });
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value;
  };

  const dispose = () => {
    bvh?.dispose();
  };

  return Object.assign(sample, { sampleBatch, dispose });
}

function validateVisibilityOptions(options: VisibilityOptions): Result<
  {
    readonly views: number;
    readonly samples: 1 | 4;
    readonly minVisible: number;
    readonly blocking: readonly PartRole[];
  },
  ModelingError
> {
  const views = options.views ?? DEFAULT_VIEWS;
  if (!Number.isInteger(views) || views < 6 || views > MAX_VIEWS)
    return fail(`views is an integer in [6, ${MAX_VIEWS}]`, { code: 'views', views });
  const samples = options.samples ?? 1;
  if (samples !== 1 && samples !== 4)
    return fail('samples is 1 or 4', { code: 'samples', samples });
  const minVisible = options.minVisible ?? 0.02;
  if (!(minVisible >= 0 && minVisible <= 1))
    return fail('minVisible is in [0, 1]', { code: 'minVisible', minVisible });
  const blocking = options.occluders ?? ['form', 'detail'];
  const unknown = blocking.filter((r) => !PART_ROLES.includes(r));
  if (unknown.length > 0)
    return fail("occluders are 'form', 'detail' or 'tool'", {
      code: 'occluders',
      unknown,
    });
  return ok({ views, samples, minVisible, blocking });
}

function remapAuditFaces(report: VisibilityAudit, srcFaces: readonly number[]): VisibilityAudit {
  if (report.findings.length === 0) return report;
  return {
    ...report,
    findings: report.findings.map((f) => ({
      ...f,
      faces: f.faces.map((rf) => srcFaces[rf] ?? rf),
    })),
  };
}

/**
 * Measure, from a sphere of viewpoints, how much of each part (vertex-connected component)
 * can be seen, and report parts whose role disagrees with it. Reads the mesh only.
 */
export function auditVisibility(
  mesh: EditMesh,
  faces: readonly number[],
  options: VisibilityOptions,
): Result<VisibilityAudit, ModelingError> {
  const checked = validateVisibilityOptions(options);
  if (!checked.ok) return checked;
  const { views, samples, minVisible, blocking } = checked.value;
  const byRole = {
    form: { parts: 0, area: 0, visibleArea: 0 },
    detail: { parts: 0, area: 0, visibleArea: 0 },
    tool: { parts: 0, area: 0, visibleArea: 0 },
  };
  if (faces.length === 0) return ok({ views, parts: [], findings: [], byRole });

  const srcFaces = mesh.faces();
  const hasHoles = srcFaces.length !== mesh.faceHighWater;
  let rustFaces: number[];
  if (!hasHoles) {
    rustFaces = [...faces];
  } else {
    const origToRust = new Int32Array(mesh.faceHighWater).fill(-1);
    for (let i = 0; i < srcFaces.length; i++) origToRust[srcFaces[i] as number] = i;
    rustFaces = [];
    for (const f of faces) {
      const rf = origToRust[f];
      if (rf !== undefined && rf >= 0) rustFaces.push(rf);
    }
    if (rustFaces.length === 0) return ok({ views, parts: [], findings: [], byRole });
  }

  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const payload = {
      views,
      occluders: blocking,
      samples,
      minVisible,
      faces: rustFaces,
    };
    const res = rustMeshAuditVisibility(store.rustMesh, JSON.stringify(payload));
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) return err(parseAuditError(res.value.errorText));
    const report = JSON.parse(res.value.json) as VisibilityAudit;
    return ok(hasHoles ? remapAuditFaces(report, srcFaces) : report);
  } finally {
    store.dispose();
  }
}
