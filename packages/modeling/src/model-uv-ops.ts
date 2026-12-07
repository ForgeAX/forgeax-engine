import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustEditMesh,
  type RustPackJobParamsInput,
  type RustUvChartJobResult,
  type RustUvPackJobResult,
  rustMeshEdgeConnectedFaceGroups,
  rustMeshUvOverlapPairs,
  rustUvChartMesh,
  rustUvMeasureMesh,
  rustUvPackMesh,
  rustUvPackMeshes,
  rustUvStraightenMesh,
  rustUvUnwrapMesh,
} from '@forgeax/modeling-kernel';
import type { ComputeJobReport } from './compute/job';
import {
  MAX_PART_RATIO,
  type PartDensity,
  type PartList,
  partList,
  validParts,
} from './compute/uv-parts';
import { flagSharpness } from './crease';
import { cos } from './dmath';
import { failedPrecondition, invalidArgument, type ModelingError, modelingFailure } from './errors';
import { isRespectSharp, type NormalMode } from './finish';
import { dot, newell, normalize, type Tuple3, triangulateLoop } from './geom';
import {
  type CornerChannelName,
  EDGE_SEAM,
  EDGE_SHARP,
  type EditMesh,
  FACE_MIRRORED,
  NONE,
} from './mesh';
import type { EditMeshSoaViews } from './mesh-store';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import {
  definedProps,
  describePlan,
  describeSeams,
  type OpReport,
  pickDefined,
  trimArgs,
} from './model-helpers';
import { rustUvProject } from './model-rust';
import {
  canRunDirectRustJob,
  effectiveBudget,
  fingerprintRustStore,
  liveFaceIds,
  makeRustJobReport,
  mapRustFullOpError,
  resolveStoreSelector,
  storeFaceHalves,
  storeHasTag,
  storePosition,
} from './model-rust-jobs';
import type { Attribution, OpDiagnostic, ProjectOptions, RoleCounts } from './ops';
import { type PlanSeamsOptions, planSeamsOnRustStore } from './seams';
import type { FaceSelector } from './selectors';
import {
  type AutoUvOptions,
  autoUv,
  checkWrittenOnRustStore,
  type PackOptions,
  packUv,
  paddingTexels,
  type SeamSource,
  type StraightenOptions,
  type SwatchUvOptions,
  seamSelection,
  straightenUv,
  swatchUvOnRustStore,
  type TrimUvOptions,
  trimUvOnRustStore,
  type UnwrapOptions,
  type UvChannel,
  type UvContext,
  type UvPadding,
  unwrapUv,
} from './uv';
import {
  type Carrier,
  type ChannelOptions,
  channelOpOnRustStore,
  collectPatchTagIdsOnStore,
  type LightmapOptions,
  lightmapOnRustStore,
  lightmapUv,
} from './uv-channel';
import { type FromPatchOptions, uvFromPatchOnRustStore } from './uv-patch';

