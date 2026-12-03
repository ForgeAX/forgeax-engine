import { err, ok, type Result } from '@forgeax/engine-types';
import { rustExtSubdivideReport } from '@forgeax/modeling-kernel';
import { TS_BACKEND_IDENTITY } from './compute/boolean-ts';
import {
  type ComputeBackend,
  type ComputePolicy,
  DEFAULT_WORK_BUDGET,
  runComputeJob,
  type SourceFaceProvenance,
  type SubdivisionBoundary,
  type SubdivisionScheme,
} from './compute/job';
import { sha256 } from './compute/sha256';
import { subdividedFaceCount, tsSubdivideBackend } from './compute/subdivide-ts';
import { append } from './connect';
import { faceFolded } from './deform';
import { invalidArgument, type ModelingError, modelingFailure } from './errors';
import { decodeSnapshot, encodeCompactedSnapshot } from './fxem';
import { faceCentroid, facesArea, facesVolume } from './geom';
import { clearedMeshCopy, type EditMesh, NONE, takeMeshState } from './mesh';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import { jobRunOptions } from './model-helpers';
import { isClosed, type OpDiagnostic, type RoleCounts, requireSegments } from './ops';

export interface SubdivideOptions {
  /** Refinement levels (>= 1); every level splits each refined n-gon into n quads. */
  readonly levels: number;
  /** `catmullClark` (default) smooths toward the limit surface; `simple` only splits. */
  readonly scheme?: SubdivisionScheme;
  /** Open-boundary rule (default `edgeAndCorner`: boundary corners of one face stay put). */
  readonly boundary?: SubdivisionBoundary;
  /**
   * Sharpness of the sharp edges that store no level of their own (OpenSubdiv `eCrease`);
   * default infinite. Edges marked with `markCrease` keep their own. A crease of sharpness s
   * stays a full crease for s - 1 levels and blends smooth and crease rules on the last.
   */
  readonly creaseSharpness?: number;
  /** Backend policy for this call; defaults to the session's `compute`. */
  readonly compute?: ComputePolicy;
  /** Work units for this job; defaults to the session's `budget.work`. */
  readonly budget?: number;
}

export interface SubdivideContext {
  readonly tolerance: number;
  readonly policy: ComputePolicy;
  readonly native?: ComputeBackend;
  readonly signal?: { readonly aborted: boolean };
  readonly budget?: number;
  /** Session face budget; the predicted face count is checked before any work. */
  readonly faceBudget: number;
}

const SCHEMES: readonly SubdivisionScheme[] = ['catmullClark', 'simple'];
const BOUNDARIES: readonly SubdivisionBoundary[] = ['edgeOnly', 'edgeAndCorner'];
const ALIVE = 0x80000000;
const MAX_ORIGIN_CAPACITY = 0x0100_0000;
const textEncoder = new TextEncoder();

interface ValidatedSubdivideOptions {
  readonly levels: number;
  readonly scheme: SubdivisionScheme;
  readonly boundary: SubdivisionBoundary;
  readonly sharpness: number;
}

function validateSubdivideOptions(
  options: SubdivideOptions,
): Result<ValidatedSubdivideOptions, ModelingError> {
  const levels = requireSegments('levels', options.levels, 1);
  if (!levels.ok) return levels;
  const scheme = options.scheme ?? 'catmullClark';
  const boundary = options.boundary ?? 'edgeAndCorner';
  if (!SCHEMES.includes(scheme)) {
    return invalidArgument(`scheme is one of ${SCHEMES.join(', ')}`, {
      scheme,
    });
  }
  if (!BOUNDARIES.includes(boundary)) {
    return invalidArgument(`boundary is one of ${BOUNDARIES.join(', ')}`, {
      boundary,
    });
  }
  const sharpness = options.creaseSharpness ?? Infinity;
  if (typeof sharpness !== 'number' || Number.isNaN(sharpness) || sharpness <= 0) {
    return invalidArgument('creaseSharpness is greater than 0', {
      sharpness,
    });
  }
  return ok({ levels: levels.value, scheme, boundary, sharpness });
}

