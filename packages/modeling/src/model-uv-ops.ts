import { err, ok, type Result } from '@forgeax/engine-types';
import {
  projectUvLoops,
  type RustPackJobParamsInput,
  type RustUvChartJobResult,
  rustUvChartMesh,
  rustUvPackMesh,
  rustUvStraightenMesh,
  rustUvUnwrapMesh,
} from '@forgeax/modeling-kernel';
import type { ComputeJobReport } from './compute/job';
import { failedPrecondition, invalidArgument, type ModelingError, modelingFailure } from './errors';
import { triangulateLoop } from './geom';
import {
  type CornerChannelName,
  EDGE_SEAM,
  EDGE_SHARP,
  type EditMesh,
  FACE_MIRRORED,
  NONE,
} from './mesh';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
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
import {
  type Attribution,
  type OpDiagnostic,
  type ProjectOptions,
  type RoleCounts,
  requirePositive,
  uvProjectionReport,
} from './ops';
import { orient2d } from './predicates';
import { type PlanSeamsOptions, planSeams } from './seams';
import type { FaceSelector } from './selectors';
import {
  type AutoUvOptions,
  autoUv,
  type PackOptions,
  packUv,
  paddingTexels,
  type SeamSource,
  type StraightenOptions,
  type SwatchUvOptions,
  seamSelection,
  straightenUv,
  swatchUv,
  type TrimUvOptions,
  trimUv,
  type UnwrapOptions,
  type UvChannel,
  type UvContext,
  type UvPadding,
  unwrapUv,
} from './uv';
import {
  type Carrier,
  type ChannelOptions,
  channelOp,
  type LightmapOptions,
  lightmapUv,
} from './uv-channel';
import { type FromPatchOptions, uvFromPatch } from './uv-patch';

