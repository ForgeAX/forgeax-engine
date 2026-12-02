import { err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  editModelingIntent,
  type KernelDeformReport,
  type KernelError,
  type ModelingIntent,
  rustBuildTube,
  rustExtApplyDraftPrism,
  rustExtArapReport,
  rustExtBendReport,
  rustExtBridgeReport,
  rustExtCleanupPlanar,
  rustExtCleanupQuadsReport,
  rustExtCleanupSliversReport,
  rustExtCurveDeformReport,
  rustExtDisconnect,
  rustExtDissolveReport,
  rustExtDuplicate,
  rustExtExtrudePolygonFull,
  rustExtHausdorff,
  rustExtImplicitSmoothReport,
  rustExtLatticeReport,
  rustExtLiftAsset,
  rustExtLoopCutReport,
  rustExtOrientReport,
  rustExtPlaneCutReport,
  rustExtPolygon3,
  rustExtQuality,
  rustExtResolveTJunctionsReport,
  rustExtShrinkwrapReport,
  rustExtSkinBind,
  rustExtSmoothReport,
  rustExtSoftTransform,
  rustExtSpherizeFull,
  rustExtSplitEdgesReport,
  rustExtTaperReport,
  rustExtTransformVerts,
  rustExtTriangulateReport,
  rustExtTwistReport,
  rustExtUvOverlaps,
  rustExtWeldReport,
} from '@forgeax/modeling-kernel';
import { CREASE_INFINITE, CREASE_STEPS, flagSharpness } from './crease';
import { pathFrames, samplePath } from './curve';
import type { CutPlane, PlaneCutOptions } from './cut';
import {
  type BendOptions,
  type CurveDeformOptions,
  type LatticeOptions,
  type SmoothOptions,
  smoothSettings,
  type TaperOptions,
  type TwistOptions,
} from './deform';
import type {
  ArapHandle,
  ArapOptions,
  DeformSolverOptions,
  ImplicitSmoothOptions,
  PinRule,
} from './deform-solve';
import { cos, sin } from './dmath';
import type { ApplyDraftOptions } from './draft';
import { type ModelingError, modelingError } from './errors';
import { checkFalloff } from './falloff';
import {
  type Axis,
  length,
  normalize,
  type SignedAxis,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import { type CornerChannelName, type EditMesh, NONE } from './mesh';
import type { EditMeshSoaViews } from './mesh-store';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  resolveAuthorSelector,
} from './mesh-store-rust';
import { resolveRustFaces } from './model-rust';
import {
  type Attribution,
  type OpDiagnostic,
  type RepairSink,
  type RoleCounts,
  requirePositive,
  requireSegments,
} from './ops';
import { convexPartition } from './polygon2d';
import { type ExtrudePolygonOptions, type PolygonOptions, readExtrusionDomain } from './primitives';
import { type FaceSelector, Selector, type VertSelector } from './selectors';
import type { ShrinkwrapOptions } from './shrinkwrap';
import { checkTransform, type SoftOptions, type WeightedTransform } from './soft';
import type { SpherizeOptions } from './spherize';
import type { Tube } from './sweep';

const ALIVE = 0x80000000;

const SIGNED_AXIS_ID: Record<SignedAxis, number> = {
  '+x': 0,
  '-x': 1,
  '+y': 2,
  '-y': 3,
  '+z': 4,
  '-z': 5,
};

function axisId(axis: Axis): number {
  return axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
}

function internRoles(store: RustEditMeshStore, attribution: Attribution, roles: readonly string[]) {
  if (attribution.label === 0) return;
  for (const role of roles) store.internRole(role);
}

export function resolveRustTargetVertices(
  store: RustEditMeshStore,
  target: FaceSelector | VertSelector | undefined,
): Result<number[], ModelingError> {
  const v = store.views();
  if (target === undefined) {
    const out: number[] = [];
    for (let i = 0; i < v.vertexHighWater; i++) {
      if (((v.vGen[i] ?? 0) & ALIVE) !== 0) out.push(i);
    }
    return ok(out);
  }
  if (target.domain === 'vert') {
    return store.resolveSelector(target as VertSelector);
  }
  const fRes = store.resolveSelector(target as FaceSelector);
  if (!fRes.ok) return fRes;
  const seen = new Set<number>();
  for (const f of fRes.value) {
    const start = v.fHalf[f] ?? -1;
    let h = start;
    if (h < 0) continue;
    do {
      seen.add(v.hVert[h] ?? 0);
      h = v.hNext[h] ?? -1;
    } while (h >= 0 && h !== start);
  }
  return ok([...seen].sort((a, b) => a - b));
}

function appendSurfaceTriangles(positions: number[], indices: number[], loop: number[]): void {
  const triangles = triangulateLoop(
    loop.map(
      (v): Tuple3 => [
        positions[v * 3] as number,
        positions[v * 3 + 1] as number,
        positions[v * 3 + 2] as number,
      ],
    ),
  );
  if (triangles === undefined) return;
  for (const i of triangles) indices.push(loop[i] as number);
}

export function triangulateRustStoreFaces(
  store: RustEditMeshStore,
  faceIds?: readonly number[],
): { readonly positions: Float64Array; readonly indices: Uint32Array } {
  const v = store.views();
  const posList: number[] = [];
  const idxList: number[] = [];
  const vMap = new Map<number, number>();
  const addVert = (vi: number): number => {
    const prev = vMap.get(vi);
    if (prev !== undefined) return prev;
    const next = posList.length / 3;
    posList.push(v.pos[vi * 3] ?? 0, v.pos[vi * 3 + 1] ?? 0, v.pos[vi * 3 + 2] ?? 0);
    vMap.set(vi, next);
    return next;
  };
  const visitFace = (f: number) => {
    const start = v.fHalf[f] ?? -1;
    if (start < 0) return;
    const loop: number[] = [];
    let h = start;
    do {
      loop.push(addVert(v.hVert[h] ?? 0));
      h = v.hNext[h] ?? -1;
    } while (h >= 0 && h !== start);
    appendSurfaceTriangles(posList, idxList, loop);
  };
  if (faceIds !== undefined) {
    for (const f of faceIds) visitFace(f);
  } else {
    for (let f = 0; f < v.faceHighWater; f++) {
      if (((v.fGen[f] ?? 0) & ALIVE) !== 0) visitFace(f);
    }
  }
  return { positions: Float64Array.from(posList), indices: Uint32Array.from(idxList) };
}

export function triangulateEditMeshFaces(mesh: EditMesh): {
  readonly positions: Float64Array;
  readonly indices: Uint32Array;
} {
  const posList: number[] = [];
  const idxList: number[] = [];
  const vMap = new Map<number, number>();
  for (const f of mesh.faces()) {
    const verts = mesh.faceVertices(f);
    const loop = verts.map((vi) => {
      const prev = vMap.get(vi);
      if (prev !== undefined) return prev;
      const next = posList.length / 3;
      const p = mesh.position(vi);
      posList.push(p[0], p[1], p[2]);
      vMap.set(vi, next);
      return next;
    });
    appendSurfaceTriangles(posList, idxList, loop);
  }
  return { positions: Float64Array.from(posList), indices: Uint32Array.from(idxList) };
}

const NEAREST_PAIR_LIMIT = 4096;

function nearestVertexPair(store: RustEditMeshStore): number | undefined {
  const views = store.views();
  const verts: number[] = [];
  for (let v = 0; v < views.vertexHighWater; v++) {
    if (((views.vGen[v] ?? 0) & 0x80000000) !== 0) verts.push(v);
  }
  if (verts.length < 2 || verts.length > NEAREST_PAIR_LIMIT) return undefined;
  let best = Infinity;
  const pos = views.pos;
  for (let i = 0; i < verts.length; i++) {
    const a = (verts[i] as number) * 3;
    const ax = pos[a] ?? 0;
    const ay = pos[a + 1] ?? 0;
    const az = pos[a + 2] ?? 0;
    for (let j = i + 1; j < verts.length; j++) {
      const b = (verts[j] as number) * 3;
      const dx = (pos[b] ?? 0) - ax;
      const dy = (pos[b + 1] ?? 0) - ay;
      const dz = (pos[b + 2] ?? 0) - az;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < best) best = d;
    }
  }
  return best;
}