export interface ModelUvHost {
  getTolerance(): number;
  liveRustStore(): RustEditMeshStore | undefined;
  hasSurfaces(): boolean;
  domainChannel(): CornerChannelName;
  setDomainChannel(channel: CornerChannelName): void;
  carrier(): Carrier;
  uvContext(): UvContext;
  noteCarrierWrite(
    op: string,
    mesh: EditMesh,
    ids: readonly number[],
    channel: CornerChannelName | undefined,
    diagnostics: OpDiagnostic[],
  ): void;
  runRust(
    op: string,
    args: unknown,
    placement: object,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runBridge(
    op: string,
    faces: FaceSelector | undefined,
    args: object,
    placement: object,
    body: (
      mesh: EditMesh,
      ids: number[],
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
}

function recordArgs(faces: FaceSelector | undefined, args: object): object {
  return faces === undefined ? args : { selector: faces.description, ...args };
}

function resolveTargetFaces(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
): Result<{ readonly ids: number[]; readonly subset: boolean }, ModelingError> {
  if (faces === undefined) return ok({ ids: liveFaceIds(store), subset: false });
  const resolved = resolveStoreSelector(store, faces);
  if (!resolved.ok) return resolved;
  return ok({ ids: resolved.value, subset: true });
}

/** Construct the `model.uv` operator facade bound to a `Model` session host. */
export function createModelUvOps(host: ModelUvHost) {
  return {
    project: (options: ProjectOptions & { readonly faces?: FaceSelector }): OpReport => {
      return host.runRust('uv.project', options, {}, (store, _attr, diagnostics) => {
        let selected: ReadonlySet<number> | undefined;
        if (options.faces !== undefined && host.hasSurfaces()) {
          const ids = resolveStoreSelector(store, options.faces);
          if (ids.ok) selected = new Set(ids.value);
        }
        noteCarrierWriteOnRustStore(
          'uv.project',
          store,
          options.channel,
          host.carrier(),
          diagnostics,
          selected,
        );
        return rustUvProject(store, options, host.getTolerance(), diagnostics);
      });
    },
    unwrap: (options: UnwrapOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args =
        options.seams === undefined ? options : { ...options, seams: describeSeams(options.seams) };
      const faces = options.faces;
      if (canRunDirectRustJob(host.uvContext(), options)) {
        return host.runRust(
          'uv.unwrap',
          recordArgs(faces, args),
          {},
          (store, _attr, diagnostics) => {
            const target = resolveTargetFaces(store, faces);
            if (!target.ok) return target;
            return unwrapOnRustStore(
              store,
              target.value.ids,
              target.value.subset,
              options,
              host.uvContext(),
              host.carrier(),
              diagnostics,
            );
          },
        );
      }
      return host.runBridge('uv.unwrap', faces, args, {}, (mesh, ids, _attr, diagnostics) => {
        host.noteCarrierWrite('uv.unwrap', mesh, ids, options.channel, diagnostics);
        const seams = seamSelection(mesh, options.seams);
        if (!seams.ok) return seams;
        return unwrapUv(mesh, ids, options, seams.value, host.uvContext(), diagnostics);
      });
    },
    plan: (options: PlanSeamsOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args = describePlan(options);
      const faces = options.faces;
      return host.runRust('uv.plan', recordArgs(faces, args), {}, (store, _attr, diagnostics) => {
        let ids: number[] | undefined;
        if (faces !== undefined) {
          const resolved = resolveStoreSelector(store, faces);
          if (!resolved.ok) return resolved;
          ids = resolved.value;
        }
        return planSeamsOnRustStore(store, ids, options, host.uvContext(), diagnostics);
      });
    },
    fromPatch: (options: FromPatchOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      return host.runRust(
        'uv.fromPatch',
        recordArgs(faces, options),
        {},
        (store, _attr, diagnostics) => {
          const target = resolveTargetFaces(store, faces);
          if (!target.ok) return target;
          return uvFromPatchOnRustStore(
            store,
            target.value.ids,
            options,
            diagnostics,
            host.domainChannel(),
          );
        },
      );
    },
    channel: (options: ChannelOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      return host.runRust('uv.channel', recordArgs(faces, options), {}, (store) => {
        const target = resolveTargetFaces(store, faces);
        if (!target.ok) return target;
        return channelOpOnRustStore(store, target.value.ids, options, host.carrier());
      });
    },
    lightmap: (options: LightmapOptions): OpReport => {
      if (canRunDirectRustJob(host.uvContext(), {})) {
        return host.runRust('uv.lightmap', options, {}, (store, _attr, diagnostics) => {
          const all = liveFaceIds(store);
          const carrier = host.carrier();
          return lightmapOnRustStore(
            store,
            all,
            options,
            carrier,
            (channel) => host.setDomainChannel(channel),
            (packOpts) =>
              packOnRustStore(
                store,
                all,
                false,
                packOpts,
                host.uvContext(),
                { channel: carrier.channel, surfaces: [] },
                diagnostics,
              ),
            diagnostics,
          );
        });
      }
      return host.runBridge(
        'uv.lightmap',
        undefined,
        options,
        {},
        (mesh, ids, _attr, diagnostics) =>
          lightmapUv(mesh, ids, options, host.uvContext(), diagnostics, host.carrier(), (channel) =>
            host.setDomainChannel(channel),
          ),
      );
    },
    straighten: (options: StraightenOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args =
        options.edges === undefined ? options : { ...options, edges: options.edges.description };
      const faces = options.faces;
      if (canRunDirectRustJob(host.uvContext(), options)) {
        return host.runRust(
          'uv.straighten',
          recordArgs(faces, args),
          {},
          (store, _attr, diagnostics) => {
            const target = resolveTargetFaces(store, faces);
            if (!target.ok) return target;
            return straightenOnRustStore(
              store,
              target.value.ids,
              target.value.subset,
              options,
              host.uvContext(),
              host.carrier(),
              diagnostics,
            );
          },
        );
      }
      return host.runBridge('uv.straighten', faces, args, {}, (mesh, ids, _attr, diagnostics) => {
        host.noteCarrierWrite('uv.straighten', mesh, ids, options.channel, diagnostics);
        const edges = options.edges === undefined ? undefined : options.edges.resolve(mesh);
        if (edges !== undefined && !edges.ok) return edges;
        return straightenUv(mesh, ids, options, edges?.value, host.uvContext(), diagnostics);
      });
    },
    pack: (options: PackOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (canRunDirectRustJob(host.uvContext(), options)) {
        return host.runRust(
          'uv.pack',
          recordArgs(faces, options),
          {},
          (store, _attr, diagnostics) => {
            const target = resolveTargetFaces(store, faces);
            if (!target.ok) return target;
            return packOnRustStore(
              store,
              target.value.ids,
              target.value.subset,
              options,
              host.uvContext(),
              host.carrier(),
              diagnostics,
            );
          },
        );
      }
      return host.runBridge('uv.pack', faces, options, {}, (mesh, ids, _attr, diagnostics) => {
        host.noteCarrierWrite('uv.pack', mesh, ids, options.channel, diagnostics);
        return packUv(mesh, ids, options, host.uvContext(), diagnostics);
      });
    },
    auto: (options: AutoUvOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (canRunDirectRustJob(host.uvContext(), options)) {
        return host.runRust(
          'uv.auto',
          recordArgs(faces, options),
          {},
          (store, _attr, diagnostics) => {
            const target = resolveTargetFaces(store, faces);
            if (!target.ok) return target;
            return autoUvOnRustStore(
              store,
              target.value.ids,
              target.value.subset,
              options,
              host.uvContext(),
              host.carrier(),
              diagnostics,
            );
          },
        );
      }
      return host.runBridge('uv.auto', faces, options, {}, (mesh, ids, _attr, diagnostics) => {
        host.noteCarrierWrite('uv.auto', mesh, ids, options.channel, diagnostics);
        return autoUv(mesh, ids, options, host.uvContext(), diagnostics);
      });
    },
    trim: (options: TrimUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runRust(
        'uv.trim',
        recordArgs(options.faces, trimArgs(options)),
        {},
        (store, _attr, diagnostics) => {
          const resolved = resolveStoreSelector(store, options.faces);
          if (!resolved.ok) return resolved;
          noteCarrierWriteOnRustStore(
            'uv.trim',
            store,
            options.channel,
            host.carrier(),
            diagnostics,
            new Set(resolved.value),
          );
          return trimUvOnRustStore(store, resolved.value, options, diagnostics);
        },
      );
    },
    swatch: (options: SwatchUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runRust(
        'uv.swatch',
        recordArgs(options.faces, trimArgs(options)),
        {},
        (store, _attr, diagnostics) => {
          const resolved = resolveStoreSelector(store, options.faces);
          if (!resolved.ok) return resolved;
          noteCarrierWriteOnRustStore(
            'uv.swatch',
            store,
            options.channel,
            host.carrier(),
            diagnostics,
            new Set(resolved.value),
          );
          return swatchUvOnRustStore(store, resolved.value, options, diagnostics);
        },
      );
    },
  };
}

// =========================================================================
// Handle-Resident UV Operations (Zero FXEM Round-Trip)
// =========================================================================

const ALIVE = 0x80000000;
const UV_CHANNEL_IDS: Readonly<Record<UvChannel, 0 | 1>> = { uv0: 0, uv1: 1 };
const ISLAND_DETAIL_LIMIT = 32;
const DISTORTION_WARN = 4;
const RECTIFY_WARN = 1.25;
const MAX_OVERLAP_PASSES = 8;
const MAX_PACK_TILES = 64;
const UV_FORWARD_KEYS = ['channel', 'compute', 'budget'] as const;

interface UnwrapIslandSummary {
  readonly faces: number;
  readonly stretchL2: number;
  readonly stretchLinf: number;
  readonly areaDistortion: number;
  readonly overlaps?: number;
}

function faceHasSetChannel(v: EditMeshSoaViews, chSet: Uint8Array, face: number): boolean {
  const start = v.fHalf[face] ?? NONE;
  if (start === NONE) return false;
  let h = start;
  do {
    if ((chSet[h] ?? 0) !== 0) return true;
    h = v.hNext[h] ?? NONE;
  } while (h !== start && h !== NONE);
  return false;
}

function noteCarrierWriteOnRustStore(
  op: string,
  store: RustEditMeshStore,
  channel: CornerChannelName | undefined,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
  selected?: ReadonlySet<number>,
): void {
  const target = channel ?? 'uv0';
  if (target !== carrier.channel || carrier.surfaces.length === 0) return;
  const ch = store.channelViews(target);
  if (ch === undefined) return;
  const tagIds = collectPatchTagIdsOnStore(store, carrier.surfaces);
  if (tagIds.length === 0) return;
  const v = store.views();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    if (selected !== undefined && !selected.has(f)) continue;
    if (!tagIds.some((t) => storeHasTag(v, f, t))) continue;
    if (!faceHasSetChannel(v, ch.set, f)) continue;
    diagnostics.push({
      severity: 'warn',
      message: `${op} overwrites the patch domain held in ${target}; the exact surface normals of those faces are lost; write another channel, or move the domain first with uv.lightmap copyTo-uv2`,
      detail: { code: 'domain-overwritten', channel: target },
    });
    return;
  }
}

function hasMirroredFacesOnStore(store: RustEditMeshStore, faces: readonly number[]): boolean {
  const v = store.views();
  for (const f of faces) {
    if (((v.fFlags[f] ?? 0) & FACE_MIRRORED) !== 0) return true;
  }
  return false;
}

function checkStoreResolutionPadding(options: {
  readonly resolution: number;
  readonly padding: UvPadding;
}): Result<void, ModelingError> {
  if (!Number.isFinite(options.resolution)) {
    return invalidArgument('resolution is a finite number', { resolution: options.resolution });
  }
  if (!Number.isFinite(paddingTexels(options.padding))) {
    return invalidArgument(
      'padding is a finite number of texels or { mips: k } with k an integer in [0, 10]',
      { padding: options.padding },
    );
  }
  return ok(undefined);
}

function requireStoreFaceUvs(
  store: RustEditMeshStore,
  faces: readonly number[],
  channel: UvChannel,
  subject: string,
  hint: string,
): Result<void, ModelingError> {
  const v = store.views();
  const ch = store.channelViews(channel);
  for (const f of faces) {
    const start = v.fHalf[f] ?? NONE;
    if (start === NONE) continue;
    let h = start;
    do {
      if (ch === undefined || (ch.set[h] ?? 0) === 0) {
        return failedPrecondition(`every ${subject} has ${channel}`, { face: f, channel }, hint);
      }
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);
  }
  return ok(undefined);
}

function crossedEdgesOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  channel: UvChannel,
  flags: number,
): number {
  const v = store.views();
  const ch = store.channelViews(channel);
  if (ch === undefined) return 0;
  const inFaces = new Set(faces);
  let crossing = 0;
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    if (((v.eFlags[e] ?? 0) & flags) === 0) continue;
    const h0 = e * 2;
    const h1 = h0 + 1;
    const f0 = v.hFace[h0] ?? NONE;
    const f1 = v.hFace[h1] ?? NONE;
    if (f0 === NONE || f1 === NONE || !inFaces.has(f0) || !inFaces.has(f1)) continue;
    const n0 = v.hNext[h0] ?? NONE;
    const n1 = v.hNext[h1] ?? NONE;
    if (n0 === NONE || n1 === NONE) continue;
    const eq = (a: number, b: number) =>
      (ch.set[a] ?? 0) !== 0 &&
      (ch.set[b] ?? 0) !== 0 &&
      ch.values[a * 2] === ch.values[b * 2] &&
      ch.values[a * 2 + 1] === ch.values[b * 2 + 1];
    if (eq(h0, n1) && eq(n0, h1)) crossing++;
  }
  return crossing;
}

