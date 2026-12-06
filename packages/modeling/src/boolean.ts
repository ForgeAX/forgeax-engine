import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustBooleanFullOptions,
  type RustFullOpError,
  rustMeshBooleanOpFull,
  rustMeshEncodeFxem,
  rustMeshExtractFaces,
} from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from './bevel';
import { jobTriangles, TS_BACKEND_IDENTITY, tsBackend } from './compute/boolean-ts';
import {
  type BooleanOperation,
  type ComputeBackend,
  type ComputeLocation,
  type ComputePolicy,
  computeCacheKey,
  DEFAULT_WORK_BUDGET,
  type FaceProvenance,
  runComputeJob,
  WorkMeter,
} from './compute/job';
import { type ModelingError, modelingError } from './errors';
import { decodeSnapshot, encodeSnapshot } from './fxem';
import {
  dot,
  faceCentroid,
  facesArea,
  facesVolume,
  length,
  newell,
  normalize,
  sub,
  type Tuple3,
} from './geom';
import { pointTriangleDistance } from './intersect';
import { EditMesh } from './mesh';
import {
  adoptRustMesh,
  decodeFxemToRustStore,
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from './mesh-store-rust';
import type { Attribution, OpDiagnostic, RoleCounts } from './ops';
import { mergePlanar } from './planar';

export interface BooleanOptions {
  /**
   * Labels the faces this boolean creates: operand faces get role `cutB`, the split
   * piece `piece`. Target faces, cut or not, keep their own label and role.
   */
  readonly label?: string;
  /** Tag added to the faces the operand brings in (`cutB`, and the split `piece`). */
  readonly tag?: string;
  /** Material slot of the faces that come from the operand. */
  readonly material?: string;
  /** Offset applied to the operand (Model or FXEM operands). */
  readonly translate?: Tuple3;
  /** Backend policy for this call; defaults to the session's `compute`. */
  readonly compute?: ComputePolicy;
  /**
   * What a `partial` result does: fail the operation (default) or keep it with a warning.
   * `'accept'` keeps only a closed manifold within the volume bounds whose faces do not all
   * map to a source face; an open, non-manifold or out-of-bounds result always fails.
   */
  readonly onPartial?: 'error' | 'accept';
  /** Work units for this job; defaults to the session's `budget.work`. */
  readonly budget?: number;
  /**
   * Widest sliver to collapse (meters): a result face narrower than this and than a
   * tenth of its source face is a remainder the cut left beside a feature of the other
   * operand. Defaults to 1/1000 of the operands' bounding diagonal; 0 keeps every
   * remainder except degenerate ones (a few tolerances wide).
   */
  readonly slivers?: number;
  /**
   * What joining a detail part does (BK46, `m.markRole`). It applies only to a session or
   * FXEM operand whose faces are all `detail`, joined to a target that is not all `detail`
   * (detail assemblies weld): `weld` (default) is the plain boolean, `float` (union) adds the
   * operand as separate floating shells, `omit` leaves it out. A difference treats `float` as
   * `weld`: a cut stays a real cut. Floating shells ride every later boolean untouched (a
   * union carries the operand's too; other operations drop the operand's).
   */
  readonly details?: 'weld' | 'float' | 'omit';
}

export interface BooleanContext {
  readonly tolerance: number;
  readonly policy: ComputePolicy;
  readonly native?: ComputeBackend;
  readonly signal?: { readonly aborted: boolean };
  readonly budget?: number;
}

const STRAY_REACH = 1e-2;

/** Copy faces with their attributes, corner values and edge intent into a new mesh. */
export function extractFaces(mesh: EditMesh, faces: readonly number[]): EditMesh {
  const faceMap: number[] = [];
  const synced = syncTsToRust(mesh, { domain: 'face', ids: faceMap });
  if (!synced.ok) throw new Error(synced.error.message);
  const store = synced.value;
  try {
    const rustFaces: number[] = [];
    for (const f of faces) {
      const rf = faceMap[f];
      if (rf !== undefined) rustFaces.push(rf);
    }
    const extracted = rustMeshExtractFaces(store.rustMesh, rustFaces);
    if (!extracted.ok) throw new Error(extracted.error.reason);
    const outStore = adoptRustMesh(extracted.value.mesh, extracted.value.names);
    try {
      const out = new EditMesh();
      const copied = syncRustToTs(outStore, out);
      if (!copied.ok) throw new Error(copied.error.message);
      out.reserveTagWords(mesh.tagWords);
      return out;
    } finally {
      outStore.dispose();
    }
  } finally {
    store.dispose();
  }
}

function enrichBooleanDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
  cacheKey: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (detail === undefined || detail.backend !== 'ts') return detail;
  return {
    ...detail,
    backendIdentity: TS_BACKEND_IDENTITY,
    ...(cacheKey === undefined ? {} : { cacheKey }),
  };
}