class DigestWriter {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.pos + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, Object.is(v, -0) ? 0 : v, true);
    this.pos += 8;
  }

  str(s: string): void {
    const bytes = textEncoder.encode(s);
    this.u32(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

function rustMeshBounds(store: RustEditMeshStore): { min: number[]; max: number[] } {
  const v = store.views();
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.vertexHighWater; i++) {
    if (((v.vGen[i] ?? 0) & ALIVE) === 0) continue;
    const base = i * 3;
    for (let k = 0; k < 3; k++) {
      const c = v.pos[base + k] as number;
      min[k] = Math.min(min[k] as number, c);
      max[k] = Math.max(max[k] as number, c);
    }
  }
  return { min, max };
}

function writeNameTable(w: DigestWriter, names: readonly string[]): void {
  w.u32(names.length);
  for (const name of names) w.str(name);
}

function rustSubdivideCacheKey(
  store: RustEditMeshStore,
  selectedCompact: readonly number[] | 'all',
  validated: ValidatedSubdivideOptions,
): string {
  const w = new DigestWriter();
  w.str('subdivide');
  w.str(TS_BACKEND_IDENTITY);
  w.str(validated.scheme);
  w.str(validated.boundary);
  w.u32(validated.levels);
  w.f64(validated.sharpness);
  if (selectedCompact === 'all') {
    w.u32(0xffffffff);
  } else {
    w.u32(selectedCompact.length);
    for (const idx of selectedCompact) w.u32(idx);
  }
  writeNameTable(w, store.tagNames);
  writeNameTable(w, store.labelNames);
  writeNameTable(w, store.roleNames);
  writeNameTable(w, store.materialNames);
  const v = store.views();
  const vMap = new Int32Array(v.vertexHighWater).fill(NONE);
  let vCompact = 0;
  w.u32(store.vertexCount);
  for (let i = 0; i < v.vertexHighWater; i++) {
    if (((v.vGen[i] ?? 0) & ALIVE) === 0) continue;
    vMap[i] = vCompact++;
    const base = i * 3;
    w.f64(v.pos[base] as number);
    w.f64(v.pos[base + 1] as number);
    w.f64(v.pos[base + 2] as number);
  }
  w.u32(store.faceCount);
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    w.u32(v.fLen[f] ?? 0);
    w.u32(v.fMaterial[f] ?? 0);
    w.u32(v.fLabel[f] ?? 0);
    w.u32(v.fRole[f] ?? 0);
    w.u32(v.fFlags[f] ?? 0);
    for (let t = 0; t < v.tagWords; t++) w.u32(v.fTags[f * v.tagWords + t] ?? 0);
    const start = v.fHalf[f] ?? NONE;
    if (start !== NONE) {
      let h = start;
      do {
        w.u32(vMap[v.hVert[h] ?? 0] ?? NONE);
        h = v.hNext[h] ?? NONE;
      } while (h !== start && h !== NONE);
    }
  }
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const ef = v.eFlags[e] ?? 0;
    if (ef === 0) continue;
    const a = v.hVert[e * 2] ?? NONE;
    const b = v.hVert[e * 2 + 1] ?? NONE;
    if (a === NONE || b === NONE) continue;
    w.u32(vMap[a] ?? NONE);
    w.u32(vMap[b] ?? NONE);
    w.u32(ef);
  }
  return sha256(w.finish());
}

function checkSubdivideProvenance(
  origin: Int32Array | undefined,
  outFaceCount: number,
  inputLens: Int32Array,
  chosen: ReadonlySet<number> | undefined,
  levels: number,
  backend: string,
): Result<void, ModelingError> {
  const sourceFaces = inputLens.length;
  const children = new Int32Array(sourceFaces);
  let unmapped = origin === undefined || origin.length !== outFaceCount ? outFaceCount : 0;
  if (unmapped === 0 && origin !== undefined) {
    for (let i = 0; i < origin.length; i++) {
      const src = origin[i] as number;
      if (src < 0 || src >= sourceFaces) unmapped++;
      else children[src] = (children[src] as number) + 1;
    }
  }
  const scale = subdividedFaceCount(1, 0, levels, Infinity);
  const wrong: number[] = [];
  for (let i = 0; i < sourceFaces; i++) {
    const expected = chosen === undefined || chosen.has(i) ? (inputLens[i] as number) * scale : 1;
    if ((children[i] as number) !== expected && wrong.length < 32) wrong.push(i);
  }
  if (unmapped > 0 || wrong.length > 0) {
    return modelingFailure(
      'model-op-no-effect',
      'every selected n-gon is refined into n x 4^(levels-1) faces that map back to it',
      {
        backend,
        unmappedFaces: unmapped,
        wrongFaces: wrong,
        outputFaces: outFaceCount,
      },
      'the backend broke the subdivide contract; rerun with compute: ts to compare',
    );
  }
  return ok(undefined);
}