function resolveSeamSelectionOnStore(
  store: RustEditMeshStore,
  seams: SeamSource | undefined,
): Result<number[], ModelingError> {
  if (seams === undefined || seams === 'marked' || seams === 'sharp') return ok([]);
  if (typeof seams === 'string' || seams.domain !== 'edge') {
    return invalidArgument("seams is 'marked', 'sharp' or an edge selector", {
      seams: typeof seams === 'string' ? seams : seams.description,
    });
  }
  return resolveStoreSelector(store, seams);
}

function applyTempSeamsOnStore(
  store: RustEditMeshStore,
  seams: SeamSource | undefined,
  extraEdges: readonly number[],
): Uint8Array {
  const v = store.views();
  const edgeHW = v.halfHighWater >> 1;
  const saved = new Uint8Array(v.eFlags.subarray(0, edgeHW));
  const extra = extraEdges.length > 0 ? new Set(extraEdges) : undefined;
  const hardFlags = seams === 'sharp' ? EDGE_SEAM | EDGE_SHARP : EDGE_SEAM;
  for (let e = 0; e < edgeHW; e++) {
    const fl = saved[e] ?? 0;
    v.eFlags[e] = (fl & hardFlags) !== 0 || extra?.has(e) === true ? EDGE_SEAM : 0;
  }
  return saved;
}

function restoreEdgeFlagsOnStore(store: RustEditMeshStore, saved: Uint8Array): void {
  store.views().eFlags.set(saved);
}

function uvReportSummary(report: ComputeJobReport) {
  return {
    backend: report.backend,
    backendIdentity: report.backendIdentity,
    quality: report.quality,
    cacheKey: report.cacheKey,
    metrics: report.metrics,
  };
}