function mapBooleanFullError(
  error: RustFullOpError,
  budget: number,
  cacheKey: string | undefined,
): ModelingError {
  const mapped = fullOpErrorToModelingError(error);
  if (error.code === 'model-work-budget' && (error.hint ?? '').length === 0) {
    const meter = new WorkMeter(budget);
    meter.spend(Math.max(1, budget + 1));
    if (meter.failure !== undefined) {
      return modelingError(
        mapped.code,
        mapped.expected,
        { ...meter.failure.detail, ...mapped.detail },
        meter.failure.hint,
      );
    }
  }
  if (error.code === 'model-partial' && mapped.detail?.backend === 'ts') {
    return modelingError(
      mapped.code,
      mapped.expected,
      enrichBooleanDetail(mapped.detail, cacheKey),
      mapped.hint,
    );
  }
  return mapped;
}

function buildBooleanFullOptions(
  targetStore: RustEditMeshStore,
  operation: BooleanOperation,
  options: BooleanOptions,
  attribution: Attribution,
  tolerance: number,
  budget: number,
  operandFaces: readonly number[] | undefined,
): RustBooleanFullOptions {
  const labelName =
    attribution.label !== 0
      ? (targetStore.labelNames[attribution.label] ?? options.label)
      : options.label;
  const tagName =
    attribution.tag >= 0 ? (targetStore.tagNames[attribution.tag] ?? options.tag) : options.tag;
  return {
    operation,
    tolerance,
    workBudget: budget,
    ...(options.translate === undefined ? {} : { translate: options.translate }),
    ...(options.material === undefined ? {} : { material: options.material }),
    ...(labelName === undefined || labelName.length === 0 ? {} : { label: labelName }),
    ...(tagName === undefined || tagName.length === 0 ? {} : { tag: tagName }),
    ...(options.onPartial === undefined ? {} : { onPartial: options.onPartial }),
    ...(options.slivers === undefined ? {} : { slivers: options.slivers }),
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(operandFaces === undefined ? {} : { operandFaces }),
  };
}

function canonicalizeRustStore(store: RustEditMeshStore): Result<RustEditMeshStore, ModelingError> {
  const encoded = rustMeshEncodeFxem(store.rustMesh, {
    tags: store.tagNames,
    labels: store.labelNames,
    roles: store.roleNames,
    materials: store.materialNames,
    tagWords: store.views().tagWords,
  });
  if (!encoded.ok) return err(kernelErrorToModelingError(encoded.error));
  return decodeFxemToRustStore(encoded.value);
}

/**
 * Execute the full-contract boolean operator directly on live `RustEditMeshStore` handles via
 * `rustMeshBooleanOpFull`, mutating `targetStore` in place on success and syncing its JS name
 * tables. Shared by `Model.{union,difference,intersection,splitBy}` and `booleanOp`.
 */