function collectRustSubdivideSelection(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
): {
  readonly selected: number[];
  readonly selectedCompact: number[] | 'all';
  readonly chosen: ReadonlySet<number> | undefined;
  readonly inputLens: Int32Array;
  readonly totalFaces: number;
  readonly corners: number;
  readonly untouched: number;
} {
  const v = store.views();
  const aliveFaces: number[] = [];
  const faceToCompact = new Int32Array(v.faceHighWater).fill(NONE);
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    faceToCompact[f] = aliveFaces.length;
    aliveFaces.push(f);
  }
  const totalFaces = aliveFaces.length;
  const inputLens = new Int32Array(totalFaces);
  let totalCorners = 0;
  for (let i = 0; i < totalFaces; i++) {
    const len = v.fLen[aliveFaces[i] as number] ?? 0;
    inputLens[i] = len;
    totalCorners += len;
  }
  if (faces === undefined) {
    return {
      selected: aliveFaces,
      selectedCompact: 'all',
      chosen: undefined,
      inputLens,
      totalFaces,
      corners: totalCorners,
      untouched: 0,
    };
  }
  const seen = new Set<number>();
  const selected: number[] = [];
  const compact: number[] = [];
  let corners = 0;
  for (const f of faces) {
    if (f < 0 || f >= v.faceHighWater || seen.has(f)) continue;
    const ci = faceToCompact[f] ?? NONE;
    if (ci === NONE) continue;
    seen.add(f);
    selected.push(f);
    compact.push(ci);
    corners += v.fLen[f] ?? 0;
  }
  compact.sort((a, b) => a - b);
  const all = selected.length === totalFaces;
  return {
    selected,
    selectedCompact: all ? 'all' : compact,
    chosen: all ? undefined : new Set(compact),
    inputLens,
    totalFaces,
    corners,
    untouched: totalFaces - selected.length,
  };
}

/**
 * Direct Rust-authority subdivision over `RustEditMeshStore`: runs `rustExtSubdivideReport`
 * in-place with zero `EditMesh` copies and zero FXEM encode/decode round-trips while preserving
 * the exact validation, budgets, provenance checks, warnings and info report of `subdivide()`.
 */