function emitUnwrapDiagnostics(
  method: 'lscm' | 'expmap' | 'rectify',
  refine: 'slim' | undefined,
  islands: readonly UnwrapIslandSummary[],
  faceIsland: Int32Array,
  targetFaces: readonly number[],
  report: ComputeJobReport,
  diagnostics: OpDiagnostic[],
): void {
  const firstFace = new Map<number, number>();
  for (const f of targetFaces) {
    const island = faceIsland[f] ?? NONE;
    if (island !== NONE && !firstFace.has(island)) firstFace.set(island, f);
  }
  const indexed = islands.map((island, index) => ({
    index,
    face: firstFace.get(index) as number,
    island,
  }));
  const distorted = indexed.filter(({ island }) => island.areaDistortion >= DISTORTION_WARN);
  if (distorted.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.unwrap: ${distorted.length} island(s) are heavily distorted (area distortion >= ${DISTORTION_WARN}); add seams that shorten them or cut non-developable parts (pockets, bumps) into their own islands`,
      detail: {
        islands: distorted.slice(0, ISLAND_DETAIL_LIMIT).map(({ index, face, island }) => ({
          island: index,
          face,
          faces: island.faces,
          stretchL2: island.stretchL2,
          areaDistortion: island.areaDistortion,
        })),
      },
    });
  }
  if (method === 'rectify') {
    const bent = indexed.filter(({ island }) => island.areaDistortion >= RECTIFY_WARN);
    if (bent.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.unwrap (rectify): ${bent.length} island(s) do not develop as straight grids (area distortion >= ${RECTIFY_WARN}); unwrap them with lscm or cut their curved parts off`,
        detail: {
          islands: bent.slice(0, ISLAND_DETAIL_LIMIT).map(({ index, face, island }) => ({
            island: index,
            face,
            areaDistortion: island.areaDistortion,
          })),
        },
      });
    }
  }
  const metrics = report.metrics;
  if (refine !== undefined) {
    const overlapping = indexed.filter(({ island }) => (island.overlaps ?? 0) > 0);
    if (overlapping.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.unwrap (slim): ${metrics.overlaps as number} triangle pair(s) overlap in UV inside ${overlapping.length} island(s); refinement keeps a layout only when it overlaps no more than its start, so add seams that cut these islands open`,
        detail: {
          overlaps: metrics.overlaps as number,
          islands: overlapping.slice(0, ISLAND_DETAIL_LIMIT).map(({ index, face, island }) => ({
            island: index,
            face,
            faces: island.faces,
            overlaps: island.overlaps as number,
          })),
        },
      });
    }
  }
  diagnostics.push({
    severity: 'info',
    message: `uv.unwrap (${method}${refine === undefined ? '' : ` + ${refine} refine: ${metrics.refined as number} refined, ${(metrics.refineRejected as number) + (metrics.refineUnavailable as number)} kept`}) flattened ${islands.length} island(s) on the ${report.backend} backend (${report.quality})`,
    detail: {
      ...uvReportSummary(report),
      islands: islands.slice(0, ISLAND_DETAIL_LIMIT),
    },
  });
}

function validateUnwrapStoreOptions(options: UnwrapOptions): Result<
  {
    readonly method: 'lscm' | 'expmap' | 'rectify';
    readonly pins: 'boundary' | 'extent';
    readonly tolerance: number;
  },
  ModelingError
> {
  const method = options.method ?? 'lscm';
  if (method !== 'lscm' && method !== 'expmap' && method !== 'rectify') {
    return invalidArgument("method is 'lscm', 'expmap' or 'rectify'", { method });
  }
  if (options.refine !== undefined && options.refine !== 'slim') {
    return invalidArgument("refine is 'slim' when given", { refine: options.refine });
  }
  const pins = options.pins ?? 'boundary';
  if (pins !== 'boundary' && pins !== 'extent') {
    return invalidArgument("pins is 'boundary' or 'extent'", { pins });
  }
  const tolerance = options.tolerance ?? 1e-9;
  if (!(tolerance > 0 && tolerance < 1)) {
    return invalidArgument('tolerance is in (0, 1)', { tolerance });
  }
  if (
    options.maxIterations !== undefined &&
    !(Number.isInteger(options.maxIterations) && options.maxIterations >= 1)
  ) {
    return invalidArgument('maxIterations is an integer >= 1', {
      maxIterations: options.maxIterations,
    });
  }
  return ok({ method, pins, tolerance });
}

function unwrapOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  options: UnwrapOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
  extraSeams: readonly number[] = [],
  start?: 'expmap',
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore(
    'uv.unwrap',
    store,
    options.channel,
    carrier,
    diagnostics,
    isSubset ? new Set(targetFaces) : undefined,
  );
  const seamEdges = resolveSeamSelectionOnStore(store, options.seams);
  if (!seamEdges.ok) return seamEdges;
  const validated = validateUnwrapStoreOptions(options);
  if (!validated.ok) return validated;
  const { method, pins, tolerance } = validated.value;
  const channel = options.channel ?? 'uv0';
  const channelId = UV_CHANNEL_IDS[channel];
  const budget = effectiveBudget(context, options);
  const combinedSeams =
    extraSeams.length === 0 ? seamEdges.value : [...seamEdges.value, ...extraSeams];
  const saved = applyTempSeamsOnStore(store, options.seams, combinedSeams);
  const fp = fingerprintRustStore(store);
  try {
    const raw = rustUvUnwrapMesh(store.rustMesh, {
      method,
      pins,
      tolerance,
      ...(options.maxIterations === undefined ? {} : { maxIterations: options.maxIterations }),
      ...(start === undefined ? {} : { start }),
      ...(options.refine === undefined ? {} : { refine: options.refine }),
      channelId,
      ...(isSubset ? { faces: targetFaces } : {}),
      budget,
    });
    if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
    if (!raw.value.ok) return err(mapRustFullOpError(raw.value.error, budget));
    const res = raw.value.value;
    const report = makeRustJobReport(
      'uv.unwrap',
      [fp],
      definedProps({
        method,
        pins,
        tolerance,
        ...pickDefined(options, ['maxIterations', 'refine']),
        start,
      }),
      res.workSpent,
      res.metrics,
    );
    checkWrittenOnRustStore(store, targetFaces, channel, 'uv.unwrap', diagnostics);
    emitUnwrapDiagnostics(
      method,
      options.refine,
      res.islands as unknown as readonly UnwrapIslandSummary[],
      res.faceIsland,
      targetFaces,
      report,
      diagnostics,
    );
    return ok({ unwrapped: targetFaces.length });
  } finally {
    restoreEdgeFlagsOnStore(store, saved);
  }
}

function buildPackRustParams(
  options: PackOptions,
  context: UvContext,
  parts: PartList | undefined,
  channelId: 0 | 1,
  faces: readonly number[] | undefined,
  hasMirrored: boolean,
  writeOnlyIndex?: number,
): RustPackJobParamsInput {
  const rotate = options.rotate ?? true;
  const tiles = options.tiles;
  const byTag = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  const priority =
    options.priority !== undefined && Object.keys(options.priority).length > 0
      ? Object.entries(options.priority).sort(byTag)
      : undefined;
  return definedProps({
    resolution: options.resolution,
    padding: paddingTexels(options.padding),
    rotate: rotate !== false,
    normalize: options.normalize ?? true,
    ...pickDefined(options, ['method', 'orient', 'stack', 'snap', 'groups', 'fill']),
    rotateStep: typeof rotate === 'object' ? rotate.step : undefined,
    mirrorTolerance: options.stack === 'mirrored' || hasMirrored ? context.tolerance : undefined,
    tiles:
      tiles === undefined
        ? undefined
        : definedProps({
            across: tiles.across,
            down: tiles.down,
            by: tiles.by,
            zones: tiles.zones === undefined ? undefined : Object.entries(tiles.zones).sort(byTag),
          }),
    priority,
    density:
      options.density === undefined
        ? undefined
        : definedProps({
            target: options.density.target,
            tolerance: options.density.tolerance ?? 0,
            parts,
          }),
    channelId,
    writeOnlyIndex,
    faces,
    budget: effectiveBudget(context, options),
  }) as RustPackJobParamsInput;
}

function validatePackTilesParams(
  tiles: NonNullable<RustPackJobParamsInput['tiles']>,
  method: 'skyline' | 'raster',
  groups: readonly string[] | undefined,
): Result<void, ModelingError> {
  const down = tiles.down ?? 1;
  const zones = tiles.zones;
  const inGrid = (cell: readonly number[]) =>
    Number.isInteger(cell[0]) &&
    Number.isInteger(cell[1]) &&
    (cell[0] as number) >= 0 &&
    (cell[0] as number) < tiles.across &&
    (cell[1] as number) >= 0 &&
    (tiles.down === undefined || (cell[1] as number) < down);
  if (
    method !== 'raster' ||
    !(Number.isInteger(tiles.across) && tiles.across >= 1) ||
    !(Number.isInteger(down) && down >= 1) ||
    tiles.across * down > MAX_PACK_TILES ||
    (tiles.by !== 'group' && tiles.by !== 'zone' && tiles.by !== 'fit') ||
    (tiles.by !== 'fit' && groups === undefined) ||
    (tiles.by === 'zone') !== (zones !== undefined) ||
    (zones !== undefined && !zones.every(([tag, cell]) => tag.length > 0 && inGrid(cell)))
  ) {
    return invalidArgument(
      `tiles is { across >= 1, down >= 1, by: 'group' | 'zone' | 'fit' } with at most ${MAX_PACK_TILES} tiles, method 'raster', groups for group and zone, and zones (cells inside the grid) only for zone`,
      { tiles },
    );
  }
  return ok(undefined);
}

function validatePackDensityParam(
  density: RustPackJobParamsInput['density'],
  normalize: boolean,
): Result<void, ModelingError> {
  if (density === undefined) return ok(undefined);
  const targetOk =
    density.target === undefined || (Number.isFinite(density.target) && density.target > 0);
  const tolOk =
    Number.isFinite(density.tolerance) &&
    density.tolerance >= 0 &&
    density.tolerance < 1 &&
    (density.target !== undefined || density.tolerance === 0);
  if (!(targetOk && tolOk)) {
    return invalidArgument(
      'density is { target > 0 texels per meter, tolerance in [0, 1) } (tolerance needs a target)',
      { density },
    );
  }
  const parts = density.parts;
  if (parts !== undefined && !(normalize && validParts(parts))) {
    return invalidArgument(
      `density parts are tag names with multipliers above 0 that, with the base 1, span at most ${MAX_PART_RATIO}x, on normalized islands`,
      { parts, normalize },
      `give each tag a finite multiplier > 0 (1 = the base density) with largest / smallest (1 included) at most ${MAX_PART_RATIO}; keep normalize on`,
    );
  }
  return ok(undefined);
}

function validatePackRustExtras(
  params: RustPackJobParamsInput,
  method: 'skyline' | 'raster',
): Result<void, ModelingError> {
  if (params.groups !== undefined && (method !== 'raster' || params.groups.length === 0)) {
    return invalidArgument("groups need method 'raster' and a tag list", {
      method,
      groups: params.groups.length,
    });
  }
  if (
    params.priority !== undefined &&
    (method !== 'raster' ||
      !params.priority.every(
        ([tag, value]) => typeof tag === 'string' && tag.length > 0 && Number.isFinite(value),
      ))
  ) {
    return invalidArgument(
      "priority maps non-empty face tags to finite numbers and needs method 'raster'",
      { method },
    );
  }
  if (params.tiles !== undefined) {
    const tilesOk = validatePackTilesParams(params.tiles, method, params.groups);
    if (!tilesOk.ok) return tilesOk;
  }
  if (
    params.fill !== undefined &&
    (params.groups === undefined || (params.fill !== 'proportional' && params.fill !== 'tight'))
  ) {
    return invalidArgument("fill is 'proportional' or 'tight' and needs groups", {
      fill: params.fill,
    });
  }
  return validatePackDensityParam(params.density, params.normalize);
}

function validatePackOrientAndStack(params: RustPackJobParamsInput): Result<void, ModelingError> {
  if (
    params.orient !== undefined &&
    params.orient !== 'minimal' &&
    params.orient !== 'straight' &&
    params.orient !== 'worldUp'
  ) {
    return invalidArgument("orient is 'minimal', 'straight' or 'worldUp'", {
      orient: params.orient,
    });
  }
  if (
    params.stack !== undefined &&
    typeof params.stack !== 'boolean' &&
    params.stack !== 'mirrored'
  ) {
    return invalidArgument("stack is a boolean or 'mirrored'", { stack: params.stack });
  }
  if (
    params.mirrorTolerance !== undefined &&
    !(Number.isFinite(params.mirrorTolerance) && params.mirrorTolerance >= 0)
  ) {
    return invalidArgument('mirrorTolerance is a finite number of at least 0', {
      mirrorTolerance: params.mirrorTolerance,
    });
  }
  if (params.rotateStep !== undefined && params.rotateStep !== 90 && params.rotateStep !== 45) {
    return invalidArgument('rotate step is 90 or 45 degrees', { step: params.rotateStep });
  }
  return ok(undefined);
}

function validatePackRustParams(params: RustPackJobParamsInput): Result<void, ModelingError> {
  const { resolution, padding } = params;
  if (!(Number.isInteger(resolution) && resolution >= 16 && resolution <= 16384)) {
    return invalidArgument('resolution is an integer in [16, 16384]', { resolution });
  }
  if (!(Number.isInteger(padding) && padding >= 0 && padding < resolution / 4)) {
    return invalidArgument('padding is an integer texel count in [0, resolution / 4)', {
      padding,
    });
  }
  const method = params.method ?? 'skyline';
  if (method !== 'skyline' && method !== 'raster') {
    return invalidArgument("method is 'skyline' or 'raster'", { method });
  }
  const orientOk = validatePackOrientAndStack(params);
  if (!orientOk.ok) return orientOk;
  return validatePackRustExtras(params, method);
}

function partOfFacesOnViews(
  v: EditMeshSoaViews,
  faces: readonly number[],
  ids: readonly number[],
): { readonly part: number; readonly mixed: boolean } {
  let best = ids.length;
  let most = 0;
  let present = 0;
  for (const [k, id] of ids.entries()) {
    if (id < 0) continue;
    let count = 0;
    for (const f of faces) if (storeHasTag(v, f, id)) count++;
    if (count > 0) present++;
    if (count > most) {
      most = count;
      best = k;
    }
  }
  return { part: best, mixed: present > 1 };
}

function storeFaceAreas(
  v: EditMeshSoaViews,
  values: Float32Array,
  f: number,
): readonly [number, number] {
  const halves = storeFaceHalves(v, f);
  if (halves.length < 3) return [0, 0];
  const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  const n = newell(pts);
  const a3 = 0.5 * Math.sqrt(dot(n, n));
  const indices = halves.length === 3 ? [0, 1, 2] : triangulateLoop(pts);
  let au = 0;
  if (indices !== undefined) {
    for (let i = 0; i < indices.length; i += 3) {
      const h0 = halves[indices[i] as number] as number;
      const h1 = halves[indices[i + 1] as number] as number;
      const h2 = halves[indices[i + 2] as number] as number;
      const u0 = values[h0 * 2] ?? 0;
      const v0 = values[h0 * 2 + 1] ?? 0;
      const u1 = values[h1 * 2] ?? 0;
      const v1 = values[h1 * 2 + 1] ?? 0;
      const u2 = values[h2 * 2] ?? 0;
      const v2 = values[h2 * 2 + 1] ?? 0;
      au += Math.abs((u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0)) / 2;
    }
  }
  return [a3, au];
}

function summarizePartTable(
  v: EditMeshSoaViews,
  islandFaces: readonly (readonly number[])[],
  islandAreas: readonly { readonly area3d: number; readonly areaUv: number }[],
  tagIds: readonly number[],
  parts: PartList,
  resolution: number,
  metrics: Readonly<Record<string, number>>,
) {
  let mixed = 0;
  const sums = Array.from({ length: parts.length + 1 }, () => ({ n: 0, a3: 0, au: 0 }));
  for (let i = 0; i < islandFaces.length; i++) {
    const owner = partOfFacesOnViews(v, islandFaces[i] as readonly number[], tagIds);
    if (owner.mixed) mixed++;
    const s = sums[owner.part] as { n: number; a3: number; au: number };
    const area = islandAreas[i] as { readonly area3d: number; readonly areaUv: number };
    s.n++;
    s.a3 += area.area3d;
    s.au += area.areaUv;
  }
  const base = metrics.texelsPerUnit ?? 0;
  const rows = sums
    .map((s, k): PartDensity & { readonly ratio: number } => {
      const listed = parts[k];
      const texelsPerMeter = s.a3 > 0 ? resolution * Math.sqrt(s.au / s.a3) : 0;
      return {
        part: listed === undefined ? null : listed[0],
        multiplier: listed === undefined ? 1 : listed[1],
        islands: s.n,
        area3d: s.a3,
        texelsPerMeter,
        ratio: base > 0 ? texelsPerMeter / base : 0,
      };
    })
    .filter((r) => r.part !== null || r.islands > 0);
  return { mixed, rows };
}

function partTableOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  channel: UvChannel,
  channelId: 0 | 1,
  parts: PartList,
  resolution: number,
  metrics: Readonly<Record<string, number>>,
) {
  const v = store.views();
  const tagIds = parts.map(([tag]) => store.internTag(tag, false));
  if (!isSubset) {
    const measured = rustUvMeasureMesh(store.rustMesh, channelId);
    if (!measured.ok || !measured.value.ok) return undefined;
    const m = measured.value.value;
    const islandFaces: number[][] = m.islands.map(() => []);
    for (const f of targetFaces) {
      const island = m.faceIsland[f] ?? NONE;
      if (island !== NONE) (islandFaces[island] as number[]).push(f);
    }
    return summarizePartTable(v, islandFaces, m.islands, tagIds, parts, resolution, metrics);
  }
  const grouped = rustMeshEdgeConnectedFaceGroups(store.rustMesh, {
    faces: targetFaces,
    rule: { kind: 'joined-corner', channelId, coordinates: 2 },
    order: 'input',
  });
  const ch = store.channelViews(channel);
  if (!grouped.ok || ch === undefined) return undefined;
  const islandFaces = grouped.value.map((g) => Array.from(g));
  const islandAreas = islandFaces.map((fs) => {
    let area3d = 0;
    let areaUv = 0;
    for (const f of fs) {
      const [a3, au] = storeFaceAreas(v, ch.values, f);
      area3d += a3;
      areaUv += au;
    }
    return { area3d, areaUv };
  });
  return summarizePartTable(v, islandFaces, islandAreas, tagIds, parts, resolution, metrics);
}

function collectPackPeers(
  store: RustEditMeshStore,
  options: PackOptions,
  channel: UvChannel,
): Result<
  {
    readonly meshList: RustEditMesh[];
    readonly fingerprints: Uint8Array[];
    readonly tempStores: RustEditMeshStore[];
    readonly own: number;
  },
  ModelingError
> {
  const sessions = options.with ?? [];
  const meshList: RustEditMesh[] = [];
  const fingerprints: Uint8Array[] = [];
  const tempStores: RustEditMeshStore[] = [];
  let own = 0;
  const ownFp = fingerprintRustStore(store);
  if (!sessions.some((m) => m._liveRustStore() === store)) {
    meshList.push(store.rustMesh);
    fingerprints.push(ownFp);
  }
  for (const other of sessions) {
    if (other._liveRustStore() === store) {
      own = meshList.length;
      meshList.push(store.rustMesh);
      fingerprints.push(ownFp);
      continue;
    }
    if (other.poisoned !== undefined) {
      for (const t of tempStores) t.dispose();
      return err(other.poisoned);
    }
    let otherStore = other._liveRustStore();
    if (otherStore === undefined) {
      const synced = syncTsToRust(other.editMesh);
      if (!synced.ok) {
        for (const t of tempStores) t.dispose();
        return synced;
      }
      otherStore = synced.value;
      tempStores.push(otherStore);
    }
    const otherUvs = requireStoreFaceUvs(
      otherStore,
      liveFaceIds(otherStore),
      channel,
      'face of every shared session',
      'unwrap the other sessions before packing them together',
    );
    if (!otherUvs.ok) {
      for (const t of tempStores) t.dispose();
      return otherUvs;
    }
    meshList.push(otherStore.rustMesh);
    fingerprints.push(fingerprintRustStore(otherStore));
  }
  return ok({ meshList, fingerprints, tempStores, own });
}

function emitPackMirrorDiagnostics(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  channel: UvChannel,
  options: PackOptions,
  res: RustUvPackJobResult,
  own: number,
  diagnostics: OpDiagnostic[],
): void {
  const followers = new Set<number>();
  if (options.stack === 'mirrored' && own === 0) {
    for (const f of targetFaces) {
      const island = res.faceIsland[f] ?? NONE;
      if (island !== NONE && res.placements[island]?.mirrored === true) followers.add(f);
    }
  }
  const mirror = res.mirror;
  const partnerMap = new Map<number, number>();
  const reflected = new Set<number>();
  if (mirror !== undefined) {
    for (const [copy, orig] of mirror.partner) {
      partnerMap.set(copy, orig);
      if (!followers.has(copy)) reflected.add(copy);
    }
  }
  const unstacked = checkWrittenOnRustStore(
    store,
    targetFaces,
    channel,
    'uv.pack',
    diagnostics,
    followers,
    reflected,
  );
  if (unstacked.length > 0) {
    const stacking = options.stack === 'mirrored';
    const unpairedCount = mirror?.unpaired.length ?? 0;
    diagnostics.push({
      severity: 'warn',
      message: `uv.pack: ${unstacked.length} mirrored face(s) carry the reflected UVs of their partner (from uv.plan mirror 'mirrored') but ${
        stacking
          ? `were not stacked on it: ${
              unpairedCount > 0
                ? `${unpairedCount} copy face(s) reflect no original face, so the pairing is partial`
                : "its island does not cover the same faces as its partner's island"
            }`
          : "were not stacked, because the pack stacks mirrored islands only with stack 'mirrored'"
      }; the island keeps its own texels and its triangles stay inverted. ${
        stacking
          ? "Repair the copy and re-plan, or plan with mirror 'unique'"
          : "Pack with stack 'mirrored', or plan with mirror 'unique'"
      }`,
      detail: {
        reflectedUnstacked: unstacked.length,
        unpairedCopies: unpairedCount,
        faces: unstacked.slice(0, ISLAND_DETAIL_LIMIT),
      },
    });
  }
  if (followers.size > 0 && mirror !== undefined) {
    const odd = mirror.asymmetric.filter((f) => followers.has(f));
    if (odd.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.pack: ${odd.length} mirrored face(s) share texels with a partner that has another material or tag set; give the copy its own island (plan with mirror 'unique') or make the halves equal`,
        detail: {
          faces: odd.slice(0, ISLAND_DETAIL_LIMIT).map((f) => ({
            face: f,
            partner: partnerMap.get(f),
          })),
        },
      });
    }
  }
}