export function rustWeld(
  store: RustEditMeshStore,
  distance: number,
  repair: RepairSink,
): Result<RoleCounts, ModelingError> {
  const res = rustExtWeldReport(store.rustMesh, distance);
  if (!res.ok) {
    if (res.error.code === 'kernel-op-no-effect') {
      return err(
        modelingError(
          'model-op-no-effect',
          `weld merges at least one vertex pair within ${distance} m`,
          { distance, nearest: nearestVertexPair(store) },
          'raise distance above detail.nearest, or drop the weld',
        ),
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  if (res.value.merged === 0) {
    return err(
      modelingError(
        'model-op-no-effect',
        `weld merges at least one vertex pair within ${distance} m`,
        { distance, nearest: nearestVertexPair(store) },
        'raise distance above detail.nearest, or drop the weld',
      ),
    );
  }
  repair({
    op: 'weld',
    changed: res.value.merged,
    sites: res.value.sites.map((site) => ({
      at: [site.at[0], site.at[1], site.at[2]] as Tuple3,
      deviation: site.deviation,
    })),
    collapsedFaces: res.value.collapsed,
  });
  return ok({});
}

export function applyModelIntent(
  read: () => Pick<EditMeshSoaViews, 'fFlags' | 'eFlags' | 'hFace'>,
  domain: 'face' | 'edge',
  ids: readonly number[],
  edit: ModelingIntent,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const flags = domain === 'face' ? 'fFlags' : 'eFlags';
  const source = read()[flags];
  // An empty selection can still report how a requested crease would be quantized.
  const values = ids.length > 0 ? Uint8Array.from(ids, (id) => source[id] ?? 0) : new Uint8Array(1);
  const result = editModelingIntent(values, edit);
  if (!result.ok) return err(kernelErrorToModelingError(result.error));
  const current = read();
  for (const [i, id] of ids.entries()) current[flags][id] = values[i] as number;

  if (edit.kind === 'role') return ok({ [edit.role]: ids.length });
  if (edit.kind === 'float') return ok({ [edit.enabled ? 'float' : 'unfloat']: ids.length });
  if (edit.kind === 'crease' && edit.sharpness > 0 && edit.sharpness < CREASE_INFINITE) {
    const { sharpness } = edit;
    let boundaryEdges = 0;
    for (const e of ids) {
      if (current.hFace[e * 2] === NONE || current.hFace[e * 2 + 1] === NONE) boundaryEdges++;
    }
    if (boundaryEdges > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `${boundaryEdges} open-boundary edges are always infinitely sharp; sharpness ${sharpness} has no effect on them`,
        detail: { sharpness, boundaryEdges },
      });
    }
    const stored = flagSharpness(values[0] as number);
    if (stored !== sharpness) {
      diagnostics.push({
        severity: 'warn',
        message: `sharpness ${sharpness} is stored as ${stored} (steps of 1/${CREASE_STEPS})`,
        detail: { sharpness, stored },
      });
    }
  }
  return ok({ edges: ids.length });
}

export function rustOrient(
  store: RustEditMeshStore,
  faces: readonly number[],
): Result<RoleCounts, ModelingError> {
  const result = rustExtOrientReport(store.rustMesh, faces);
  return result.ok ? ok(result.value) : err(kernelErrorToModelingError(result.error));
}

export function rustTriangulate(
  store: RustEditMeshStore,
  faces: readonly number[],
): Result<RoleCounts, ModelingError> {
  const res = rustExtTriangulateReport(store.rustMesh, faces);
  if (!res.ok) {
    const failure = kernelErrorToModelingError(res.error);
    if (failure.code !== 'model-degenerate') return err(failure);
    return err(
      modelingError(
        failure.code,
        failure.expected,
        failure.detail,
        'the face overlaps itself in its best-fit plane; split or rebuild it',
      ),
    );
  }
  if (res.value.triangulated === 0) {
    return err(
      modelingError('model-op-no-effect', 'the selection has a face with more than 3 corners', {
        faces: faces.length,
      }),
    );
  }
  return ok(res.value);
}

export function rustDissolve(
  store: RustEditMeshStore,
  edges: readonly number[],
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const res = rustExtDissolveReport(store.rustMesh, edges, tolerance);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const { dissolvedEdges, merged, swept, sweptSharp, bent } = res.value;
  if (swept > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${swept} unselected interior edge(s) of the merged groups were removed too (${sweptSharp} sharp)`,
      detail: { edges: swept, sharp: sweptSharp },
    });
  }
  if (bent > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${bent} merged face(s) are non-planar; export triangulates them in their best-fit plane`,
      detail: { faces: bent },
    });
  }
  return ok({ dissolvedEdges, merged });
}

export function rustSplit(
  store: RustEditMeshStore,
  edges: readonly number[],
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const res = rustExtSplitEdgesReport(store.rustMesh, edges);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (res.value.joinedEdges > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${res.value.joinedEdges} selected edge(s) stayed joined: their cut neither reaches a boundary nor closes a loop`,
      detail: { edges: res.value.joinedEdges },
    });
  }
  return ok({ splitVertices: res.value.splitVertices });
}

export function rustCleanupPlanar(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
  tolerance: number,
): Result<RoleCounts, ModelingError> {
  const ids = resolveRustFaces(store, faces);
  if (!ids.ok) return ids;
  const res = rustExtCleanupPlanar(store.rustMesh, ids.value, tolerance);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (res.value.mergedGroups === 0 && res.value.removedVertices === 0) {
    return err(
      modelingError(
        'model-op-no-effect',
        'cleanup.planar merges coplanar faces or removes a collinear vertex',
        { faces: ids.value.length },
        'the faces are already maximal n-gons; faces with different tags, slots or origins never merge',
      ),
    );
  }
  return ok(res.value);
}

export function rustCleanupQuads(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
  options: { readonly maxAngle?: number; readonly maxPlanarity?: number },
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const ids = resolveRustFaces(store, faces);
  if (!ids.ok) return ids;
  const maxAngle = options.maxAngle ?? 15;
  const maxPlanarity = options.maxPlanarity ?? 0.02;
  if (!(maxAngle >= 0 && maxAngle < 90)) {
    return err(modelingError('model-invalid-argument', 'maxAngle is in [0, 90)', { maxAngle }));
  }
  if (!(maxPlanarity >= 0 && Number.isFinite(maxPlanarity))) {
    return err(
      modelingError('model-invalid-argument', 'maxPlanarity is finite and >= 0', { maxPlanarity }),
    );
  }
  const res = rustExtCleanupQuadsReport(store.rustMesh, ids.value, maxAngle, maxPlanarity);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const rep = res.value;
  if (rep.paired === 0) {
    return err(
      modelingError(
        'model-op-no-effect',
        'cleanup.quads pairs at least two triangles',
        { faces: ids.value.length },
        'raise maxAngle or maxPlanarity; sharp edges, seams and attribute borders never pair',
      ),
    );
  }
  diagnostics.push({
    severity: 'info',
    message: `cleanup.quads made ${rep.paired} quad(s)`,
    detail: {
      paired: rep.paired,
      quads: rep.quads,
      triangles: rep.triangles,
      polygons: rep.polygons,
      quadAreaRatio: rep.quadAreaRatio,
      planarityP99: rep.planarityP99,
      regularValence: rep.regularValence,
      highValence: rep.highValence,
    },
  });
  return ok({ quads: rep.paired });
}

export function rustCleanupSlivers(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
  options: { readonly width: number; readonly quiet?: boolean },
  tolerance: number,
  diagnostics: OpDiagnostic[],
  repair: RepairSink,
): Result<RoleCounts, ModelingError> {
  const width = options?.width;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
    return err(modelingError('model-invalid-argument', 'width is a finite length > 0', { width }));
  }
  const ids = resolveRustFaces(store, faces);
  if (!ids.ok) return ids;
  const res = rustExtCleanupSliversReport(store.rustMesh, ids.value, width, tolerance);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const rep = res.value;
  if (rep.found === 0 && options.quiet === true) {
    diagnostics.push({
      severity: 'info',
      message: `cleanup.slivers found no face narrower than ${width} m`,
      detail: { width, faces: ids.value.length },
    });
    repair({ op: 'cleanup.slivers', changed: 0, sites: [], found: 0, kept: [], keptCount: 0 });
    return ok({});
  }
  if (rep.found === 0) {
    return err(
      modelingError('model-op-no-effect', `cleanup.slivers finds a face narrower than ${width} m`, {
        width,
        faces: ids.value.length,
      }),
    );
  }
  const keptAt = rep.keptAt.map((p) => [p[0], p[1], p[2]] as Tuple3);
  const sites = rep.sites.map((s) => ({
    at: [s.at[0], s.at[1], s.at[2]] as Tuple3,
    deviation: s.deviation,
  }));
  repair({
    op: 'cleanup.slivers',
    changed: rep.changed,
    sites,
    found: rep.found,
    kept: keptAt,
    keptCount: rep.keptCount,
  });
  if (rep.keptCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${rep.keptCount} sliver face(s) stay: collapsing them would bend, flip or pinch a neighbour`,
      detail: {
        faces: [...rep.keptFaces],
        at: keptAt,
      },
    });
  }
  return ok({});
}