export interface ModelUvHost {
  getTolerance(): number;
  hasRustMesh(): boolean;
  liveRustStore(): RustEditMeshStore | undefined;
  getMesh(): EditMesh;
  hasSurfaces(): boolean;
  domainChannel(): CornerChannelName;
  setDomainChannel(channel: CornerChannelName): void;
  carrier(): Carrier;
  uvContext(): UvContext;
  noteCarrierWrite(
    op: string,
    ids: readonly number[],
    channel: CornerChannelName | undefined,
    diagnostics: OpDiagnostic[],
  ): void;
  ensureRustAuthority(): void;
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
  run(
    op: string,
    args: unknown,
    placement: object,
    body: (
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runOn(
    op: string,
    faces: FaceSelector,
    args: object,
    body: (
      ids: number[],
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
}

/**
 * Write UVs by projecting positions via the Rust kernel (`projectUvLoops`).
 */
function projectUv(
  mesh: EditMesh,
  faces: readonly number[],
  options: ProjectOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const s = requirePositive('scale', options.scale);
  if (!s.ok) return s;
  const channel = options.channel ?? 'uv0';
  const count = faces.reduce((sum, f) => sum + (mesh.fLen[f] as number), 0);
  const points = new Float64Array(count * 3);
  const halves = new Int32Array(count);
  const endOfFace = new Uint32Array(faces.length);
  let corner = 0;
  for (const [i, face] of faces.entries()) {
    for (const h of mesh.faceHalves(face)) {
      const offset = (mesh.hVert[h] as number) * 3;
      points.set(mesh.pos.subarray(offset, offset + 3), corner * 3);
      halves[corner++] = h;
    }
    endOfFace[i] = corner;
  }
  const result = projectUvLoops(points, endOfFace, options, tolerance);
  if (!result.ok) return err(kernelErrorToModelingError(result.error));
  const { corners, flat } = result.value;
  for (let i = 0; i < count; i++) {
    mesh.setCorner(channel, halves[i] as number, corners.subarray(i * 2, i * 2 + 2));
  }
  return uvProjectionReport(faces.length, flat, diagnostics);
}

/** Construct the `model.uv` operator facade bound to a `Model` session host. */
export function createModelUvOps(host: ModelUvHost) {
  const keepRust = (report: OpReport): OpReport => {
    if (report.status === 'ok') host.ensureRustAuthority();
    return report;
  };
  return {
    project: (options: ProjectOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      if (!host.hasSurfaces()) {
        return host.runRust('uv.project', options, {}, (store, _attr, diagnostics) =>
          rustUvProject(store, options, host.getTolerance(), diagnostics),
        );
      }
      if (faces === undefined) {
        return keepRust(
          host.run('uv.project', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite(
              'uv.project',
              host.getMesh().faces(),
              options.channel,
              diagnostics,
            );
            return projectUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.getTolerance(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.project', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.project', ids, options.channel, diagnostics);
          return projectUv(host.getMesh(), ids, options, host.getTolerance(), diagnostics);
        }),
      );
    },
    unwrap: (options: UnwrapOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args =
        options.seams === undefined ? options : { ...options, seams: describeSeams(options.seams) };
      const faces = options.faces;
      if (faces === undefined && canRunDirectRustJob(host.uvContext(), options)) {
        return host.runRust('uv.unwrap', args, {}, (store, _attribution, diagnostics) =>
          unwrapOnRustStore(store, options, host.uvContext(), host.carrier(), diagnostics),
        );
      }
      const body = (ids: number[], diagnostics: OpDiagnostic[]) => {
        host.noteCarrierWrite('uv.unwrap', ids, options.channel, diagnostics);
        const seams = seamSelection(host.getMesh(), options.seams);
        if (!seams.ok) return seams;
        return unwrapUv(host.getMesh(), ids, options, seams.value, host.uvContext(), diagnostics);
      };
      if (faces === undefined) {
        return keepRust(
          host.run('uv.unwrap', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.unwrap', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    plan: (options: PlanSeamsOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const body = (ids: number[], diagnostics: OpDiagnostic[]) =>
        planSeams(host.getMesh(), ids, options, host.uvContext(), diagnostics);
      const args = describePlan(options);
      const faces = options.faces;
      if (faces === undefined) {
        return keepRust(
          host.run('uv.plan', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.plan', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    fromPatch: (options: FromPatchOptions & { readonly faces?: FaceSelector }): OpReport => {
      const read = (ids: number[], diagnostics: OpDiagnostic[]) =>
        uvFromPatch(host.getMesh(), ids, options, diagnostics, host.domainChannel());
      const faces = options.faces;
      if (faces === undefined) {
        return host.run('uv.fromPatch', options, {}, (_attribution, diagnostics) =>
          read(host.getMesh().faces(), diagnostics),
        );
      }
      return host.runOn('uv.fromPatch', faces, options, (ids, _attribution, diagnostics) =>
        read(ids, diagnostics),
      );
    },
    channel: (options: ChannelOptions & { readonly faces?: FaceSelector }): OpReport => {
      const body = (ids: number[]) => channelOp(host.getMesh(), ids, options, host.carrier());
      const faces = options.faces;
      if (faces === undefined)
        return host.run('uv.channel', options, {}, () => body(host.getMesh().faces()));
      return host.runOn('uv.channel', faces, options, (ids) => body(ids));
    },
    lightmap: (options: LightmapOptions): OpReport => {
      return keepRust(
        host.run('uv.lightmap', options, {}, (_attribution, diagnostics) =>
          lightmapUv(
            host.getMesh(),
            host.getMesh().faces(),
            options,
            host.uvContext(),
            diagnostics,
            host.carrier(),
            (channel) => host.setDomainChannel(channel),
          ),
        ),
      );
    },
    straighten: (options: StraightenOptions & { readonly faces?: FaceSelector } = {}): OpReport => {
      const args =
        options.edges === undefined ? options : { ...options, edges: options.edges.description };
      const faces = options.faces;
      if (
        faces === undefined &&
        (options.channel ?? 'uv0') === 'uv0' &&
        canRunDirectRustJob(host.uvContext(), options)
      ) {
        return host.runRust('uv.straighten', args, {}, (store, _attribution, diagnostics) =>
          straightenOnRustStore(store, options, host.uvContext(), host.carrier(), diagnostics),
        );
      }
      const body = (ids: number[], diagnostics: OpDiagnostic[]) => {
        host.noteCarrierWrite('uv.straighten', ids, options.channel, diagnostics);
        const edges =
          options.edges === undefined ? undefined : options.edges.resolve(host.getMesh());
        if (edges !== undefined && !edges.ok) return edges;
        return straightenUv(
          host.getMesh(),
          ids,
          options,
          edges?.value,
          host.uvContext(),
          diagnostics,
        );
      };
      if (faces === undefined) {
        return keepRust(
          host.run('uv.straighten', args, {}, (_attribution, diagnostics) =>
            body(host.getMesh().faces(), diagnostics),
          ),
        );
      }
      return keepRust(
        host.runOn('uv.straighten', faces, args, (ids, _attribution, diagnostics) =>
          body(ids, diagnostics),
        ),
      );
    },
    pack: (options: PackOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      const live = host.liveRustStore();
      if (live !== undefined && canRunPackOnRustStore(live, options, host.uvContext())) {
        return host.runRust('uv.pack', options, {}, (store, _attribution, diagnostics) =>
          packOnRustStore(store, options, host.uvContext(), host.carrier(), diagnostics),
        );
      }
      if (faces === undefined) {
        return keepRust(
          host.run('uv.pack', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite('uv.pack', host.getMesh().faces(), options.channel, diagnostics);
            return packUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.uvContext(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.pack', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.pack', ids, options.channel, diagnostics);
          return packUv(host.getMesh(), ids, options, host.uvContext(), diagnostics);
        }),
      );
    },
    auto: (options: AutoUvOptions & { readonly faces?: FaceSelector }): OpReport => {
      const faces = options.faces;
      const live = host.liveRustStore();
      if (live !== undefined && canRunAutoUvOnRustStore(live, options, host.uvContext())) {
        return host.runRust('uv.auto', options, {}, (store, _attribution, diagnostics) =>
          autoUvOnRustStore(store, options, host.uvContext(), host.carrier(), diagnostics),
        );
      }
      if (faces === undefined) {
        return keepRust(
          host.run('uv.auto', options, {}, (_attribution, diagnostics) => {
            host.noteCarrierWrite('uv.auto', host.getMesh().faces(), options.channel, diagnostics);
            return autoUv(
              host.getMesh(),
              host.getMesh().faces(),
              options,
              host.uvContext(),
              diagnostics,
            );
          }),
        );
      }
      return keepRust(
        host.runOn('uv.auto', faces, options, (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.auto', ids, options.channel, diagnostics);
          return autoUv(host.getMesh(), ids, options, host.uvContext(), diagnostics);
        }),
      );
    },
    trim: (options: TrimUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runOn(
        'uv.trim',
        options.faces,
        trimArgs(options),
        (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.trim', ids, options.channel, diagnostics);
          return trimUv(host.getMesh(), ids, options, diagnostics);
        },
      );
    },
    swatch: (options: SwatchUvOptions & { readonly faces: FaceSelector }): OpReport => {
      return host.runOn(
        'uv.swatch',
        options.faces,
        trimArgs(options),
        (ids, _attribution, diagnostics) => {
          host.noteCarrierWrite('uv.swatch', ids, options.channel, diagnostics);
          return swatchUv(host.getMesh(), ids, options, diagnostics);
        },
      );
    },
  };
}

// =========================================================================
// Handle-Resident UV Operations (Zero FXEM Round-Trip)
// =========================================================================

const ALIVE = 0x80000000;
const UV_CHANNEL_IDS: Readonly<Record<UvChannel, number>> = { uv0: 0, uv1: 1 };
const ISLAND_DETAIL_LIMIT = 32;
const DISTORTION_WARN = 4;
const RECTIFY_WARN = 1.25;

interface UnwrapIslandSummary {
  readonly faces: number;
  readonly stretchL2: number;
  readonly stretchLinf: number;
  readonly areaDistortion: number;
  readonly overlaps?: number;
}

function collectCarrierTagIds(store: RustEditMeshStore, surfaces: Carrier['surfaces']): number[] {
  const tagIds: number[] = [];
  for (const s of surfaces) {
    const exactIdx = store.internTag(s.name, false);
    if (exactIdx >= 0) tagIds.push(exactIdx);
    const prefix = `${s.name}.`;
    for (let i = 0; i < store.tagNames.length; i++) {
      if ((store.tagNames[i] as string).startsWith(prefix)) tagIds.push(i);
    }
  }
  return tagIds;
}

function faceHasSetChannel(
  v: ReturnType<RustEditMeshStore['views']>,
  chSet: Uint8Array,
  face: number,
): boolean {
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
): void {
  const target = channel ?? 'uv0';
  if (target !== carrier.channel || carrier.surfaces.length === 0) return;
  const ch = store.channelViews(target);
  if (ch === undefined) return;
  const tagIds = collectCarrierTagIds(store, carrier.surfaces);
  if (tagIds.length === 0) return;
  const v = store.views();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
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

function hasMirroredFacesOnStore(store: RustEditMeshStore): boolean {
  const v = store.views();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) !== 0 && ((v.fFlags[f] ?? 0) & FACE_MIRRORED) !== 0) {
      return true;
    }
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
  channel: UvChannel,
  subject: string,
  hint: string,
): Result<void, ModelingError> {
  const v = store.views();
  const ch = store.channelViews(channel);
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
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

function inspectFaceUvOrientation(
  values: Float32Array,
  halves: readonly number[],
  indices: readonly number[],
): { readonly zero: boolean; readonly inverted: boolean } {
  let zero = false;
  let inverted = false;
  for (let i = 0; i < indices.length; i += 3) {
    const h0 = halves[indices[i] as number] as number;
    const h1 = halves[indices[i + 1] as number] as number;
    const h2 = halves[indices[i + 2] as number] as number;
    const turn = orient2d(
      values[h0 * 2] ?? 0,
      values[h0 * 2 + 1] ?? 0,
      values[h1 * 2] ?? 0,
      values[h1 * 2 + 1] ?? 0,
      values[h2 * 2] ?? 0,
      values[h2 * 2 + 1] ?? 0,
    );
    if (turn === 0) zero = true;
    if (turn < 0) inverted = true;
  }
  return { zero, inverted };
}

function checkWrittenOnRustStore(
  store: RustEditMeshStore,
  channel: UvChannel,
  op: string,
  diagnostics: OpDiagnostic[],
): void {
  const v = store.views();
  const ch = store.channelViews(channel);
  if (ch === undefined) return;
  let flat = 0;
  let flipped = 0;
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const halves = storeFaceHalves(v, f);
    if (halves.length < 3) continue;
    const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
    const indices = halves.length === 3 ? [0, 1, 2] : triangulateLoop(pts);
    if (indices === undefined) continue;
    const check = inspectFaceUvOrientation(ch.values, halves, indices);
    if (check.zero) flat++;
    if (check.inverted) flipped++;
  }
  if (flat > 0 || flipped > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${op}: ${flat} face(s) have zero-area and ${flipped} face(s) inverted UV triangles; add seams or check the faces for slivers`,
      detail: { zeroArea: flat, flipped },
    });
  }
}

function crossedEdgesOnRustStore(
  store: RustEditMeshStore,
  channel: UvChannel,
  flags: number,
): number {
  const v = store.views();
  const ch = store.channelViews(channel);
  if (ch === undefined) return 0;
  let crossing = 0;
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    if (((v.eFlags[e] ?? 0) & flags) === 0) continue;
    const h0 = e * 2;
    const h1 = h0 + 1;
    const f0 = v.hFace[h0] ?? NONE;
    const f1 = v.hFace[h1] ?? NONE;
    if (f0 === NONE || f1 === NONE) continue;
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
  for (let e = 0; e < edgeHW; e++) {
    const fl = saved[e] ?? 0;
    const isSeam =
      seams === 'sharp'
        ? (fl & (EDGE_SEAM | EDGE_SHARP)) !== 0 || extra?.has(e) === true
        : seams === undefined || seams === 'marked'
          ? (fl & EDGE_SEAM) !== 0 || extra?.has(e) === true
          : extra?.has(e) === true;
    v.eFlags[e] = isSeam ? EDGE_SEAM : 0;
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
  liveFaces: readonly number[],
  report: ComputeJobReport,
  diagnostics: OpDiagnostic[],
): void {
  const firstFace = new Map<number, number>();
  for (let i = 0; i < faceIsland.length && i < liveFaces.length; i++) {
    const island = faceIsland[i] as number;
    if (!firstFace.has(island)) firstFace.set(island, liveFaces[i] as number);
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
  options: UnwrapOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
  extraSeams: readonly number[] = [],
  start?: 'expmap',
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore('uv.unwrap', store, options.channel, carrier, diagnostics);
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
    checkWrittenOnRustStore(store, channel, 'uv.unwrap', diagnostics);
    const liveFaces = liveFaceIds(store);
    emitUnwrapDiagnostics(
      method,
      options.refine,
      res.islands as unknown as readonly UnwrapIslandSummary[],
      res.faceIsland,
      liveFaces,
      report,
      diagnostics,
    );
    return ok({ unwrapped: liveFaces.length });
  } finally {
    restoreEdgeFlagsOnStore(store, saved);
  }
}

function canRunPackOnRustStore(
  store: RustEditMeshStore,
  options: PackOptions & { readonly faces?: unknown },
  context: UvContext,
): boolean {
  if (!canRunDirectRustJob(context, options)) return false;
  if (options.faces !== undefined) return false;
  if ((options.channel ?? 'uv0') !== 'uv0') return false;
  if ((options.with?.length ?? 0) > 0) return false;
  if ((options.resolveOverlaps ?? 0) !== 0) return false;
  if (options.stack === 'mirrored') return false;
  const parts = options.density?.parts;
  if (parts !== undefined && Object.keys(parts).length > 0) return false;
  return !hasMirroredFacesOnStore(store);
}

function buildPackRustParams(options: PackOptions, context: UvContext): RustPackJobParamsInput {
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
    mirrorTolerance: options.stack === 'mirrored' ? context.tolerance : undefined,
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
          }),
    budget: effectiveBudget(context, options),
  }) as RustPackJobParamsInput;
}

const MAX_PACK_TILES = 64;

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
): Result<void, ModelingError> {
  if (density === undefined) return ok(undefined);
  const targetOk =
    density.target === undefined || (Number.isFinite(density.target) && density.target > 0);
  const tolOk =
    Number.isFinite(density.tolerance) &&
    density.tolerance >= 0 &&
    density.tolerance < 1 &&
    (density.target !== undefined || density.tolerance === 0);
  if (targetOk && tolOk) return ok(undefined);
  return invalidArgument(
    'density is { target > 0 texels per meter, tolerance in [0, 1) } (tolerance needs a target)',
    { density },
  );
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
  return validatePackDensityParam(params.density);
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

function packOnRustStore(
  store: RustEditMeshStore,
  options: PackOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore('uv.pack', store, options.channel, carrier, diagnostics);
  const checked = checkStoreResolutionPadding(options);
  if (!checked.ok) return checked;
  const ownUvs = requireStoreFaceUvs(
    store,
    'uv0',
    'packed face',
    'unwrap (m.uv.unwrap) or project (m.uv.project) these faces before packing',
  );
  if (!ownUvs.ok) return ownUvs;
  const rustParams = buildPackRustParams(options, context);
  const valid = validatePackRustParams(rustParams);
  if (!valid.ok) return valid;
  const fp = fingerprintRustStore(store);
  const raw = rustUvPackMesh(store.rustMesh, rustParams);
  if (!raw.ok) return err(kernelErrorToModelingError(raw.error));
  if (!raw.value.ok) return err(mapRustFullOpError(raw.value.error, rustParams.budget));
  const res = raw.value.value;
  const { budget: _unused, ...cacheParams } = rustParams;
  const report = makeRustJobReport('uv.pack', [fp], cacheParams, res.workSpent, res.metrics);
  checkWrittenOnRustStore(store, 'uv0', 'uv.pack', diagnostics);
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
    },
  });
  return ok({ packed: store.faceCount });
}

function canRunAutoUvOnRustStore(
  store: RustEditMeshStore,
  options: AutoUvOptions & { readonly faces?: unknown },
  context: UvContext,
): boolean {
  if (!canRunDirectRustJob(context, options)) return false;
  if (options.faces !== undefined) return false;
  if ((options.channel ?? 'uv0') !== 'uv0') return false;
  if (typeof options.respectSharp === 'object' && options.respectSharp !== null) return false;
  const packOpts: PackOptions = {
    ...options.pack,
    resolution: options.resolution,
    padding: options.padding,
    ...pickDefined(options, ['channel', 'compute', 'budget']),
  };
  return canRunPackOnRustStore(store, packOpts, context);
}

function validateAutoUvStoreOptions(options: AutoUvOptions): Result<
  {
    readonly respectSharp: boolean;
    readonly maxCharts: number;
    readonly maxDistortion: number;
    readonly maxNormalDeviation: number;
  },
  ModelingError
> {
  const respectSharp = options.respectSharp === undefined ? true : options.respectSharp;
  if (typeof respectSharp !== 'boolean') {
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
  options: AutoUvOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore('uv.auto', store, options.channel, carrier, diagnostics);
  const validated = validateAutoUvStoreOptions(options);
  if (!validated.ok) return validated;
  const { respectSharp, maxCharts, maxDistortion, maxNormalDeviation } = validated.value;
  const hardFlags = EDGE_SEAM | (respectSharp ? EDGE_SHARP : 0);
  const budget = effectiveBudget(context, options);
  const saved = applyTempSeamsOnStore(store, respectSharp ? 'sharp' : 'marked', []);
  const fp = fingerprintRustStore(store);
  let chartRes: RustUvChartJobResult;
  let unwrapMetrics: Readonly<Record<string, number>> = {};
  try {
    const charted = rustUvChartMesh(store.rustMesh, {
      maxCharts,
      maxDistortion,
      maxNormalDeviation,
      applySeams: true,
      budget,
    });
    if (!charted.ok) return err(kernelErrorToModelingError(charted.error));
    if (!charted.value.ok) return err(mapRustFullOpError(charted.value.error));
    chartRes = charted.value.value;
    const unwrapStart = diagnostics.length;
    const unwrapped = unwrapOnRustStore(
      store,
      definedProps({
        method: options.method ?? 'lscm',
        refine: options.refine,
        seams: 'marked' as SeamSource,
        ...pickDefined(options, ['channel', 'compute', 'budget']),
      }),
      context,
      { channel: carrier.channel, surfaces: [] },
      diagnostics,
      [],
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
    {
      ...options.pack,
      resolution: options.resolution,
      padding: options.padding,
      ...pickDefined(options, ['channel', 'compute', 'budget']),
    },
    context,
    { channel: carrier.channel, surfaces: [] },
    diagnostics,
  );
  if (!packed.ok) return packed;
  const packMetrics = lastInfoMetrics(diagnostics, packStart);
  const crossing = crossedEdgesOnRustStore(store, 'uv0', hardFlags);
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
  return ok({ charted: store.faceCount });
}

function straightenOnRustStore(
  store: RustEditMeshStore,
  options: StraightenOptions,
  context: UvContext,
  carrier: Carrier,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  noteCarrierWriteOnRustStore('uv.straighten', store, options.channel, carrier, diagnostics);
  const hasUvs = requireStoreFaceUvs(
    store,
    'uv0',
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
    checkWrittenOnRustStore(store, 'uv0', 'uv.straighten', diagnostics);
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