function emitPackPartWarnings(
  table: ReturnType<typeof partTableOnRustStore>,
  diagnostics: OpDiagnostic[],
): void {
  if (table === undefined) return;
  const empty = table.rows.filter((r) => r.part !== null && r.islands === 0).map((r) => r.part);
  if (empty.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.pack density parts ${empty.join(', ')} match no island: no face carries the tag`,
      detail: { parts: empty },
    });
  }
  if (table.mixed > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.pack: ${table.mixed} island(s) carry faces of several density parts and take the majority part; cut the part borders as seams (uv.plan tagBorders)`,
      detail: { islands: table.mixed },
    });
  }
}

function packOnceOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  options: PackOptions,
  context: UvContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const channel = options.channel ?? 'uv0';
  const channelId = UV_CHANNEL_IDS[channel];
  const checked = checkStoreResolutionPadding(options);
  if (!checked.ok) return checked;
  const ownUvs = requireStoreFaceUvs(
    store,
    targetFaces,
    channel,
    'packed face',
    'unwrap (m.uv.unwrap) or project (m.uv.project) these faces before packing',
  );
  if (!ownUvs.ok) return ownUvs;
  const peers = collectPackPeers(store, options, channel);
  if (!peers.ok) return peers;
  const { meshList, fingerprints, tempStores, own } = peers.value;
  try {
    const parts = partList(options.density?.parts);
    const hasMirrored = hasMirroredFacesOnStore(store, targetFaces);
    const rustParams = buildPackRustParams(
      options,
      context,
      parts,
      channelId,
      isSubset ? targetFaces : undefined,
      hasMirrored,
      meshList.length > 1 ? own : undefined,
    );
    const valid = validatePackRustParams(rustParams);
    if (!valid.ok) return valid;
    const raw =
      meshList.length === 1
        ? rustUvPackMesh(store.rustMesh, rustParams)
        : rustUvPackMeshes(meshList, rustParams);
    if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
    if (!raw.value.ok) return err(mapRustFullOpError(raw.value.error, rustParams.budget));
    const res = raw.value.value;
    const {
      budget: _unusedBudget,
      channelId: _unusedCh,
      writeOnlyIndex: _unusedWoi,
      faces: _unusedFaces,
      mirrorTolerance: _unusedMt,
      ...cacheBase
    } = rustParams;
    const cacheParams = definedProps({
      ...cacheBase,
      mirrorTolerance: options.stack === 'mirrored' ? context.tolerance : undefined,
    });
    const report = makeRustJobReport(
      'uv.pack',
      fingerprints,
      cacheParams,
      res.workSpent,
      res.metrics,
    );
    emitPackMirrorDiagnostics(store, targetFaces, channel, options, res, own, diagnostics);
    const table =
      parts === undefined
        ? undefined
        : partTableOnRustStore(
            store,
            targetFaces,
            isSubset,
            channel,
            channelId,
            parts,
            options.resolution,
            report.metrics,
          );
    diagnostics.push({
      severity: 'info',
      message: `uv.pack placed ${res.placements.length} island(s) in a ${options.resolution} texel atlas on the ${report.backend} backend (${report.quality})`,
      detail: {
        ...uvReportSummary(report),
        ...(options.stack === undefined || options.stack === false
          ? {}
          : {
              pairs: report.metrics.stacked,
              mirroredPairs: report.metrics.mirrored,
              unpaired: report.metrics.mirrorUnpaired,
              texelsSaved: Math.round(report.metrics.texelsSaved ?? 0),
            }),
        ...(table === undefined ? {} : { parts: table.rows }),
      },
    });
    emitPackPartWarnings(table, diagnostics);
    return ok({ packed: targetFaces.length });
  } finally {
    for (const t of tempStores) t.dispose();
  }
}

function packOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  options: PackOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore(
    'uv.pack',
    store,
    options.channel,
    carrier,
    diagnostics,
    isSubset ? new Set(targetFaces) : undefined,
  );
  const passes = options.resolveOverlaps ?? 0;
  if (!Number.isInteger(passes) || passes < 0 || passes > MAX_OVERLAP_PASSES) {
    return invalidArgument(`resolveOverlaps is an integer in [0, ${MAX_OVERLAP_PASSES}]`, {
      resolveOverlaps: options.resolveOverlaps,
    });
  }
  if (passes === 0) {
    return packOnceOnRustStore(store, targetFaces, isSubset, options, context, diagnostics);
  }
  const channel = options.channel ?? 'uv0';
  const channelId = UV_CHANNEL_IDS[channel];
  let scratch: OpDiagnostic[] = [];
  let packed = packOnceOnRustStore(store, targetFaces, isSubset, options, context, scratch);
  const overlapQuery = () =>
    rustMeshUvOverlapPairs(store.rustMesh, isSubset ? targetFaces : undefined, channelId);
  let pairsRes = packed.ok ? overlapQuery() : ok<[number, number][]>([]);
  if (!pairsRes.ok) return err(kernelErrorToModelingError(pairsRes.error));
  let pairs = pairsRes.value;
  const before = scratch.find((d) => d.severity === 'info')?.detail?.metrics as
    | { islands?: number; texelsPerMeter?: number }
    | undefined;
  let used = 0;
  while (packed.ok && pairs.length > 0 && used < passes) {
    used++;
    const split = new Set<number>(pairs.flat());
    const v = store.views();
    const cuts = new Set<number>();
    for (const f of split) for (const h of storeFaceHalves(v, f)) cuts.add(h >> 1);
    const flattened = unwrapOnRustStore(
      store,
      [...split].sort((a, b) => a - b),
      true,
      { method: 'lscm', seams: 'marked', ...pickDefined(options, UV_FORWARD_KEYS) },
      context,
      { channel: carrier.channel, surfaces: [] },
      [],
      [...cuts].sort((a, b) => a - b),
    );
    if (!flattened.ok) return flattened;
    scratch = [];
    packed = packOnceOnRustStore(store, targetFaces, isSubset, options, context, scratch);
    pairsRes = packed.ok ? overlapQuery() : ok<[number, number][]>([]);
    if (!pairsRes.ok) return err(kernelErrorToModelingError(pairsRes.error));
    pairs = pairsRes.value;
  }
  if (!packed.ok) return packed;
  for (const d of scratch) {
    diagnostics.push(
      d.severity === 'info'
        ? {
            ...d,
            detail: {
              ...d.detail,
              overlaps: pairs.length,
              overlapPasses: used,
              islandsBefore: before?.islands,
              texelsPerMeterBefore: before?.texelsPerMeter,
            },
          }
        : d,
    );
  }
  if (pairs.length > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.pack: ${pairs.length} triangle pair(s) still overlap in UV after ${used} repair pass(es); raise resolveOverlaps or add seams that cut these faces`,
      detail: {
        overlaps: pairs.length,
        overlapPasses: used,
        faces: pairs.slice(0, ISLAND_DETAIL_LIMIT),
      },
    });
  }
  return packed;
}

function storeFaceNormal(v: EditMeshSoaViews, f: number): Tuple3 {
  const halves = storeFaceHalves(v, f);
  const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  return normalize(newell(pts));
}

function collectShadingHardEdgesOnStore(
  v: EditMeshSoaViews,
  savedFlags: Uint8Array,
  faces: readonly number[],
  normals: NormalMode,
): number[] {
  const inside = new Set(faces);
  const cosLimit = normals.mode === 'autoSmooth' ? cos((normals.angle * Math.PI) / 180) - 1e-12 : 0;
  const normalCache = new Map<number, Tuple3>();
  const getNormal = (f: number): Tuple3 => {
    let n = normalCache.get(f);
    if (n === undefined) {
      n = storeFaceNormal(v, f);
      normalCache.set(f, n);
    }
    return n;
  };
  const hard = new Set<number>();
  for (const f of faces) {
    for (const h of storeFaceHalves(v, f)) {
      const other = v.hFace[h ^ 1] ?? NONE;
      if (other === NONE || !inside.has(other)) continue;
      const e = h >> 1;
      if (hard.has(e)) continue;
      if (
        normals.mode === 'flat' ||
        flagSharpness(savedFlags[e] ?? 0) === Infinity ||
        (normals.mode === 'autoSmooth' && dot(getNormal(f), getNormal(other)) < cosLimit)
      ) {
        hard.add(e);
      }
    }
  }
  return [...hard].sort((a, b) => a - b);
}

function validateAutoUvStoreOptions(options: AutoUvOptions): Result<
  {
    readonly respectSharp: boolean | NormalMode;
    readonly maxCharts: number;
    readonly maxDistortion: number;
    readonly maxNormalDeviation: number;
  },
  ModelingError
> {
  const respectSharp = options.respectSharp === undefined ? true : options.respectSharp;
  if (!isRespectSharp(respectSharp)) {
    return invalidArgument('respectSharp is a boolean or a NormalMode', { respectSharp });
  }
  const checked = checkStoreResolutionPadding(options);
  if (!checked.ok) return checked;
  const maxCharts = options.maxCharts ?? 100;
  const maxDistortion = options.maxDistortion ?? 1.5;
  const maxNormalDeviation = options.maxNormalDeviation ?? 45;
  if (!Number.isInteger(maxCharts) || maxCharts < 1) {
    return invalidArgument('maxCharts is a positive integer', { maxCharts });
  }
  if (!(Number.isFinite(maxDistortion) && maxDistortion >= 1)) {
    return invalidArgument('maxDistortion is a finite number >= 1', { maxDistortion });
  }
  if (
    !(Number.isFinite(maxNormalDeviation) && maxNormalDeviation > 0 && maxNormalDeviation <= 180)
  ) {
    return invalidArgument('maxNormalDeviation is in (0, 180] degrees', { maxNormalDeviation });
  }
  return ok({ respectSharp, maxCharts, maxDistortion, maxNormalDeviation });
}

function lastInfoMetrics(
  diagnostics: readonly OpDiagnostic[],
  start: number,
): Readonly<Record<string, number>> {
  const last = diagnostics
    .slice(start)
    .filter((d) => d.severity === 'info')
    .at(-1);
  return (
    (last?.detail as { metrics?: Readonly<Record<string, number>> } | undefined)?.metrics ?? {}
  );
}

function autoUvOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  options: AutoUvOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore(
    'uv.auto',
    store,
    options.channel,
    carrier,
    diagnostics,
    isSubset ? new Set(targetFaces) : undefined,
  );
  const validated = validateAutoUvStoreOptions(options);
  if (!validated.ok) return validated;
  const { respectSharp, maxCharts, maxDistortion, maxNormalDeviation } = validated.value;
  const hardMode = typeof respectSharp === 'object' ? respectSharp : undefined;
  const hardFlags = EDGE_SEAM | (respectSharp === true ? EDGE_SHARP : 0);
  const channel = options.channel ?? 'uv0';
  const channelId = UV_CHANNEL_IDS[channel];
  const budget = effectiveBudget(context, options);
  const saved = applyTempSeamsOnStore(store, respectSharp === true ? 'sharp' : 'marked', []);
  const fp = fingerprintRustStore(store);
  let chartRes: RustUvChartJobResult;
  let unwrapMetrics: Readonly<Record<string, number>> = {};
  try {
    const charted = rustUvChartMesh(store.rustMesh, {
      maxCharts,
      maxDistortion,
      maxNormalDeviation,
      applySeams: true,
      channelId,
      ...(isSubset ? { faces: targetFaces } : {}),
      budget,
    });
    if (!charted.ok) return err(kernelErrorToModelingError(charted.error));
    if (!charted.value.ok) return err(mapRustFullOpError(charted.value.error, budget));
    chartRes = charted.value.value;
    const extraHard =
      hardMode === undefined
        ? []
        : collectShadingHardEdgesOnStore(store.views(), saved, targetFaces, hardMode);
    const unwrapStart = diagnostics.length;
    const unwrapped = unwrapOnRustStore(
      store,
      targetFaces,
      isSubset,
      definedProps({
        method: options.method ?? 'lscm',
        refine: options.refine,
        seams: 'marked' as SeamSource,
        ...pickDefined(options, UV_FORWARD_KEYS),
      }),
      context,
      { channel: carrier.channel, surfaces: [] },
      diagnostics,
      extraHard,
      'expmap',
    );
    if (!unwrapped.ok) return unwrapped;
    unwrapMetrics = lastInfoMetrics(diagnostics, unwrapStart);
  } finally {
    restoreEdgeFlagsOnStore(store, saved);
  }
  const packStart = diagnostics.length;
  const packed = packOnRustStore(
    store,
    targetFaces,
    isSubset,
    {
      ...options.pack,
      resolution: options.resolution,
      padding: options.padding,
      ...pickDefined(options, UV_FORWARD_KEYS),
    },
    context,
    { channel: carrier.channel, surfaces: [] },
    diagnostics,
  );
  if (!packed.ok) return packed;
  const packMetrics = lastInfoMetrics(diagnostics, packStart);
  const crossing = crossedEdgesOnRustStore(store, targetFaces, channel, hardFlags);
  if (crossing > 0) {
    return modelingFailure(
      'model-op-no-effect',
      'uv.auto cuts every hard edge',
      { edges: crossing },
      'report this mesh: a chart crossed a hard edge',
    );
  }
  const report = makeRustJobReport(
    'uv.chart',
    [fp],
    { maxCharts, maxDistortion, maxNormalDeviation },
    chartRes.workSpent,
    chartRes.metrics,
  );
  if ((report.metrics.charts as number) > maxCharts) {
    diagnostics.push({
      severity: 'warn',
      message: `uv.auto made ${report.metrics.charts as number} chart(s), above maxCharts ${maxCharts}: ${report.metrics.components as number} separate part(s) and the distortion limit need them (charts never merge across parts or hard edges); raise maxCharts to silence this`,
      detail: {
        charts: report.metrics.charts as number,
        maxCharts,
        components: report.metrics.components as number,
        splits: report.metrics.splits as number,
      },
    });
  }
  diagnostics.push({
    severity: 'info',
    message: `uv.auto made ${report.metrics.charts as number} chart(s) from ${report.metrics.initialPatches as number} patch(es) (${report.metrics.merges as number} merge(s)) on the ${report.backend} backend (${report.quality})`,
    detail: {
      ...uvReportSummary(report),
      charts: chartRes.charts.slice(0, ISLAND_DETAIL_LIMIT),
      unwrap: unwrapMetrics,
      pack: packMetrics,
    },
  });
  return ok({ charted: targetFaces.length });
}

function straightenOnRustStore(
  store: RustEditMeshStore,
  targetFaces: readonly number[],
  isSubset: boolean,
  options: StraightenOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const channel = options.channel ?? 'uv0';
  const channelId = UV_CHANNEL_IDS[channel];
  noteCarrierWriteOnRustStore(
    'uv.straighten',
    store,
    options.channel,
    carrier,
    diagnostics,
    isSubset ? new Set(targetFaces) : undefined,
  );
  const hasUvs = requireStoreFaceUvs(
    store,
    targetFaces,
    channel,
    'straightened face',
    'unwrap (m.uv.unwrap) or project (m.uv.project) these faces before straightening',
  );
  if (!hasUvs.ok) return hasUvs;
  const edgeIds =
    options.edges === undefined ? undefined : resolveStoreSelector(store, options.edges);
  if (edgeIds !== undefined && !edgeIds.ok) return edgeIds;
  const v = store.views();
  const edgeHW = v.halfHighWater >> 1;
  const saved = new Uint8Array(v.eFlags.subarray(0, edgeHW));
  const chosen = edgeIds === undefined ? undefined : new Set(edgeIds.value);
  for (let e = 0; e < edgeHW; e++) {
    v.eFlags[e] = chosen?.has(e) === true ? EDGE_SEAM : 0;
  }
  const fp = fingerprintRustStore(store);
  try {
    const maxAngle = options.maxAngle ?? 20;
    const maxStretch = options.maxStretch ?? 1.15;
    const budget = effectiveBudget(context, options);
    const raw = rustUvStraightenMesh(store.rustMesh, {
      maxAngle,
      maxStretch,
      ...(chosen === undefined ? {} : { selected: true }),
      channelId,
      ...(isSubset ? { faces: targetFaces } : {}),
      budget,
    });
    if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
    if (!raw.value.ok) return err(mapRustFullOpError(raw.value.error, budget));
    const res = raw.value.value;
    const report = makeRustJobReport(
      'uv.straighten',
      [fp],
      definedProps({ maxAngle, maxStretch, selected: chosen === undefined ? undefined : true }),
      res.workSpent,
      res.metrics,
    );
    checkWrittenOnRustStore(store, targetFaces, channel, 'uv.straighten', diagnostics);
    const islands = res.islands;
    const metrics = report.metrics;
    const kept = islands.filter((i) =>
      ['flipped', 'blocked', 'stretch', 'overlap', 'unavailable'].includes(i.status),
    );
    if (kept.length > 0) {
      diagnostics.push({
        severity: 'warn',
        message: `uv.straighten: ${kept.length} island(s) keep their UVs (a straightened layout would fold, stretch beyond maxStretch or overlap more); cut them into smaller islands or raise maxStretch`,
        detail: {
          islands: kept.slice(0, ISLAND_DETAIL_LIMIT).map((island) => ({
            island: islands.indexOf(island),
            faces: island.faces,
            verdict: island.status,
            angleBefore: island.angleBefore,
          })),
        },
      });
    }
    diagnostics.push({
      severity: 'info',
      message: `uv.straighten straightened ${metrics.straightened as number} of ${metrics.chains as number} boundary chain(s) in ${islands.length} island(s) on the ${report.backend} backend (${report.quality}); worst remaining chord deviation ${(metrics.maxAngleError as number).toPrecision(3)} degrees`,
      detail: {
        ...uvReportSummary(report),
        chains: metrics.chains,
        straightened: metrics.straightened,
        maxAngleError: metrics.maxAngleError,
        verdicts: {
          accepted: metrics.accepted,
          partial: metrics.partial,
          none: metrics.none,
          flipped: metrics.flipped,
          blocked: metrics.blocked,
          stretch: metrics.stretchRejected,
          overlap: metrics.overlapRejected,
          unavailable: metrics.unavailable,
        },
        islands: islands.slice(0, ISLAND_DETAIL_LIMIT),
      },
    });
    return ok({ straightened: metrics.straightened as number });
  } finally {
    restoreEdgeFlagsOnStore(store, saved);
  }
}