export function booleanFullOnRustStore(
  targetStore: RustEditMeshStore,
  operandStore: RustEditMeshStore | undefined,
  operation: BooleanOperation,
  options: BooleanOptions,
  attribution: Attribution,
  context: BooleanContext,
  diagnostics: OpDiagnostic[],
  operandFaces?: readonly number[],
  cacheKey?: string,
): Result<RoleCounts, ModelingError> {
  if (context.signal?.aborted === true) {
    return err(
      modelingError('model-cancelled', 'the job finished before cancellation', {
        kind: 'boolean',
      }),
    );
  }
  const budget = options.budget ?? context.budget ?? DEFAULT_WORK_BUDGET;
  const fullOpts = buildBooleanFullOptions(
    targetStore,
    operation,
    options,
    attribution,
    context.tolerance,
    budget,
    operandFaces,
  );
  // Canonicalize operand into deterministic FXEM vertex/face order before Rust cavity_fault /
  // BSP evaluation (`boolean_full.rs` compacts target and operand before BSP, but runs operand
  // cavity_fault prior to compaction).
  let workOperand = operandStore;
  let ownedOperand: RustEditMeshStore | undefined;
  if (operandStore !== undefined && operandStore.faceCount > 0) {
    const canonB = canonicalizeRustStore(operandStore);
    if (!canonB.ok) return canonB;
    workOperand = canonB.value;
    ownedOperand = canonB.value;
  }
  try {
    const raw = rustMeshBooleanOpFull(targetStore.rustMesh, workOperand?.rustMesh, fullOpts);
    if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
    if (!raw.value.ok) return err(mapBooleanFullError(raw.value.error, budget, cacheKey));
    const report = raw.value.value;
    targetStore.syncNamesFromRust(report.names);
    for (const d of report.diagnostics) {
      const detail = enrichBooleanDetail(d.detail, cacheKey);
      diagnostics.push({
        severity: d.severity,
        message: d.message,
        ...(detail === undefined ? {} : { detail }),
      });
    }
    return ok({ ...report.roles });
  } finally {
    ownedOperand?.dispose();
  }
}

function nativeCapabilityUnavailable(): Result<RoleCounts, ModelingError> {
  return err(
    modelingError(
      'model-capability-unavailable',
      "a native backend for 'boolean' jobs is installed",
      { kind: 'boolean', policy: 'native' },
      'install the modeling toolchain (forgeax toolchain install modeling), or omit compute / use compute: auto',
    ),
  );
}

// ---- Injected Custom ComputeBackend Hook (for host-injected native backends & falsifiers) ---

function meshBoundsOf(m: EditMesh, min: Tuple3, max: Tuple3): void {
  for (const v of m.vertices()) {
    const p = m.position(v);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k] as number, p[k] as number);
      max[k] = Math.max(max[k] as number, p[k] as number);
    }
  }
}

function nativeStrayVertex(
  result: EditMesh,
  sources: readonly [EditMesh, EditMesh],
  operation: BooleanOperation,
): Tuple3 | undefined {
  const min: Tuple3 = [Infinity, Infinity, Infinity];
  const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
  meshBoundsOf(sources[0], min, max);
  if (operation === 'union') meshBoundsOf(sources[1], min, max);
  const slack = STRAY_REACH * length(sub(max, min));
  for (const v of result.vertices()) {
    const p = result.position(v);
    for (let k = 0; k < 3; k++) {
      if (
        (p[k] as number) < (min[k] as number) - slack ||
        (p[k] as number) > (max[k] as number) + slack
      ) {
        return p;
      }
    }
  }
  return undefined;
}

function nativeFaceOnSource(
  result: EditMesh,
  face: number,
  source: EditMesh,
  sourceFace: number,
  trisFor: (opIdx: number, sf: number) => readonly number[][] | undefined,
  opIdx: number,
  tolerance: number,
): boolean {
  const outline = source.faceVertices(sourceFace).map((v) => source.position(v));
  const normal = normalize(newell(outline));
  const origin = outline[0] as Tuple3;
  const inPlane = (p: Tuple3) => Math.abs(dot(sub(p, origin), normal)) <= tolerance;
  const vertices = result.faceVertices(face).map((v) => result.position(v));
  const centroid = faceCentroid(result, face);
  if (outline.every(inPlane)) {
    return vertices.every(inPlane) && inPlane(centroid);
  }
  const sourceTris = trisFor(opIdx, sourceFace);
  if (sourceTris !== undefined && sourceTris.length > 0) {
    const tris = sourceTris.map((tri) =>
      tri.map((h) => source.position(source.hVert[h] as number)),
    );
    const onTri = (p: Tuple3) => tris.some((tri) => pointTriangleDistance(p, tri) <= tolerance);
    return vertices.every(onTri) && onTri(centroid);
  }
  return false;
}