export function rustResolveTJunctions(
  store: RustEditMeshStore,
  distance: number,
  repair: RepairSink,
): Result<RoleCounts, ModelingError> {
  const checked = requirePositive('distance', distance);
  if (!checked.ok) return checked;
  const res = rustExtResolveTJunctionsReport(store.rustMesh, checked.value);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const rep = res.value;
  if (rep.changed === 0) {
    return err(
      modelingError(
        'model-op-no-effect',
        `a boundary edge has another boundary vertex within ${checked.value} m of its interior`,
        { distance: checked.value, boundaryEdges: rep.boundaryEdges },
        'raise distance, or weld coincident vertices with m.weld()',
      ),
    );
  }
  repair({
    op: 'resolveTJunctions',
    changed: rep.changed,
    sites: rep.sites.map((s) => ({
      at: [s.at[0], s.at[1], s.at[2]] as Tuple3,
      deviation: s.deviation,
    })),
  });
  return ok({});
}

export function rustDuplicate(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
): Result<RoleCounts, ModelingError> {
  internRoles(store, attribution, ['copy']);
  const res = rustExtDuplicate(store.rustMesh, ids, attribution);
  return res.ok ? ok({ copy: res.value }) : err(kernelErrorToModelingError(res.error));
}

export function rustDisconnect(
  store: RustEditMeshStore,
  ids: readonly number[],
): Result<RoleCounts, ModelingError> {
  const res = rustExtDisconnect(store.rustMesh, ids);
  return res.ok
    ? ok({ disconnected: ids.length, splitVertices: res.value })
    : err(kernelErrorToModelingError(res.error));
}