export function subdivideOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[] | undefined,
  options: SubdivideOptions,
  context: SubdivideContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const validated = validateSubdivideOptions(options);
  if (!validated.ok) return validated;
  const { levels, scheme, boundary, sharpness } = validated.value;
  const selInfo = collectRustSubdivideSelection(store, faces);
  const predicted = subdividedFaceCount(
    selInfo.corners,
    selInfo.untouched,
    levels,
    context.faceBudget,
  );
  if (predicted > context.faceBudget) {
    return modelingFailure(
      'model-work-budget',
      `the subdivided mesh stays within ${context.faceBudget} faces`,
      { levels, corners: selInfo.corners, predicted },
      'lower levels or subdivide fewer faces',
    );
  }
  const estimate = subdividedFaceCount(selInfo.corners, selInfo.untouched, levels, Infinity);
  const workBudget = options.budget ?? context.budget ?? DEFAULT_WORK_BUDGET;
  const workUnits = estimate * 4;
  if (workUnits > workBudget) {
    return modelingFailure(
      'model-work-budget',
      `the job stays within ${workBudget} work units`,
      {
        units: workUnits,
        backend: 'ts',
        backendIdentity: TS_BACKEND_IDENTITY,
        work: workUnits,
      },
      'reduce the operand detail, raise budget.work, or use the native backend (forgeax toolchain install modeling) when it is available',
    );
  }
  const before = rustMeshBounds(store);
  const cacheKey = rustSubdivideCacheKey(store, selInfo.selectedCompact, validated.value);
  const originCapacity = estimate <= MAX_ORIGIN_CAPACITY ? estimate : 0;
  const res = rustExtSubdivideReport(store.rustMesh, selInfo.selected, {
    levels,
    scheme,
    boundary,
    ...(sharpness === Infinity ? {} : { creaseSharpness: sharpness }),
    ...(Number.isFinite(context.faceBudget) ? { faceBudget: context.faceBudget } : {}),
    tolerance: context.tolerance,
    originCapacity,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const report = res.value;
  if (originCapacity > 0) {
    const verified = checkSubdivideProvenance(
      report.origin,
      report.outFaces,
      selInfo.inputLens,
      selInfo.chosen,
      levels,
      'ts',
    );
    if (!verified.ok) return verified;
  }
  if (report.outsideAxesMask !== 0) {
    const after = rustMeshBounds(store);
    const axes = [0, 1, 2]
      .filter((k) => (report.outsideAxesMask & (1 << k)) !== 0)
      .map((k) => 'xyz'[k]);
    diagnostics.push({
      severity: 'warn',
      message: 'the subdivided surface leaves the bounds of its control cage',
      detail: { axes, before, after },
    });
  }
  if (report.volumeWarnKind === 1) {
    diagnostics.push({
      severity: 'warn',
      message:
        'Catmull-Clark changed no volume: every refined vertex is creased, pinned or on a boundary corner (the result equals a Simple subdivision)',
      detail: { volumeBefore: report.volumeBefore, volumeAfter: report.volumeAfter },
    });
  } else if (report.volumeWarnKind === 2) {
    diagnostics.push({
      severity: 'warn',
      message: 'a Simple subdivision moved the surface (its volume changed)',
      detail: { volumeBefore: report.volumeBefore, volumeAfter: report.volumeAfter },
    });
  }
  if (report.foldedCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${report.foldedCount} subdivided face(s) fold over themselves (export would reject them); add support creases where a thin smooth band meets a crease`,
      detail: {
        foldedFaces: report.foldedCount,
        at: report.foldedSites.map(([x, y, z]) => [x, y, z]),
      },
    });
  }
  diagnostics.push({
    severity: 'info',
    message: 'subdivide ran on the ts backend (baseline)',
    detail: {
      scheme,
      boundary,
      levels,
      backend: 'ts',
      backendIdentity: TS_BACKEND_IDENTITY,
      quality: 'baseline',
      cacheKey,
      metrics: {
        inputFaces: selInfo.totalFaces,
        refinedFaces: selInfo.selected.length,
        outputFaces: report.outFaces,
        outputVertices: report.outVertices,
        work: workUnits,
        ...(report.closed
          ? { volumeBefore: report.volumeBefore, volumeAfter: report.volumeAfter }
          : {}),
      },
    },
  });
  return ok({ subdivided: report.refinedFaces });
}

function bounds(mesh: EditMesh): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const v of mesh.vertices()) {
    const p = mesh.position(v);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k] as number, p[k] as number);
      max[k] = Math.max(max[k] as number, p[k] as number);
    }
  }
  return { min, max };
}

/**
 * Subdivide faces as a compute job (design 4.1): canonical FXEM in, refined FXEM and
 * per-face provenance out. Children keep the material, label, role, tags and flags of
 * their face; corner values interpolate linearly; sharp edges stay creases until their
 * sharpness (infinite by default) is used up.
 * Vertices next to unselected faces stay put, so neighbours only gain edge points.
 */
export function subdivide(
  mesh: EditMesh,
  faces: readonly number[],
  options: SubdivideOptions,
  context: SubdivideContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const validated = validateSubdivideOptions(options);
  if (!validated.ok) return validated;
  const { levels, scheme, boundary, sharpness } = validated.value;
  const compacted = mesh.compact();
  const { faceMap } = compacted;
  const selected = new Set(faces);
  const all = selected.size === mesh.faceCount;
  const indices = [...selected].map((f) => faceMap[f] as number).sort((a, b) => a - b);
  let corners = 0;
  for (const f of selected) corners += mesh.fLen[f] as number;
  const untouched = mesh.faceCount - selected.size;
  const predicted = subdividedFaceCount(corners, untouched, levels, context.faceBudget);
  if (predicted > context.faceBudget) {
    return modelingFailure(
      'model-work-budget',
      `the subdivided mesh stays within ${context.faceBudget} faces`,
      { levels, corners, predicted },
      'lower levels or subdivide fewer faces',
    );
  }
  const before = bounds(mesh);
  const closed = isClosed(mesh);
  const volumeBefore = closed ? facesVolume(mesh, mesh.faces()) : 0;
  const area = facesArea(mesh, mesh.faces());
  const input = encodeCompactedSnapshot(compacted);
  const source = compacted.mesh;
  const job = runComputeJob(
    {
      kind: 'subdivide',
      inputs: [input],
      params: {
        scheme,
        boundary,
        levels,
        faces: all ? 'all' : indices,
        ...(sharpness === Infinity ? {} : { creaseSharpness: sharpness }),
      },
    },
    tsSubdivideBackend,
    jobRunOptions(context, options),
  );
  if (!job.ok) return job;
  const result = job.value;
  const output = decodeSnapshot(result.outputs[0] ?? new Uint8Array());
  if (!output.ok) return output;
  const out = output.value;
  const outFaces = out.faces();
  const origin = (result.provenance[0] as SourceFaceProvenance | undefined)?.face;
  // Hard assertion (design 7.4): the provenance maps every output face, and each
  // refined n-gon became n x 4^(levels-1) faces while every other face stayed one.
  const chosen = all ? undefined : new Set(indices);
  const children = new Int32Array(source.faceCount);
  let unmapped = origin === undefined || origin.length !== outFaces.length ? outFaces.length : 0;
  if (unmapped === 0 && origin !== undefined) {
    for (const i of origin) {
      if (i < 0 || i >= source.faceCount) unmapped++;
      else children[i] = (children[i] as number) + 1;
    }
  }
  const scale = subdividedFaceCount(1, 0, levels, Infinity);
  const wrong: number[] = [];
  for (let i = 0; i < children.length; i++) {
    const expected = chosen === undefined || chosen.has(i) ? (source.fLen[i] as number) * scale : 1;
    if ((children[i] as number) !== expected && wrong.length < 32) wrong.push(i);
  }
  if (unmapped > 0 || wrong.length > 0) {
    return modelingFailure(
      'model-op-no-effect',
      'every selected n-gon is refined into n x 4^(levels-1) faces that map back to it',
      {
        backend: result.report.backend,
        unmappedFaces: unmapped,
        wrongFaces: wrong,
        outputFaces: outFaces.length,
      },
      'the backend broke the subdivide contract; rerun with compute: ts to compare',
    );
  }
  const slack = context.tolerance * 10;
  const after = bounds(out);
  const outside = [0, 1, 2].filter(
    (k) =>
      (after.min[k] as number) < (before.min[k] as number) - slack ||
      (after.max[k] as number) > (before.max[k] as number) + slack,
  );
  if (outside.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: 'the subdivided surface leaves the bounds of its control cage',
      detail: { axes: outside.map((k) => 'xyz'[k]), before, after },
    });
  }
  const volumeAfter = closed ? facesVolume(out, outFaces) : 0;
  const volumeChange = volumeAfter - volumeBefore;
  const volumeSlack = context.tolerance * area;
  if (closed && scheme === 'catmullClark' && Math.abs(volumeChange) <= volumeSlack) {
    diagnostics.push({
      severity: 'warn',
      message:
        'Catmull-Clark changed no volume: every refined vertex is creased, pinned or on a boundary corner (the result equals a Simple subdivision)',
      detail: { volumeBefore, volumeAfter },
    });
  }
  if (closed && scheme === 'simple' && Math.abs(volumeChange) > volumeSlack) {
    diagnostics.push({
      severity: 'warn',
      message: 'a Simple subdivision moved the surface (its volume changed)',
      detail: { volumeBefore, volumeAfter },
    });
  }
  const folded = outFaces.filter((f) => faceFolded(out, f));
  if (folded.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${folded.length} subdivided face(s) fold over themselves (export would reject them); add support creases where a thin smooth band meets a crease`,
      detail: {
        foldedFaces: folded.length,
        at: folded.slice(0, 32).map((f) => faceCentroid(out, f)),
      },
    });
  }
  const next = clearedMeshCopy(mesh);
  const written = append(next, out);
  if (!written.ok) return written;
  const refinedFaces = outFaces.length - untouched;
  diagnostics.push({
    severity: 'info',
    message: `subdivide ran on the ${result.report.backend} backend (${result.report.quality})`,
    detail: {
      scheme,
      boundary,
      levels,
      backend: result.report.backend,
      backendIdentity: result.report.backendIdentity,
      quality: result.report.quality,
      cacheKey: result.report.cacheKey,
      metrics: {
        ...result.report.metrics,
        ...(closed ? { volumeBefore, volumeAfter } : {}),
      },
    },
  });
  takeMeshState(mesh, next);
  return ok({ subdivided: refinedFaces });
}