function checkNativeVolume(
  operation: BooleanOperation,
  pieces: readonly (readonly number[])[],
  next: EditMesh,
  sources: readonly [EditMesh, EditMesh],
  roles: RoleCounts,
  tolerance: number,
  locations: ComputeLocation[],
): Result<void, ModelingError> {
  const volA = facesVolume(sources[0], sources[0].faces());
  const volB = facesVolume(sources[1], sources[1].faces());
  const slack =
    tolerance *
    (facesArea(sources[0], sources[0].faces()) + facesArea(sources[1], sources[1].faces()));
  const volumes = pieces.map((faces) => facesVolume(next, faces));
  const resultVol = volumes[0] ?? 0;
  const outside = (v: number, lo: number, hi: number) => v < lo - slack || v > hi + slack;
  const pushVol = (detail: Record<string, unknown>) => {
    const min: Tuple3 = [Infinity, Infinity, Infinity];
    const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
    meshBoundsOf(next, min, max);
    locations.push({
      reason: 'volume',
      position: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
      detail,
    });
  };
  if (operation === 'difference') {
    if ((pieces[0]?.length ?? 0) === 0) {
      return err(
        modelingError(
          'model-degenerate',
          'the difference leaves part of the target outside the operand',
          {},
        ),
      );
    }
    if ((roles.cutB ?? 0) === 0) {
      return err(
        modelingError('model-op-no-effect', 'the operand removes material from the target', {}),
      );
    }
    if (outside(resultVol, volA - volB, volA))
      pushVol({ resultVolume: resultVol, volumeA: volA, volumeB: volB });
  } else if (operation === 'union') {
    if (outside(resultVol, Math.max(volA, volB), volA + volB)) {
      pushVol({ resultVolume: resultVol, volumeA: volA, volumeB: volB });
    }
  } else if (operation === 'intersection') {
    if ((pieces[0]?.length ?? 0) === 0) {
      return err(modelingError('model-op-no-effect', 'the operands overlap', {}));
    }
    if (outside(resultVol, 0, Math.min(volA, volB))) {
      pushVol({ resultVolume: resultVol, volumeA: volA, volumeB: volB });
    }
  } else if (operation === 'split') {
    if ((pieces[1]?.length ?? 0) === 0) {
      return err(modelingError('model-op-no-effect', 'the operand overlaps the target', {}));
    }
    if (outside((volumes[0] ?? 0) + (volumes[1] ?? 0), volA, volA))
      pushVol({ volumes, volumeA: volA });
  }
  return ok(undefined);
}