export function rustBridge(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
  options: { readonly segments?: number; readonly material?: string },
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const checkedRows = requireSegments('segments', options.segments ?? 1, 1);
  if (!checkedRows.ok) return checkedRows;
  internRoles(store, attribution, ['side']);
  const res = rustExtBridgeReport(store.rustMesh, ids, {
    segments: checkedRows.value,
    material: options.material === undefined ? -1 : attribution.material,
    label: attribution.label,
    tag: attribution.tag,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (res.value.inserted > 0) {
    diagnostics.push({
      severity: 'info',
      message: `bridge split ${res.value.inserted} edge(s) of the shorter loop to match ${res.value.targetCount} vertices`,
      detail: {
        counts: [res.value.beforeCount, res.value.targetCount],
        inserted: res.value.inserted,
      },
    });
  }
  return ok({ side: res.value.side });
}

export function rustLoopCut(
  store: RustEditMeshStore,
  ids: readonly number[],
  cuts: number,
): Result<RoleCounts, ModelingError> {
  const checked = requireSegments('cuts', cuts, 1);
  if (!checked.ok) return checked;
  const result = rustExtLoopCutReport(store.rustMesh, ids, cuts);
  if (result.ok) return ok(result.value);
  const failure = kernelErrorToModelingError(result.error);
  if (failure.code === 'model-precondition') {
    return err(
      modelingError(
        failure.code,
        failure.expected,
        failure.detail,
        'cut intersecting rings in separate loopCut calls',
      ),
    );
  }
  if (failure.code === 'model-op-no-effect') {
    return err(
      modelingError(
        failure.code,
        failure.expected,
        { ...failure.detail, seeds: ids.length },
        'seed the ring with an edge of an even-sided face; odd-sided faces and boundaries end a ring',
      ),
    );
  }
  return err(failure);
}

export function rustPlaneCut(
  store: RustEditMeshStore,
  attribution: Attribution,
  plane: CutPlane | (PlaneCutOptions & { readonly material?: string }),
  positiveOnly: boolean,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const keepNeg = 'keep' in plane && plane.keep === 'negative';
  const normal: Tuple3 = keepNeg
    ? [-plane.normal[0], -plane.normal[1], -plane.normal[2]]
    : plane.normal;
  const fillHolesCap = 'fillHoles' in plane ? (plane.fillHoles ?? false) : false;
  if (fillHolesCap) internRoles(store, attribution, ['cap']);
  const res = rustExtPlaneCutReport(store.rustMesh, plane.point, normal, {
    positiveOnly,
    fillHolesCap,
    tolerance,
    label: attribution.label,
    material: 'material' in plane && plane.material !== undefined ? attribution.material : -1,
    tag: attribution.tag,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!positiveOnly) {
    return ok({ splitEdges: res.value.splitEdges, splitFaces: res.value.splitFaces });
  }
  if (res.value.nonplanarCaps > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${res.value.nonplanarCaps} cap(s) are non-planar; export triangulates them in their best-fit plane`,
      detail: { caps: res.value.nonplanarCaps },
    });
  }
  const counts: RoleCounts = { removed: res.value.removed };
  if (res.value.caps > 0) counts.cap = res.value.caps;
  return ok(counts);
}

export function rustPolygon(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: PolygonOptions,
): Result<RoleCounts, ModelingError> {
  internRoles(store, attribution, ['face']);
  const res = rustExtPolygon3(store.rustMesh, options.points, attribution);
  return res.ok ? ok({ face: res.value }) : err(kernelErrorToModelingError(res.error));
}

export function rustExtrudePolygon(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: ExtrudePolygonOptions,
): Result<RoleCounts, ModelingError> {
  const domain = readExtrusionDomain(options);
  if (!domain.ok) return domain;
  const depth = requirePositive('depth', options.depth);
  if (!depth.ok) return depth;
  const steps = options.steps ?? 1;
  const checkedSteps = requireSegments('steps', steps, 1);
  if (!checkedSteps.ok) return checkedSteps;
  if (options.uv !== undefined && options.uv !== 'metric') {
    return err(
      modelingError('model-invalid-argument', "uv is omitted or 'metric'", { uv: options.uv }),
    );
  }
  const { outline, holes } = domain.value;
  const loops = [outline, ...holes];
  const points = loops.flat();
  const loopLens = loops.map((loop) => loop.length);
  const starts: number[] = [];
  let offset = 0;
  for (const loop of loops) {
    starts.push(offset);
    offset += loop.length;
  }
  let caps: number[][] = [points.map((_, i) => i)];
  if (holes.length > 0) {
    const partition = convexPartition(
      points,
      outline.map((_, i) => i),
      holes.map((hole, h) => hole.map((_, i) => (starts[h + 1] as number) + i)),
    );
    if (!partition.ok) return partition;
    caps = partition.value;
  }
  internRoles(
    store,
    attribution,
    holes.length > 0 ? ['side', 'hole', 'top', 'bottom'] : ['side', 'top', 'bottom'],
  );
  const res = rustExtExtrudePolygonFull(
    store.rustMesh,
    points,
    loopLens,
    caps,
    { depth: depth.value, steps, metricUv: options.uv === 'metric' },
    attribution,
  );
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const counts: RoleCounts = {
    side: res.value.side,
    top: res.value.top,
    bottom: res.value.bottom,
  };
  if (res.value.hole > 0) counts.hole = res.value.hole;
  return ok(counts);
}

export function emitRustTube(
  store: RustEditMeshStore,
  plan: Result<Tube, ModelingError>,
  attribution: Attribution,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (!plan.ok) return plan;
  const tube = plan.value;
  internRoles(store, attribution, ['side', 'start', 'end']);
  const result = rustBuildTube(store.rustMesh, tube, tolerance, attribution);
  if (!result.ok) return err(kernelErrorToModelingError(result.error));
  const split = result.value;
  if (split > 0) {
    diagnostics.push({
      severity: 'info',
      message: `${split} non-planar side quad(s) were split into triangles along their shorter diagonal`,
      detail: { quads: split },
    });
  }
  const counts: RoleCounts = { side: (tube.u.length - 1) * (tube.v.length - 1) + split };
  if (tube.caps) {
    counts.start = 1;
    counts.end = 1;
  }
  return ok(counts);
}

const LIFT_CHANNEL_IDS: readonly (readonly [keyof MeshAsset['attributes'], number, number])[] = [
  ['uv', 0, 2],
  ['uv1', 1, 2],
  ['uv2', 2, 2],
  ['uv3', 3, 2],
  ['uv4', 4, 2],
  ['uv5', 5, 2],
  ['uv6', 6, 2],
  ['uv7', 7, 2],
  ['color', 8, 4],
];

export function rustLift(
  store: RustEditMeshStore,
  attribution: Attribution,
  source: MeshAsset,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const position = source.attributes.position;
  if (!(position instanceof Float32Array) || position.length % 3 !== 0) {
    return err(
      modelingError(
        'model-precondition',
        'the mesh carries float32 xyz positions',
        { storage: position?.constructor.name ?? 'none' },
        'lift the unquantized mesh produced by the importer or geometry builder',
      ),
    );
  }
  for (const c of position) {
    if (!Number.isFinite(c)) {
      return err(modelingError('model-precondition', 'every position is finite', {}));
    }
  }
  const triangles = source.submeshes.filter((s) => s.topology === 'triangle-list');
  if (triangles.length === 0) {
    return err(
      modelingError('model-precondition', 'the mesh has a triangle-list submesh', {
        topologies: source.submeshes.map((s) => s.topology),
      }),
    );
  }
  const skippedSubmeshes = source.submeshes.length - triangles.length;
  const vertexCount = position.length / 3;
  const indexLength = source.indices?.length ?? vertexCount;
  let totalTris = 0;
  for (const submesh of triangles) {
    if (submesh.indexOffset < 0 || submesh.indexOffset + submesh.indexCount > indexLength) {
      return err(
        modelingError('model-precondition', 'every submesh range lies inside the index buffer', {
          indexOffset: submesh.indexOffset,
          indexCount: submesh.indexCount,
          indices: indexLength,
        }),
      );
    }
    for (let i = submesh.indexOffset; i < submesh.indexOffset + submesh.indexCount; i++) {
      const r = source.indices === undefined ? i : (source.indices[i] as number);
      if (!Number.isInteger(r) || r < 0 || r >= vertexCount) {
        return err(
          modelingError('model-precondition', 'every index addresses a vertex', {
            at: i,
            index: r,
            vertices: vertexCount,
          }),
        );
      }
    }
    totalTris += Math.floor(submesh.indexCount / 3);
  }
  const channels: { channelId: number; data: Float32Array }[] = [];
  const ignored: string[] = [];
  for (const [key, channelId, dim] of LIFT_CHANNEL_IDS) {
    const data = source.attributes[key];
    if (data === undefined) continue;
    if (!(data instanceof Float32Array)) {
      ignored.push(key);
      continue;
    }
    if (data.length !== vertexCount * dim) {
      return err(
        modelingError('model-precondition', 'every lifted attribute has one value per vertex', {
          attribute: key,
          length: data.length,
          expected: vertexCount * dim,
        }),
      );
    }
    channels.push({ channelId, data });
  }
  const normal =
    source.attributes.normal instanceof Float32Array ? source.attributes.normal : undefined;
  if (normal !== undefined && normal.length !== vertexCount * 3) {
    return err(
      modelingError('model-precondition', 'every lifted attribute has one value per vertex', {
        attribute: 'normal',
        length: normal.length,
        expected: vertexCount * 3,
      }),
    );
  }
  const triIndices = new Uint32Array(totalTris * 3);
  const triMaterials = new Int32Array(totalTris);
  let t = 0;
  for (const submesh of triangles) {
    const slot = source.materialSlots[submesh.materialSlot]?.slotName ?? 'Default';
    const mat = store.internMaterial(slot);
    for (let i = submesh.indexOffset; i + 2 < submesh.indexOffset + submesh.indexCount; i += 3) {
      triIndices[t * 3] = source.indices === undefined ? i : (source.indices[i] as number);
      triIndices[t * 3 + 1] =
        source.indices === undefined ? i + 1 : (source.indices[i + 1] as number);
      triIndices[t * 3 + 2] =
        source.indices === undefined ? i + 2 : (source.indices[i + 2] as number);
      triMaterials[t] = mat;
      t++;
    }
  }
  if (attribution.label !== 0) store.internRole('face');
  const res = rustExtLiftAsset(
    store.rustMesh,
    position,
    triIndices,
    triMaterials,
    normal,
    channels,
    { label: attribution.label, tag: attribution.tag },
  );
  if (!res.ok) {
    if (res.error.code === 'kernel-op-no-effect') {
      const match = /collapsed:(\d+)/.exec(res.error.message);
      const collapsed = match !== null ? Number.parseInt(match[1] ?? '0', 10) : 0;
      return err(
        modelingError('model-op-no-effect', 'the mesh has a non-degenerate triangle', {
          collapsed: Number.isFinite(collapsed) ? collapsed : 0,
        }),
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  const { faces, sharpEdges, vertices, splitVertices, detached, collapsed } = res.value;
  if (splitVertices > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${splitVertices} vertex copies separate corner fans that met only at a vertex (non-manifold bowties)`,
      detail: { splitVertices },
    });
  }
  if (detached > 0 || collapsed > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${detached} non-manifold or inconsistently oriented triangle(s) were detached onto their own vertices; ${collapsed} triangle(s) collapsed by welding were skipped`,
      detail: { detached, collapsed },
    });
  }
  if (skippedSubmeshes > 0 || ignored.length > 0) {
    diagnostics.push({
      severity: 'info',
      message: 'non-triangle submeshes and non-float32 attributes were not lifted',
      detail: { skippedSubmeshes, ignoredAttributes: ignored },
    });
  }
  return ok({ face: faces, sharpEdges, vertices });
}

function deformKernelError(
  error: KernelError,
  op: string,
  tolerance: number,
  verticesCount: number,
): ModelingError {
  if (error.code === 'kernel-op-no-effect') {
    const match = /maxDisplacement:([^\s]+)/.exec(error.message);
    const maxDisplacement = match !== null ? Number(match[1]) : 0;
    return modelingError(
      'model-op-no-effect',
      `${op} moves at least one vertex farther than the tolerance`,
      {
        maxDisplacement: Number.isFinite(maxDisplacement) ? maxDisplacement : 0,
        tolerance,
        vertices: verticesCount,
      },
      'check that the deformation range, offsets or angle reach the selected vertices',
    );
  }
  return kernelErrorToModelingError(error);
}

export function rustBend(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: BendOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (options.axis !== 'x' && options.axis !== 'y' && options.axis !== 'z') {
    return err(
      modelingError('model-invalid-argument', "axis is 'x', 'y' or 'z'", { axis: options.axis }),
    );
  }
  const towardId = SIGNED_AXIS_ID[options.toward];
  if (towardId === undefined) {
    return err(
      modelingError('model-invalid-argument', 'toward is a signed axis', {
        toward: options.toward,
      }),
    );
  }
  if (options.origin !== undefined && !isFinite3(options.origin)) {
    return err(
      modelingError('model-invalid-argument', 'origin is three finite numbers', {
        origin: options.origin,
      }),
    );
  }
  const res = rustExtBendReport(
    store.rustMesh,
    verts,
    axisId(options.axis),
    towardId,
    options.angle,
    options.range,
    options.origin,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'bend', tolerance, verts.length));
  return pushDeformDiagnostics('bend', res.value.report, { radius: res.value.radius }, diagnostics);
}

export function rustTwist(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: TwistOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (options.axis !== 'x' && options.axis !== 'y' && options.axis !== 'z') {
    return err(
      modelingError('model-invalid-argument', "axis is 'x', 'y' or 'z'", { axis: options.axis }),
    );
  }
  if (options.origin !== undefined && !isFinite3(options.origin)) {
    return err(
      modelingError('model-invalid-argument', 'origin is three finite numbers', {
        origin: options.origin,
      }),
    );
  }
  const res = rustExtTwistReport(
    store.rustMesh,
    verts,
    axisId(options.axis),
    options.angle,
    options.range,
    options.origin,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'twist', tolerance, verts.length));
  return pushDeformDiagnostics('twist', res.value, {}, diagnostics);
}

export function rustTaper(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: TaperOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (options.axis !== 'x' && options.axis !== 'y' && options.axis !== 'z') {
    return err(
      modelingError('model-invalid-argument', "axis is 'x', 'y' or 'z'", { axis: options.axis }),
    );
  }
  if (options.origin !== undefined && !isFinite3(options.origin)) {
    return err(
      modelingError('model-invalid-argument', 'origin is three finite numbers', {
        origin: options.origin,
      }),
    );
  }
  const a = axisId(options.axis);
  let axesMask = 0;
  if (options.axes !== undefined) {
    if (options.axes.length === 0) {
      return err(
        modelingError('model-invalid-argument', 'axes lists perpendicular axes only', {
          axis: options.axis,
          axes: options.axes,
        }),
      );
    }
    for (const ax of options.axes) {
      if (ax !== 'x' && ax !== 'y' && ax !== 'z') {
        return err(
          modelingError('model-invalid-argument', 'axes lists perpendicular axes only', {
            axis: options.axis,
            axes: options.axes,
          }),
        );
      }
      const id = axisId(ax);
      if (id === a) {
        return err(
          modelingError('model-invalid-argument', 'axes lists perpendicular axes only', {
            axis: options.axis,
            axes: options.axes,
          }),
        );
      }
      axesMask |= 1 << id;
    }
  }
  const res = rustExtTaperReport(
    store.rustMesh,
    verts,
    a,
    options.factor,
    axesMask,
    options.range,
    options.origin,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'taper', tolerance, verts.length));
  return pushDeformDiagnostics('taper', res.value, {}, diagnostics);
}

export function rustLattice(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: LatticeOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const resolution = options.resolution;
  if (!Array.isArray(resolution) || resolution.length !== 3) {
    return err(
      modelingError('model-invalid-argument', 'resolution is [nx, ny, nz]', { resolution }),
    );
  }
  for (const n of resolution) {
    if (!Number.isInteger(n) || n < 2 || n > 16) {
      return err(
        modelingError(
          'model-invalid-argument',
          'each resolution entry is an integer from 2 to 16',
          {
            resolution,
          },
        ),
      );
    }
  }
  if (options.bounds !== undefined) {
    if (!isFinite3(options.bounds.min) || !isFinite3(options.bounds.max)) {
      return err(
        modelingError('model-invalid-argument', 'bounds min and max are three finite numbers', {
          bounds: options.bounds,
        }),
      );
    }
  }
  if (!Array.isArray(options.offsets) || options.offsets.length === 0) {
    return err(
      modelingError('model-invalid-argument', 'offsets lists at least one moved control point', {
        offsets: options.offsets,
      }),
    );
  }
  for (const entry of options.offsets) {
    const idx = entry.index;
    if (
      !Array.isArray(idx) ||
      idx.length !== 3 ||
      !idx.every((c, a) => Number.isInteger(c) && c >= 0 && c < (resolution[a] as number))
    ) {
      return err(
        modelingError('model-invalid-argument', 'offset indices lie within the resolution', {
          index: entry.index,
        }),
      );
    }
    if (!isFinite3(entry.offset)) {
      return err(
        modelingError('model-invalid-argument', 'offset is three finite numbers', {
          offset: entry.offset,
        }),
      );
    }
  }
  const res = rustExtLatticeReport(
    store.rustMesh,
    verts,
    resolution,
    options.bounds,
    options.offsets,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'lattice', tolerance, verts.length));
  return pushDeformDiagnostics(
    'lattice',
    res.value.report,
    { resolution, outside: res.value.outside },
    diagnostics,
  );
}

export function rustApplyDraft(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: ApplyDraftOptions,
  tolerance: number,
): Result<RoleCounts, ModelingError> {
  const nRes = resolveAuthorSelector(store, options.neutral);
  if (!nRes.ok) return nRes;
  const res = rustExtApplyDraftPrism(
    store.rustMesh,
    faces,
    nRes.value,
    options.direction,
    options.angle,
    tolerance,
  );
  if (!res.ok) {
    if (res.error.code === 'kernel-precondition' && res.error.field === 'draft-non-prism') {
      return err(
        modelingError(
          'model-precondition',
          res.error.message,
          { reason: 'draft-non-prism' },
          'v1 drafts planar prism walls parallel to the direction about a planar neutral face perpendicular to it; split or rebuild other shapes first',
        ),
      );
    }
    if (res.error.code === 'kernel-degenerate') {
      return err(
        modelingError(
          'model-degenerate',
          'drafted walls stay apart up to the far cap',
          { angle: options.angle },
          'reduce the angle or the wall height; the walls cross before the far cap',
        ),
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  return ok({ drafted: res.value });
}

function pushDeformDiagnostics(
  op: string,
  report: KernelDeformReport,
  extra: Readonly<Record<string, unknown>>,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  diagnostics.push({
    severity: 'info',
    message: `${op} moved ${report.movedVertices} vertices by up to ${report.maxDisplacement.toPrecision(4)} m`,
    detail: {
      maxDisplacement: report.maxDisplacement,
      at: [report.maxAt[0], report.maxAt[1], report.maxAt[2]],
      movedVertices: report.movedVertices,
      faces: report.touchedFaces,
      ...(report.closed
        ? { volumeBefore: report.volumeBefore, volumeAfter: report.volumeAfter }
        : {}),
      ...extra,
    },
  });
  if (report.invertedFaces.length + report.collapsedFaces.length + report.foldedFaces.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${op} inverted ${report.invertedFaces.length}, collapsed ${report.collapsedFaces.length} and folded ${report.foldedFaces.length} face(s)`,
      detail: {
        invertedFaces: [...report.invertedFaces],
        collapsedFaces: [...report.collapsedFaces],
        foldedFaces: [...report.foldedFaces],
        at: report.flaggedAt.map((p) => [p[0], p[1], p[2]] as Tuple3),
      },
    });
  }
  return ok({ moved: report.touchedFaces });
}