function collectNativePieces(
  next: EditMesh,
  outputs: readonly Uint8Array[],
  provenance: readonly FaceProvenance[],
  sources: readonly [EditMesh, EditMesh],
  operation: BooleanOperation,
  attribution: Attribution,
  tolerance: number,
  locations: ComputeLocation[],
): Result<{ readonly pieces: number[][]; readonly roles: RoleCounts }, ModelingError> {
  const pieces: number[][] = [];
  const roles: RoleCounts = { cutB: 0 };
  const cutB = attribution.label === 0 ? 0 : next.nameIndex(next.roleNames, 'cutB');
  const piece = attribution.label === 0 ? 0 : next.nameIndex(next.roleNames, 'piece');
  const cachedTris: ((number[][] | undefined)[] | undefined)[] = [undefined, undefined];
  const trisFor = (opIdx: number, sf: number): readonly number[][] | undefined => {
    let list = cachedTris[opIdx];
    if (list === undefined) {
      list = jobTriangles(sources[opIdx] as EditMesh);
      cachedTris[opIdx] = list;
    }
    return list[sf];
  };
  for (const [i, bytes] of outputs.entries()) {
    const dec = decodeSnapshot(bytes);
    if (!dec.ok) return dec;
    const out = dec.value;
    const prov = provenance[i] as FaceProvenance;
    const vMap = new Map<number, number>();
    for (const v of out.vertices()) vMap.set(v, next.addVertex(...out.position(v)));
    const pieceFaces: number[] = [];
    const faceSource = new Map<number, string>();
    const isPiece = operation === 'split' && i === 1;
    for (const r of out.faces()) {
      const added = next.addFace(out.faceVertices(r).map((v) => vMap.get(v) as number));
      if (!added.ok) continue;
      const g = added.value;
      pieceFaces.push(g);
      faceSource.set(g, `${prov.operand[r] as number}:${prov.face[r] as number}`);
    }
    const merged = mergePlanar(
      next,
      pieceFaces,
      (f) => faceSource.get(f) as string,
      tolerance * 10,
    );
    if (!merged.ok) return merged;
    const finalFaces = merged.value.faces;
    for (const g of finalFaces) {
      const key = faceSource.get(merged.value.origin.get(g) ?? g) ?? '0:0';
      const [opIdx, sf] = key.split(':').map(Number) as [number, number];
      if (
        !nativeFaceOnSource(next, g, sources[opIdx] as EditMesh, sf, trisFor, opIdx, tolerance * 10)
      ) {
        if (locations.length < 32) {
          locations.push({
            reason: 'unmapped-face',
            position: faceCentroid(next, g),
            detail: { face: g },
          });
        }
      }
      const role = isPiece ? 'piece' : opIdx === 1 ? 'cutB' : undefined;
      if (role === undefined) continue;
      roles[role] = (roles[role] ?? 0) + 1;
      if (attribution.label !== 0) {
        next.fLabel[g] = attribution.label;
        next.fRole[g] = role === 'piece' ? piece : cutB;
      }
      if (attribution.tag >= 0) next.addTag(g, attribution.tag);
    }
    pieces.push(finalFaces);
  }
  return ok({ pieces, roles });
}

function runInjectedNativeBoolean(
  mesh: EditMesh,
  operation: BooleanOperation,
  operand: { readonly mesh: EditMesh } | { readonly faces: readonly number[] },
  options: BooleanOptions,
  attribution: Attribution,
  context: BooleanContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const a =
    'faces' in operand
      ? extractFaces(
          mesh,
          mesh.faces().filter((f) => !operand.faces.includes(f)),
        )
      : mesh;
  const b = 'faces' in operand ? extractFaces(mesh, operand.faces) : operand.mesh;
  const inputs = [encodeSnapshot(a), encodeSnapshot(b)];
  const decA = decodeSnapshot(inputs[0] as Uint8Array);
  if (!decA.ok) return decA;
  const decB = decodeSnapshot(inputs[1] as Uint8Array);
  if (!decB.ok) return decB;
  const sources: readonly [EditMesh, EditMesh] = [decA.value, decB.value];
  const job = runComputeJob(
    { kind: 'boolean', inputs, params: { operation, tolerance: context.tolerance } },
    tsBackend,
    {
      policy: options.compute ?? context.policy,
      ...(context.native === undefined ? {} : { native: context.native }),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...((options.budget ?? context.budget) === undefined
        ? {}
        : { budget: (options.budget ?? context.budget) as number }),
    },
  );
  if (!job.ok) return job;
  const next = mesh.clone();
  for (const f of next.faces()) next.removeFace(f);
  for (const v of next.vertices()) next.removeVertex(v);
  const locations: ComputeLocation[] = [...job.value.locations];
  const collected = collectNativePieces(
    next,
    job.value.outputs,
    job.value.provenance,
    sources,
    operation,
    attribution,
    context.tolerance,
    locations,
  );
  if (!collected.ok) return collected;
  const volOk = checkNativeVolume(
    operation,
    collected.value.pieces,
    next,
    sources,
    collected.value.roles,
    context.tolerance,
    locations,
  );
  if (!volOk.ok) return volOk;
  if (!locations.some((l) => l.reason === 'volume')) {
    const stray = nativeStrayVertex(next, sources, operation);
    if (stray !== undefined) {
      return err(
        modelingError('model-internal', 'every result vertex lies within the operand bounds', {
          guard: 'locality',
          operation,
          vertex: stray,
        }),
      );
    }
  }
  const status = job.value.status === 'partial' || locations.length > 0 ? 'partial' : 'ok';
  const summary = {
    operation,
    status,
    backend: job.value.report.backend,
    backendIdentity: job.value.report.backendIdentity,
    quality: job.value.report.quality,
    cacheKey: job.value.report.cacheKey,
    metrics: job.value.report.metrics,
  };
  if (status === 'partial') {
    const broken = locations.length === 0 || locations.some((l) => l.reason !== 'unmapped-face');
    if ((options.onPartial ?? 'error') === 'error' || broken) {
      return err(
        modelingError(
          'model-partial',
          broken
            ? `the ${operation} result is a closed manifold within the operands' volume bounds`
            : `the ${operation} result is a closed manifold whose faces all map to their sources`,
          { ...summary, locations: locations.slice(0, 32) },
        ),
      );
    }
  }
  diagnostics.push({
    severity: 'info',
    message: `${operation} ran on the ${job.value.report.backend} backend (${job.value.report.quality})`,
    detail: summary,
  });
  mesh.assign(next);
  return ok(collected.value.roles);
}

/**
 * The boolean operator front end (design 8.1): executes the full-contract CSG boolean in
 * Rust (`rustMeshBooleanOpFull`) on synced `RustEditMeshStore` handles, preserving exact
 * preconditions, provenance, n-gon merging, sliver collapse, volume/locality guards, and
 * diagnostics.
 */
export function booleanOp(
  mesh: EditMesh,
  operation: BooleanOperation,
  operand: { readonly mesh: EditMesh } | { readonly faces: readonly number[] },
  options: BooleanOptions,
  attribution: Attribution,
  context: BooleanContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const effectivePolicy = options.compute ?? context.policy;
  if (effectivePolicy === 'native' && context.native === undefined) {
    return nativeCapabilityUnavailable();
  }
  if (context.native !== undefined && effectivePolicy !== 'ts') {
    return runInjectedNativeBoolean(
      mesh,
      operation,
      operand,
      options,
      attribution,
      context,
      diagnostics,
    );
  }
  const faceMap: number[] = [];
  const targetSynced =
    'faces' in operand ? syncTsToRust(mesh, { domain: 'face', ids: faceMap }) : syncTsToRust(mesh);
  if (!targetSynced.ok) return targetSynced;
  const targetStore = targetSynced.value;
  let operandStore: RustEditMeshStore | undefined;
  let operandFaces: number[] | undefined;
  try {
    if ('faces' in operand) {
      operandFaces = [];
      for (const f of operand.faces) {
        const rf = faceMap[f];
        if (rf !== undefined) operandFaces.push(rf);
      }
    } else {
      const opSynced = syncTsToRust(operand.mesh);
      if (!opSynced.ok) return opSynced;
      operandStore = opSynced.value;
    }
    const cacheInputs =
      'faces' in operand
        ? [encodeSnapshot(mesh), new Uint8Array(new Uint32Array(operandFaces ?? []).buffer)]
        : [encodeSnapshot(mesh), encodeSnapshot(operand.mesh)];
    const cacheKey = computeCacheKey(
      { kind: 'boolean', inputs: cacheInputs, params: { operation, tolerance: context.tolerance } },
      TS_BACKEND_IDENTITY,
    );
    const res = booleanFullOnRustStore(
      targetStore,
      operandStore,
      operation,
      options,
      attribution,
      context,
      diagnostics,
      operandFaces,
      cacheKey,
    );
    if (!res.ok) return res;
    const copied = syncRustToTs(targetStore, mesh);
    if (!copied.ok) return copied;
    return res;
  } finally {
    operandStore?.dispose();
    targetStore.dispose();
  }
}