export function rustTransform(
  store: RustEditMeshStore,
  verts: readonly number[],
  transform: WeightedTransform,
): Result<RoleCounts, ModelingError> {
  const checked = checkTransform(transform);
  if (!checked.ok) return checked;
  const res = rustExtTransformVerts(store.rustMesh, verts, transform);
  return res.ok ? ok({}) : err(kernelErrorToModelingError(res.error));
}

export function rustSoftTransform(
  store: RustEditMeshStore,
  op: string,
  verts: readonly number[],
  transform: WeightedTransform,
  options: SoftOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const checkedTransform = checkTransform(transform);
  if (!checkedTransform.ok) return checkedTransform;
  let falloff:
    | {
        readonly radius: number;
        readonly curve: 'smooth' | 'linear' | 'sharp' | 'constant';
        readonly distance: 'euclidean' | 'connected';
      }
    | undefined;
  if (options.falloff !== undefined) {
    const checked = checkFalloff(options.falloff);
    if (!checked.ok) return checked;
    falloff = checked.value;
  }
  if (options.symmetry !== undefined && options.symmetry !== 'x') {
    return err(
      modelingError('model-invalid-argument', "symmetry is 'x' (the plane x = 0)", {
        symmetry: options.symmetry,
      }),
    );
  }
  const res = rustExtSoftTransform(
    store.rustMesh,
    verts,
    transform,
    falloff,
    options.symmetry === 'x',
    tolerance,
  );
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const report = res.value;
  if (report.unmatchedCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${report.unmatchedCount} selected vertices have no mirror vertex across x = 0; their mirrored edit moves no vertex`,
      detail: {
        count: report.unmatchedCount,
        vertices: [...report.unmatchedVertices],
        at: report.unmatchedAt.map((p) => [p[0], p[1], p[2]] as Tuple3),
      },
    });
  }
  const extra: Record<string, unknown> =
    options.symmetry === 'x'
      ? { weighted: report.weighted, symmetry: 'x', mirrored: report.mirrored }
      : { weighted: report.weighted };
  return pushDeformDiagnostics(op, report.deform, extra, diagnostics);
}

const isFinite3 = (v: unknown): v is Tuple3 =>
  Array.isArray(v) && v.length === 3 && v.every((c) => typeof c === 'number' && Number.isFinite(c));

export function rustSpherize(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: SpherizeOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const factor = options?.factor;
  if (typeof factor !== 'number' || !Number.isFinite(factor)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'factor is a finite number (0 keeps the shape, 1 reaches the sphere)',
        { factor },
      ),
    );
  }
  if (options.center !== undefined && !isFinite3(options.center)) {
    return err(
      modelingError('model-invalid-argument', 'center is three finite numbers', {
        center: options.center,
      }),
    );
  }
  if (
    options.radii !== undefined &&
    (!isFinite3(options.radii) || !options.radii.every((r) => r > 0))
  ) {
    return err(
      modelingError('model-invalid-argument', 'radii are three lengths > 0', {
        radii: options.radii,
      }),
    );
  }
  let falloff:
    | {
        readonly radius: number;
        readonly curve: 'smooth' | 'linear' | 'sharp' | 'constant';
        readonly distance: 'euclidean' | 'connected';
      }
    | undefined;
  if (options.falloff !== undefined) {
    const checked = checkFalloff(options.falloff);
    if (!checked.ok) return checked;
    falloff = checked.value;
  }
  const res = rustExtSpherizeFull(
    store.rustMesh,
    verts,
    {
      factor,
      ...(options.center === undefined ? {} : { center: options.center }),
      ...(options.radii === undefined ? {} : { radii: options.radii }),
      ...(falloff === undefined ? {} : { falloff }),
    },
    tolerance,
  );
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const report = res.value;
  return pushDeformDiagnostics(
    'spherize',
    report.deform,
    {
      center: [report.center[0], report.center[1], report.center[2]],
      radii: [report.radii[0], report.radii[1], report.radii[2]],
      factor,
      weighted: report.weighted,
    },
    diagnostics,
  );
}

export function rustCurveDeform(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: CurveDeformOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (options.axis !== 'x' && options.axis !== 'y' && options.axis !== 'z') {
    return err(
      modelingError('model-invalid-argument', "axis is 'x', 'y' or 'z'", { axis: options.axis }),
    );
  }
  const sampled = samplePath(options.path, false, tolerance);
  if (!sampled.ok) return sampled;
  const up = options.up ?? ([0, 1, 0] as Tuple3);
  if (!isFinite3(up)) {
    return err(modelingError('model-invalid-argument', 'up is three finite numbers', { up }));
  }
  if (options.origin !== undefined && !isFinite3(options.origin)) {
    return err(
      modelingError('model-invalid-argument', 'origin is three finite numbers', {
        origin: options.origin,
      }),
    );
  }
  const frames = pathFrames(sampled.value, false, options.frame ?? 'rmf', up);
  if (!frames.ok) return frames;
  const stations = frames.value;
  const flat = new Float64Array(stations.length * 13);
  for (let i = 0; i < stations.length; i++) {
    const st = stations[i] as (typeof stations)[number];
    const b = i * 13;
    flat[b] = st.s;
    flat[b + 1] = st.point[0];
    flat[b + 2] = st.point[1];
    flat[b + 3] = st.point[2];
    flat[b + 4] = st.x[0];
    flat[b + 5] = st.x[1];
    flat[b + 6] = st.x[2];
    flat[b + 7] = st.y[0];
    flat[b + 8] = st.y[1];
    flat[b + 9] = st.y[2];
    flat[b + 10] = st.tangent[0];
    flat[b + 11] = st.tangent[1];
    flat[b + 12] = st.tangent[2];
  }
  const res = rustExtCurveDeformReport(
    store.rustMesh,
    verts,
    flat,
    axisId(options.axis),
    options.origin,
    options.stretch === true,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'curveDeform', tolerance, verts.length));
  return pushDeformDiagnostics(
    'curveDeform',
    res.value.report,
    { pathLength: res.value.pathLength, stretch: res.value.stretch },
    diagnostics,
  );
}

export function rustSmooth(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: SmoothOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const settings = smoothSettings(options);
  if (!settings.ok) return settings;
  const { iterations, lambda, mu } = settings.value;
  const res = rustExtSmoothReport(
    store.rustMesh,
    verts,
    iterations,
    lambda,
    mu,
    options.pin?.boundary !== false,
    options.pin?.sharp !== false,
    tolerance,
  );
  if (!res.ok) return err(deformKernelError(res.error, 'smooth', tolerance, verts.length));
  const { report, pinned, roughnessBefore, roughnessAfter } = res.value;
  const done = pushDeformDiagnostics(
    'smooth',
    report,
    { pinned, roughnessBefore, roughnessAfter },
    diagnostics,
  );
  if (done.ok && roughnessAfter >= roughnessBefore) {
    diagnostics.push({
      severity: 'warn',
      message: 'smoothing did not reduce the mean umbrella length (roughness)',
      detail: { roughnessBefore, roughnessAfter },
    });
  }
  return done;
}

function resolveStoreSelectorVertices(
  store: RustEditMeshStore,
  selector: unknown,
  name: string,
): Result<number[], ModelingError> {
  if (!(selector instanceof Selector)) {
    return err(
      modelingError('model-invalid-argument', `${name} is a selector`, { [name]: selector }),
    );
  }
  const sel = selector as Selector<'face' | 'edge' | 'vert'>;
  const resolved = resolveAuthorSelector(store, sel);
  if (!resolved.ok) return resolved;
  if (sel.domain === 'vert') return resolved;
  const v = store.views();
  const set = new Set<number>();
  if (sel.domain === 'edge') {
    for (const e of resolved.value) {
      set.add(v.hVert[e * 2] ?? 0);
      set.add(v.hVert[e * 2 + 1] ?? 0);
    }
  } else {
    for (const f of resolved.value) {
      const start = v.fHalf[f] ?? -1;
      let h = start;
      if (h < 0) continue;
      do {
        set.add(v.hVert[h] ?? 0);
        h = v.hNext[h] ?? -1;
      } while (h >= 0 && h !== start);
    }
  }
  return ok([...set].sort((a, b) => a - b));
}

function allLiveStoreVertices(store: RustEditMeshStore): number[] {
  const v = store.views();
  const out: number[] = [];
  for (let i = 0; i < v.vertexHighWater; i++) {
    if (((v.vGen[i] ?? 0) & ALIVE) !== 0) out.push(i);
  }
  return out;
}

function checkDeformSolver(
  solver: DeformSolverOptions | undefined,
  policy: 'auto' | 'ts' | 'native',
  hasNative: boolean,
): Result<{ readonly tol: number; readonly maxIter: number }, ModelingError> {
  const s = solver ?? {};
  if (typeof s !== 'object' || s === null) {
    return err(modelingError('model-invalid-argument', 'solver is an options object', { solver }));
  }
  if (s.tolerance !== undefined && !(s.tolerance > 0 && s.tolerance < 1)) {
    return err(
      modelingError('model-invalid-argument', 'solver.tolerance is in (0, 1)', {
        tolerance: s.tolerance,
      }),
    );
  }
  if (
    s.maxIterations !== undefined &&
    !(Number.isInteger(s.maxIterations) && s.maxIterations >= 1)
  ) {
    return err(
      modelingError('model-invalid-argument', 'solver.maxIterations is an integer >= 1', {
        maxIterations: s.maxIterations,
      }),
    );
  }
  const effectivePolicy = s.compute ?? policy;
  if (effectivePolicy === 'native' && !hasNative) {
    return err(
      modelingError(
        'model-capability-unavailable',
        'a native backend is configured for solve.sparse',
        { policy: effectivePolicy },
      ),
    );
  }
  return ok({ tol: s.tolerance ?? 1e-10, maxIter: s.maxIterations ?? -1 });
}

function parsePinsForStore(
  store: RustEditMeshStore,
  pin: PinRule | readonly PinRule[],
): Result<
  { readonly pinBoundary: boolean; readonly pinSharp: boolean; readonly selected: Set<number> },
  ModelingError
> {
  let pinBoundary = false;
  let pinSharp = false;
  const selected = new Set<number>();
  const list = (Array.isArray(pin) ? pin : [pin]) as readonly unknown[];
  for (const rule of list) {
    if (rule === 'boundary') {
      pinBoundary = true;
      continue;
    }
    if (rule === 'sharp') {
      pinSharp = true;
      continue;
    }
    if (!(rule instanceof Selector)) {
      return err(
        modelingError(
          'model-invalid-argument',
          "each pin rule is 'boundary', 'sharp' or a selector",
          { pin: rule },
        ),
      );
    }
    const ids = resolveStoreSelectorVertices(store, rule, 'pin');
    if (!ids.ok) return ids;
    for (const v of ids.value) selected.add(v);
  }
  return ok({ pinBoundary, pinSharp, selected });
}

function parseSolverDiverged(
  error: KernelError,
  kind: 'step' | 'iteration',
): ModelingError | undefined {
  if (error.code !== 'kernel-degenerate' || error.field !== 'solver-diverged') return undefined;
  const stepMatch = /(?:step|iter):(\d+)/.exec(error.message);
  const coordMatch = /coord:([xyz])/.exec(error.message);
  const resMatch = /residual:([^\s]+)/.exec(error.message);
  const idx = stepMatch !== null ? Number.parseInt(stepMatch[1] ?? '1', 10) : 1;
  return modelingError(
    'model-solver-diverged',
    'sparse PCG solver converges within maxIterations',
    {
      method: 'pcg-jacobi',
      [kind]: idx,
      coordinate: coordMatch?.[1] ?? 'x',
      backend: 'ts',
      ...(resMatch !== null ? { residual: Number(resMatch[1]) } : {}),
    },
  );
}

export function rustImplicitSmooth(
  store: RustEditMeshStore,
  verts: readonly number[] | undefined,
  options: ImplicitSmoothOptions,
  tolerance: number,
  policy: 'auto' | 'ts' | 'native',
  hasNative: boolean,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (typeof options !== 'object' || options === null) {
    return err(modelingError('model-invalid-argument', 'options is an object', {}));
  }
  if (
    typeof options.lambda !== 'number' ||
    !Number.isFinite(options.lambda) ||
    !(options.lambda > 0) ||
    options.lambda > 1e6
  ) {
    return err(
      modelingError('model-invalid-argument', 'lambda is within (0, 1e6]', {
        lambda: options.lambda,
      }),
    );
  }
  const iterations = options.iterations ?? 1;
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) {
    return err(
      modelingError('model-invalid-argument', 'iterations is an integer in [1, 100]', {
        iterations: options.iterations,
      }),
    );
  }
  const solver = checkDeformSolver(options.solver, policy, hasNative);
  if (!solver.ok) return solver;
  const pins = parsePinsForStore(store, options.pin ?? ['boundary', 'sharp']);
  if (!pins.ok) return pins;
  const targetVerts = verts ?? allLiveStoreVertices(store);
  const preserve = options.preserveVolume === true;
  const res = rustExtImplicitSmoothReport(store.rustMesh, targetVerts, [...pins.value.selected], {
    lambda: options.lambda,
    iterations,
    pinBoundary: pins.value.pinBoundary,
    pinSharp: pins.value.pinSharp,
    preserveVolume: preserve,
    solverTol: solver.value.tol,
    solverMaxIter: solver.value.maxIter,
    tolerance,
  });
  if (!res.ok) {
    const div = parseSolverDiverged(res.error, 'step');
    if (div !== undefined) return err(div);
    return err(deformKernelError(res.error, 'smooth.implicit', tolerance, targetVerts.length));
  }
  const rep = res.value;
  const done = pushDeformDiagnostics(
    'smooth.implicit',
    rep.deform,
    {
      lambda: options.lambda,
      steps: iterations,
      pinned: rep.pinned,
      solves: rep.solves,
      solverIterations: rep.solverIterations,
      maxResidual: rep.maxResidual,
      clampedWeights: rep.clampedWeights,
      curvatureVarianceBefore: rep.curvatureVarianceBefore,
      curvatureVarianceAfter: rep.curvatureVarianceAfter,
      ...(preserve ? { volumeTarget: rep.volumeTarget } : {}),
    },
    diagnostics,
  );
  if (done.ok && rep.curvatureVarianceAfter >= rep.curvatureVarianceBefore) {
    diagnostics.push({
      severity: 'warn',
      message: 'implicit smoothing did not reduce the variance of the mean curvature',
      detail: {
        curvatureVarianceBefore: rep.curvatureVarianceBefore,
        curvatureVarianceAfter: rep.curvatureVarianceAfter,
      },
    });
  }
  return done;
}

type Rot9 = [number, number, number, number, number, number, number, number, number];
const ID_ROT9: Rot9 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function rotFromAxisAngle(axis: Tuple3, angleRad: number): Rot9 {
  const half = angleRad / 2;
  const s = sin(half);
  const w = cos(half);
  const [x, y, z] = [axis[0] * s, axis[1] * s, axis[2] * s];
  return [
    1 - 2 * (y * y + z * z),
    2 * (x * y - w * z),
    2 * (x * z + w * y),
    2 * (x * y + w * z),
    1 - 2 * (x * x + z * z),
    2 * (y * z - w * x),
    2 * (x * z - w * y),
    2 * (y * z + w * x),
    1 - 2 * (x * x + y * y),
  ];
}

function applyRot9(r: Rot9, v: Tuple3): Tuple3 {
  return [
    r[0] * v[0] + r[1] * v[1] + r[2] * v[2],
    r[3] * v[0] + r[4] * v[1] + r[5] * v[2],
    r[6] * v[0] + r[7] * v[1] + r[8] * v[2],
  ];
}

function resolveArapHandle(
  store: RustEditMeshStore,
  handle: ArapHandle,
  index: number,
): Result<
  {
    readonly vertices: readonly number[];
    readonly rotation: Rot9;
    readonly targets: readonly Tuple3[];
    readonly maxMove: number;
  },
  ModelingError
> {
  if (typeof handle !== 'object' || handle === null) {
    return err(
      modelingError(
        'model-invalid-argument',
        'each handle is { selector, translate?, to?, rotate? }',
        { handle: index },
      ),
    );
  }
  const vertsRes = resolveStoreSelectorVertices(
    store,
    handle.selector,
    `handles[${index}].selector`,
  );
  if (!vertsRes.ok) {
    const c = vertsRes.error;
    return err(modelingError(c.code, c.expected, { ...c.detail, handle: index }, c.hint));
  }
  if (handle.translate === undefined && handle.to === undefined && handle.rotate === undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'each handle sets translate, to or rotate (pin holds vertices in place)',
        { handle: index },
      ),
    );
  }
  if (handle.translate !== undefined && handle.to !== undefined) {
    return err(
      modelingError('model-invalid-argument', 'a handle sets translate or to, not both', {
        handle: index,
      }),
    );
  }
  const v = store.views();
  const posOf = (id: number): Tuple3 => [
    v.pos[id * 3] ?? 0,
    v.pos[id * 3 + 1] ?? 0,
    v.pos[id * 3 + 2] ?? 0,
  ];
  const centroid: Tuple3 = [0, 0, 0];
  for (const id of vertsRes.value) {
    const p = posOf(id);
    centroid[0] += p[0] / vertsRes.value.length;
    centroid[1] += p[1] / vertsRes.value.length;
    centroid[2] += p[2] / vertsRes.value.length;
  }
  let rotation: Rot9 = ID_ROT9;
  let origin: Tuple3 = centroid;
  if (handle.rotate !== undefined) {
    if (!isFinite3(handle.rotate.axis)) {
      return err(
        modelingError('model-invalid-argument', 'rotate.axis is three finite numbers', {
          handle: index,
          axis: handle.rotate.axis,
        }),
      );
    }
    const norm = length(handle.rotate.axis);
    if (!(norm > 0)) {
      return err(
        modelingError('model-invalid-argument', 'rotate.axis is a non-zero vector', {
          handle: index,
          axis: handle.rotate.axis,
        }),
      );
    }
    if (typeof handle.rotate.angle !== 'number' || !Number.isFinite(handle.rotate.angle)) {
      return err(
        modelingError('model-invalid-argument', 'rotate.angle is a finite number', {
          handle: index,
          angle: handle.rotate.angle,
        }),
      );
    }
    if (handle.rotate.origin !== undefined) {
      if (!isFinite3(handle.rotate.origin)) {
        return err(
          modelingError('model-invalid-argument', 'rotate.origin is three finite numbers', {
            handle: index,
            origin: handle.rotate.origin,
          }),
        );
      }
      origin = [handle.rotate.origin[0], handle.rotate.origin[1], handle.rotate.origin[2]];
    }
    const unit: Tuple3 = [
      handle.rotate.axis[0] / norm,
      handle.rotate.axis[1] / norm,
      handle.rotate.axis[2] / norm,
    ];
    rotation = rotFromAxisAngle(unit, (handle.rotate.angle * Math.PI) / 180);
  }
  let shift: Tuple3 = [0, 0, 0];
  if (handle.translate !== undefined) {
    if (!isFinite3(handle.translate)) {
      return err(
        modelingError('model-invalid-argument', 'translate is three finite numbers', {
          handle: index,
          translate: handle.translate,
        }),
      );
    }
    shift = [handle.translate[0], handle.translate[1], handle.translate[2]];
  }
  const turned = (p: Tuple3): Tuple3 => {
    const r = applyRot9(rotation, sub(p, origin));
    return [origin[0] + r[0], origin[1] + r[1], origin[2] + r[2]];
  };
  if (handle.to !== undefined) {
    if (!isFinite3(handle.to)) {
      return err(
        modelingError('model-invalid-argument', 'to is three finite numbers', {
          handle: index,
          to: handle.to,
        }),
      );
    }
    shift = sub([handle.to[0], handle.to[1], handle.to[2]], turned(centroid));
  }
  let maxMove = 0;
  const targets: Tuple3[] = [];
  for (const id of vertsRes.value) {
    const p = posOf(id);
    const q = turned(p);
    const dst: Tuple3 = [q[0] + shift[0], q[1] + shift[1], q[2] + shift[2]];
    maxMove = Math.max(maxMove, length(sub(dst, p)));
    targets.push(dst);
  }
  return ok({ vertices: vertsRes.value, rotation, targets, maxMove });
}

export function rustArap(
  store: RustEditMeshStore,
  verts: readonly number[],
  options: ArapOptions,
  tolerance: number,
  policy: 'auto' | 'ts' | 'native',
  hasNative: boolean,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (typeof options !== 'object' || options === null) {
    return err(modelingError('model-invalid-argument', 'options is an object', {}));
  }
  if (!Array.isArray(options.handles) || options.handles.length === 0) {
    return err(
      modelingError('model-invalid-argument', 'handles lists at least one handle', {
        handles: options.handles,
      }),
    );
  }
  const iterations = options.iterations ?? 10;
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 200) {
    return err(
      modelingError('model-invalid-argument', 'iterations is an integer in [1, 200]', {
        iterations: options.iterations,
      }),
    );
  }
  const solver = checkDeformSolver(options.solver, policy, hasNative);
  if (!solver.ok) return solver;
  const region = new Set(verts);
  const owner = new Map<number, number>();
  const resolvedHandles: {
    readonly vertices: readonly number[];
    readonly rotation: Rot9;
    readonly targets: readonly Tuple3[];
    readonly maxMove: number;
  }[] = [];
  for (const [index, handle] of options.handles.entries()) {
    const rh = resolveArapHandle(store, handle, index);
    if (!rh.ok) return rh;
    for (const v of rh.value.vertices) {
      if (!region.has(v)) {
        return err(
          modelingError('model-invalid-argument', 'handle vertices lie in the deformed selection', {
            handle: index,
            vertex: v,
          }),
        );
      }
      const other = owner.get(v);
      if (other !== undefined) {
        return err(
          modelingError('model-invalid-argument', 'handles do not share vertices', {
            handles: [other, index],
            vertex: v,
          }),
        );
      }
      owner.set(v, index);
    }
    resolvedHandles.push(rh.value);
  }
  const pins = parsePinsForStore(store, options.pin ?? []);
  if (!pins.ok) return pins;
  for (const v of pins.value.selected) {
    if (owner.has(v)) {
      return err(
        modelingError(
          'model-invalid-argument',
          'pin selections and handles do not share vertices',
          {
            handle: owner.get(v),
            vertex: v,
          },
        ),
      );
    }
  }
  let maxHandleMove = 0;
  for (const h of resolvedHandles) maxHandleMove = Math.max(maxHandleMove, h.maxMove);
  if (maxHandleMove <= tolerance) {
    return err(
      modelingError(
        'model-op-no-effect',
        'arap moves at least one handle farther than the tolerance',
        { maxHandleMove, tolerance },
        'give a handle a translate, to or rotate that moves it',
      ),
    );
  }

  let totalHandleVerts = 0;
  for (const h of resolvedHandles) totalHandleVerts += h.vertices.length;
  const handleVerts = new Int32Array(totalHandleVerts);
  const handleData = new Float64Array(totalHandleVerts * 12);
  let cursor = 0;
  for (const h of resolvedHandles) {
    for (let i = 0; i < h.vertices.length; i++) {
      handleVerts[cursor] = h.vertices[i] as number;
      const dst = h.targets[i] as Tuple3;
      const b = cursor * 12;
      handleData[b] = dst[0];
      handleData[b + 1] = dst[1];
      handleData[b + 2] = dst[2];
      for (let k = 0; k < 9; k++) handleData[b + 3 + k] = h.rotation[k] as number;
      cursor++;
    }
  }

  const res = rustExtArapReport(
    store.rustMesh,
    verts,
    handleVerts,
    handleData,
    [...pins.value.selected],
    {
      pinBoundary: pins.value.pinBoundary,
      pinSharp: pins.value.pinSharp,
      iterations,
      solverTol: solver.value.tol,
      solverMaxIter: solver.value.maxIter,
      tolerance,
    },
  );
  if (!res.ok) {
    const div = parseSolverDiverged(res.error, 'iteration');
    if (div !== undefined) return err(div);
    return err(deformKernelError(res.error, 'arap', tolerance, verts.length));
  }
  const rep = res.value;
  return pushDeformDiagnostics(
    'arap',
    rep.deform,
    {
      iterations,
      energies: [...rep.energies],
      energyReduction:
        (rep.energies[0] ?? 0) > 0
          ? 1 - (rep.energies.at(-1) ?? 0) / (rep.energies[0] as number)
          : 0,
      handles: resolvedHandles.map((h, index) => ({
        handle: index,
        vertices: h.vertices.length,
        maxMove: h.maxMove,
      })),
      free: rep.freeCount,
      pinned: rep.pinnedCount,
      system: {
        rows: rep.rows,
        nnz: rep.nnz,
        assembled: 1,
        solves: rep.solves,
      },
      solverIterations: rep.solverIterations,
      maxResidual: rep.maxResidual,
      clampedWeights: rep.clampedWeights,
      maxEdgeStrain: rep.maxEdgeStrain,
      meanEdgeStrain: rep.meanEdgeStrain,
    },
    diagnostics,
  );
}

export function rustShrinkwrap(
  store: RustEditMeshStore,
  verts: readonly number[],
  targetSurface: { readonly positions: Float64Array; readonly indices: Uint32Array },
  sameMeshTargetFaces: readonly number[] | undefined,
  options: ShrinkwrapOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const mode = options.mode ?? 'nearest';
  if (mode !== 'nearest' && mode !== 'project') {
    return err(modelingError('model-invalid-argument', "mode is 'nearest' or 'project'", { mode }));
  }
  const offset = options.offset ?? 0;
  if (!Number.isFinite(offset)) {
    return err(modelingError('model-invalid-argument', 'offset is a finite length', { offset }));
  }
  const maxDistance = options.maxDistance ?? Infinity;
  if (!(maxDistance > 0)) {
    return err(
      modelingError('model-invalid-argument', 'maxDistance is a length > 0', { maxDistance }),
    );
  }
  let modeKind: 'nearest' | 'project-dir' | 'project-normal' =
    mode === 'nearest' ? 'nearest' : 'project-normal';
  let direction: Tuple3 | undefined;
  if (options.direction !== undefined) {
    if (mode !== 'project') {
      return err(
        modelingError('model-invalid-argument', "direction applies to mode 'project'", {
          direction: options.direction,
        }),
      );
    }
    if (options.direction !== 'normal') {
      const d = options.direction;
      if (!isFinite3(d) || length(d) === 0) {
        return err(
          modelingError(
            'model-invalid-argument',
            "direction is 'normal' or three finite numbers, not all zero",
            { direction: d },
          ),
        );
      }
      direction = normalize(d);
      modeKind = 'project-dir';
    }
  }
  let falloff:
    | {
        readonly radius: number;
        readonly curve: 'smooth' | 'linear' | 'sharp' | 'constant';
        readonly distance: 'euclidean' | 'connected';
      }
    | undefined;
  if (options.falloff !== undefined) {
    const checked = checkFalloff(options.falloff);
    if (!checked.ok) return checked;
    falloff = checked.value;
  }
  if (targetSurface.indices.length === 0) {
    return err(modelingError('model-precondition', 'target has triangulable faces', {}));
  }
  const res = rustExtShrinkwrapReport(
    store.rustMesh,
    verts,
    targetSurface.positions,
    targetSurface.indices,
    sameMeshTargetFaces,
    {
      mode: modeKind,
      ...(direction === undefined ? {} : { direction }),
      offset,
      maxDistance,
      ...(falloff === undefined ? {} : { falloff }),
      tolerance,
    },
  );
  if (!res.ok) {
    if (res.error.code === 'kernel-op-no-effect') {
      const m = /missed:(\d+)/.exec(res.error.message);
      const missed = m !== null ? Number.parseInt(m[1] ?? '0', 10) : 0;
      return err(
        modelingError(
          'model-op-no-effect',
          'shrinkwrap moves at least one vertex farther than the tolerance',
          { maxDisplacement: 0, tolerance, vertices: verts.length, missed },
        ),
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  const rep = res.value;
  if (rep.missedCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `shrinkwrap found no surface point for ${rep.missedCount} of ${verts.length + rep.blended} vertices`,
      detail: {
        missed: rep.missedCount,
        vertices: [...rep.missedVerts],
        at: rep.missedAt.map((p) => [p[0], p[1], p[2]] as Tuple3),
        ...(Number.isFinite(maxDistance) ? { maxDistance } : {}),
      },
    });
  }
  return pushDeformDiagnostics(
    'shrinkwrap',
    rep.deform,
    {
      mode,
      offset,
      wrapped: rep.wrapped,
      missed: rep.missedCount,
      farthestSurface: rep.farthest,
      ...(falloff === undefined ? {} : { blended: rep.blended }),
    },
    diagnostics,
  );
}

export function rustMeshQualityCheck(store: RustEditMeshStore, faces: FaceSelector | undefined) {
  const ids = resolveRustFaces(store, faces);
  if (!ids.ok) return ids;
  return rustExtQuality(store.rustMesh, ids.value);
}

export function rustUvOverlapPairs(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
  channel: CornerChannelName = 'uv0',
) {
  const ids = resolveRustFaces(store, faces);
  if (!ids.ok) return ids;
  return rustExtUvOverlaps(store.rustMesh, ids.value, channel);
}

export { rustExtHausdorff, rustExtSkinBind };
