import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  type RustFfSurfaceOptions,
  rustFfAppendSurface,
  rustFfSplitAlong,
  rustFreeformAppendSurfaceMesh,
} from '@forgeax/modeling-kernel';
import { resolveBlends, type SurfaceBlend, type SurfaceCorner } from './blend';
import type { ComputeOptions } from './compute/job';
import {
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
  modelingFailure,
} from './errors';
import { decodeSnapshot, encodeDenseSnapshotWithMaps } from './fxem';
import { buildLayout, layoutPatches } from './layout';
import { type CornerChannelName, type EditMesh, NONE, takeMeshState } from './mesh';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import type { DeclaredLayout } from './model-validation';
import type { NurbsCurve, NurbsSurface } from './nurbs';
import type { Attribution, OpDiagnostic, RoleCounts } from './ops';
import type { Point2 } from './primitives';
import type { RegionInput } from './region2d';
import type { NamedSurface, PatchTransition, SurfaceSeam } from './surface-quality';
import type { DeclaredSeam } from './surface-seams';
import type { OrthoView } from './views';

/**
 * A region of a patch's parameter domain: `uv` in normalized domain coordinates
 * ([0, 1] x [0, 1] covers the patch), or `view`: an outline in that orthographic view
 * (view meters) projected along the view axis onto the patch.
 */
export type DomainRegion = (
  | { readonly uv: RegionInput }
  | { readonly view: OrthoView; readonly region: RegionInput }
) & {
  /** As a trim: the depth of its ring in meters, instead of the call's `trimRing` (0: none). */
  readonly ring?: number;
};

/** Faces of a patch inside a region, kept as their own role, tag and material slot. */
export interface SurfaceImprint {
  readonly region: DomainRegion;
  /** Role of the imprinted faces (default 'imprint'). */
  readonly role?: string;
  readonly tag?: string;
  readonly material?: string;
}

export interface SurfacePatch {
  readonly surface: NurbsSurface;
  /** Role and tag of the patch faces (default role 'surface', no tag). */
  readonly name?: string;
  /** Holes cut from the domain (wheel arches, intakes). */
  readonly trims?: readonly DomainRegion[];
  readonly imprints?: readonly SurfaceImprint[];
  /** Reverse the face orientation (default: normals along dS/du x dS/dv). */
  readonly flip?: boolean;
  /**
   * Inflections this patch's isoparms may have by design, per direction (`u`: isoparms
   * running along u; `v`: along v), for `validate({ surfaceQuality })`'s surface fairness:
   * a wheel-arch flare is `{ v: 1 }`. Ripples elsewhere on the patch still fail.
   */
  readonly inflections?: { readonly u?: number; readonly v?: number };
  /**
   * A thin transition patch: kind `'blend'` a fillet or blend band (which `blends` mark). Its
   * faces get the tag `support`, exempt from the edge-flow shape limits, and `spacing: 'even'`
   * keeps its refined isoparms across the band. Kind `'corner'` marks a quad of a setback corner
   * fill (`corners`, `nurbs.surface.fillN`, layout role 'corner').
   */
  readonly transition?: PatchTransition;
  readonly support?: {
    readonly sides: readonly ('u0' | 'u1' | 'v0' | 'v1')[];
    readonly offset: number | readonly number[];
  };
}

export interface SurfaceOptions {
  readonly patches: readonly SurfacePatch[];
  /** Largest distance between the surface and its mesh, in meters (default 0.001). */
  readonly chord?: number;
  /** Largest tangent turn across one segment, in degrees (default 12). */
  readonly angle?: number;
  /** Segment cap per direction and patch (default 256). */
  readonly maxSegments?: number;
  /**
   * Distance within which coincident vertices of different patches that no seam pairs merge,
   * capped at the model tolerance (default the model tolerance).
   */
  readonly weld?: number;
  /**
   * Vertices of one patch closer than this merge, so a trim or imprint passing near a grid
   * node leaves no sliver face (default a quarter of `chord`; at least `weld`).
   */
  readonly snap?: number;
  /**
   * Largest measured seam gap to sew, meters, capped at a tenth of the seam length.
   */
  readonly sew?: number;
  /**
   * Quads that bend out of plane by more than five times the model tolerance: 'split'
   * (default) along the shorter diagonal, or 'keep' them as quads for later editing.
   */
  readonly nonPlanar?: 'split' | 'keep';
  /**
   * Isoparm spacing: 'adaptive' (default) refines where the chord or angle demands;
   * 'even' keeps the refined count per direction but spaces the isoparms evenly in arc length.
   */
  readonly spacing?: 'adaptive' | 'even';
  /**
   * Depth in meters of a ring of quads along every trim loop (default 0: none).
   */
  readonly trimRing?: number;
  /**
   * Fillets applied before tessellation (`blendSurfaces`).
   */
  readonly blends?: readonly SurfaceBlend[];
  /**
   * Setback corners where three or more of `blends` meet at a vertex.
   */
  readonly corners?: readonly SurfaceCorner[];
}

/** @internal A patch being tessellated: its normalized isoparm lists `s` and `t`. */
export interface Patch {
  readonly spec: SurfacePatch;
  readonly surface: NurbsSurface;
  readonly u: readonly [number, number];
  readonly v: readonly [number, number];
  s: number[];
  t: number[];
}

/** Where `splitAlong` cuts: an isoparm (`t` in the surface's own parameters) or a 3D curve on the patch. */
export type SplitCut =
  | { readonly iso: 'u' | 'v'; readonly t: number }
  | { readonly curve: NurbsCurve; readonly tolerance?: number };

export interface SplitAlongOptions {
  /** Shut-line gap, meters, measured across the line along the surface. */
  readonly gap: number;
  /** Names (role and tag) of the halves `a` and `b`. */
  readonly names: readonly [string, string];
  /**
   * Depth in meters of the ring of quads along each half's cut, as its trim's `ring`
   * (default: the `trimRing` of the surface call).
   */
  readonly ring?: number;
}

export interface SplitAlongResult {
  readonly a: SurfacePatch;
  readonly b: SurfacePatch;
  /** Largest distance between the cut curve and the patch, m (0 for an isoparm). */
  readonly deviation: number;
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

function buildAppendOptions(
  options: SurfaceOptions,
  attribution: Attribution,
  tolerance: number,
  io: {
    readonly names?: readonly string[];
    readonly declared?: readonly DeclaredSeam[];
  },
): RustFfSurfaceOptions {
  return {
    patches: options.patches,
    ...(options.chord === undefined ? {} : { chord: options.chord }),
    ...(options.angle === undefined ? {} : { angle: options.angle }),
    ...(options.maxSegments === undefined ? {} : { maxSegments: options.maxSegments }),
    ...(options.weld === undefined ? {} : { weld: options.weld }),
    ...(options.snap === undefined ? {} : { snap: options.snap }),
    ...(options.sew === undefined ? {} : { sew: options.sew }),
    ...(options.nonPlanar === undefined ? {} : { nonPlanar: options.nonPlanar }),
    ...(options.spacing === undefined ? {} : { spacing: options.spacing }),
    ...(options.trimRing === undefined ? {} : { trimRing: options.trimRing }),
    tolerance,
    attribution,
    ...(io.names === undefined ? {} : { names: io.names }),
    ...(io.declared === undefined ? {} : { declared: io.declared }),
    removeSlivers: true,
  };
}

function checkRegionCapability(
  patches: readonly SurfacePatch[],
  compute: ComputeOptions,
): Result<void, ModelingError> {
  if (compute.signal?.aborted === true) {
    return modelingFailure('model-cancelled', 'the build was not cancelled', {});
  }
  const hasCuts = patches.some((p) => (p.trims?.length ?? 0) > 0 || (p.imprints?.length ?? 0) > 0);
  if (hasCuts && compute.policy === 'native' && compute.native?.supports('region') !== true) {
    return modelingFailure(
      'model-capability-unavailable',
      "a native compute backend for 'region' is installed",
      { kind: 'region', policy: 'native', backend: 'native' },
    );
  }
  return ok(undefined);
}

export interface SurfaceAppendIo {
  /** Patch names for the seam report (default each patch's `name`, else 'surface'). */
  readonly names?: readonly string[];
  /** Side pairs a patch layout declares shared. */
  readonly declared?: readonly DeclaredSeam[];
  /** Receives each patch's trim loops (normalized domain), by patch index. */
  readonly trimLoops?: Point2[][][];
  /** Receives the seam report, each with its owner patch's index. */
  readonly seams?: { owner: number; seam: SurfaceSeam }[];
}

function recordSurfaceOutputs(
  value: {
    readonly diagnostics: readonly {
      readonly severity: 'info' | 'warn';
      readonly message: string;
      readonly detail: Readonly<Record<string, unknown>>;
    }[];
    readonly trimLoops: readonly (readonly (readonly (readonly [number, number])[])[])[];
    readonly seams: readonly { readonly owner: number; readonly seam: SurfaceSeam }[];
  },
  diagnostics: OpDiagnostic[],
  io: SurfaceAppendIo,
): void {
  for (const diag of value.diagnostics) {
    const detail =
      diag.detail.seamCount !== undefined && value.seams.length > 0
        ? { ...diag.detail, seams: value.seams.map((entry) => entry.seam) }
        : diag.detail;
    diagnostics.push({ severity: diag.severity, message: diag.message, detail });
  }
  if (io.trimLoops !== undefined) {
    for (const patchLoops of value.trimLoops) {
      io.trimLoops.push(patchLoops.map((loop) => loop.map(([u, v]) => [u, v] as Point2)));
    }
  }
  if (io.seams !== undefined) {
    for (const entry of value.seams) {
      io.seams.push({ owner: entry.owner, seam: entry.seam });
    }
  }
}

/**
 * Tessellate NURBS patches directly into a live `RustEditMeshStore` in-place (zero FXEM
 * round-trip, zero JS `EditMesh` sync).
 */
export function appendSurfaceOnRustStore(
  store: RustEditMeshStore,
  options: SurfaceOptions,
  attribution: Attribution,
  tolerance: number,
  compute: ComputeOptions,
  diagnostics: OpDiagnostic[],
  io: SurfaceAppendIo = {},
): Result<RoleCounts, ModelingError> {
  if (!Array.isArray(options.patches) || options.patches.length === 0) {
    return invalidArgument('patches has at least one patch', {});
  }
  const cap = checkRegionCapability(options.patches, compute);
  if (!cap.ok) return cap;
  const res = unwrapFf(
    rustFreeformAppendSurfaceMesh(
      store.rustMesh,
      buildAppendOptions(options, attribution, tolerance, io),
    ),
  );
  if (!res.ok) return res;
  store.syncNamesFromRust(res.value.names);
  recordSurfaceOutputs(res.value, diagnostics, io);
  return ok(res.value.counts);
}

/**
 * Tessellate NURBS patches into the editable mesh (design 13): adaptive isoparm grids
 * per patch within the chord and angle tolerances; trims and imprints cut cells in the
 * normalized parameter domain; vertices on shared boundaries coincide and weld, so adjacent
 * patches join watertight.
 */
export function appendSurface(
  mesh: EditMesh,
  options: SurfaceOptions,
  attribution: Attribution,
  tolerance: number,
  compute: ComputeOptions,
  diagnostics: OpDiagnostic[],
  io: SurfaceAppendIo = {},
): Result<RoleCounts, ModelingError> {
  if (!Array.isArray(options.patches) || options.patches.length === 0) {
    return invalidArgument('patches has at least one patch', {});
  }
  const cap = checkRegionCapability(options.patches, compute);
  if (!cap.ok) return cap;
  const inputFxem = encodeDenseSnapshotWithMaps(mesh).bytes;
  const res = unwrapFf(
    rustFfAppendSurface(inputFxem, buildAppendOptions(options, attribution, tolerance, io)),
  );
  if (!res.ok) return res;
  const decoded = decodeSnapshot(res.value.fxem);
  if (!decoded.ok) return decoded;
  takeMeshState(mesh, decoded.value);
  recordSurfaceOutputs(res.value, diagnostics, io);
  return ok(res.value.counts);
}

/**
 * Split a patch along a shut line into two named patches with a constant gap: an
 * isoparm cut splits the surface exactly and trims each half back by gap / 2; a curve cut
 * keeps the whole surface in each half and trims the other side plus its half of the gap.
 */
export function splitAlong(
  patch: SurfacePatch,
  cut: SplitCut,
  options: SplitAlongOptions,
): Result<SplitAlongResult, ModelingError> {
  const res = unwrapFf(rustFfSplitAlong(patch, cut, options));
  if (!res.ok) return res;
  if ('curve' in cut) {
    return ok({
      a: { ...res.value.a, surface: patch.surface },
      b: { ...res.value.b, surface: patch.surface },
      deviation: res.value.deviation,
    });
  }
  return res;
}

const ALIVE = 0x80000000;

/** Copy `uv1` of newly created surface faces to `channel` directly on a `RustEditMeshStore`. */
export function moveDomainToCarrierOnRustStore(
  store: RustEditMeshStore,
  beforeFaces: ReadonlySet<number>,
  channel: CornerChannelName,
  diagnostics: OpDiagnostic[],
): void {
  const v = store.views();
  const uv1 = store.channelViews('uv1');
  const copies: [number, number, number][] = [];
  let moved = 0;
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0 || beforeFaces.has(f)) continue;
    moved++;
    if (uv1 === undefined) continue;
    const start = v.fHalf[f] ?? NONE;
    if (start === NONE) continue;
    let h = start;
    do {
      if ((uv1.set[h] ?? 0) !== 0) {
        copies.push([h, uv1.values[h * 2] ?? 0, uv1.values[h * 2 + 1] ?? 0]);
      }
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);
  }
  for (const [h, u, w] of copies) store.setCorner(channel, h, [u, w]);
  if (moved > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `m.surface wrote the patch domain of ${moved} face(s) to ${channel}; their uv1 is a placeholder until uv.lightmap runs again`,
      detail: { code: 'domain-carrier', carrier: channel, faces: moved },
    });
  }
}

export type ModelSurfaceOptions = Omit<SurfaceOptions, 'patches'> & {
  readonly patches?: readonly SurfacePatch[];
  readonly layout?: string;
};

export function summarizeSurfaceOptions(options: ModelSurfaceOptions): Record<string, unknown> {
  return {
    ...options,
    patches: options.patches?.map((p) => ({
      ...(p.name === undefined ? {} : { name: p.name }),
      degree: [p.surface?.degreeU, p.surface?.degreeV],
      net: [p.surface?.points?.length, p.surface?.points?.[0]?.length],
      rational: p.surface?.weights !== undefined,
      trims: p.trims?.length ?? 0,
      imprints: p.imprints?.map((i) => i.role ?? 'imprint') ?? [],
      ...(p.flip === true ? { flip: true } : {}),
      ...(p.support === undefined ? {} : { support: p.support }),
    })),
  };
}

function resolveSurfaceLayout(
  layoutName: string,
  layouts: readonly DeclaredLayout[],
  diagnostics: OpDiagnostic[],
): Result<
  {
    readonly layout: DeclaredLayout;
    readonly patches: readonly SurfacePatch[];
    readonly blends: readonly SurfaceBlend[];
    readonly corners: readonly SurfaceCorner[];
  },
  ModelingError
> {
  const layout = layouts.find((l) => l.resolved.name === layoutName);
  if (layout === undefined) {
    return err(
      modelingError('model-invalid-argument', 'layout names a declared patchLayout', {
        layout: layoutName,
        declared: layouts.map((l) => l.resolved.name),
      }),
    );
  }
  if (layout.built !== undefined) {
    return err(
      modelingError('model-invalid-argument', 'a layout is built once', { layout: layoutName }),
    );
  }
  const built = buildLayout(layout.resolved);
  if (!built.ok) return built;
  layout.built = built.value.surfaces;
  layout.fits = built.value.fits;
  if (built.value.fits.size > 0) {
    diagnostics.push({
      severity: 'info',
      message: `${built.value.fits.size} layout patch(es) fit to points: residual per patch`,
      detail: { fits: Object.fromEntries(built.value.fits) },
    });
  }
  return ok({
    layout,
    patches: layoutPatches(layout.resolved, built.value.surfaces),
    blends: layout.resolved.spec.blends ?? [],
    corners: layout.resolved.spec.corners ?? [],
  });
}

function recordLayoutCorners(layout: DeclaredLayout, patches: readonly SurfacePatch[]): void {
  const quads = new Map<string, NurbsSurface[]>();
  for (const p of patches) {
    if (p.transition?.kind !== 'corner') continue;
    const group = (p.name ?? 'corner').replace(/-\d+$/, '');
    quads.set(group, [...(quads.get(group) ?? []), p.surface]);
  }
  layout.corners = quads;
}

function allocatePatchNames(
  patches: readonly SurfacePatch[],
  existing: readonly NamedSurface[],
): string[] {
  const taken = new Set(existing.map((s) => s.name));
  return patches.map((patch) => {
    const name = patch.name ?? 'surface';
    let id = name;
    for (let k = 1; taken.has(id); k++) id = `${name}.${k}`;
    taken.add(id);
    return id;
  });
}

function resolveDeclaredEdges(
  layout: DeclaredLayout | undefined,
  patches: readonly SurfacePatch[],
): DeclaredSeam[] {
  if (layout === undefined) return [];
  const index = new Map<string, number>();
  for (const [k, patch] of patches.entries()) {
    if (patch.name !== undefined && !index.has(patch.name)) index.set(patch.name, k);
  }
  return layout.resolved.edges.flatMap((e) => {
    const a = index.get(e.a);
    const b = index.get(e.b);
    return a === undefined || b === undefined ? [] : [{ a, sideA: e.sideA, b, sideB: e.sideB }];
  });
}

function liveFaceSetOfStore(store: RustEditMeshStore): Set<number> {
  const v = store.views();
  const out = new Set<number>();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) !== 0) out.add(f);
  }
  return out;
}

function recordBuiltSurfaces(
  patches: readonly SurfacePatch[],
  names: readonly string[],
  trimLoops: readonly Point2[][][],
  seams: readonly { owner: number; seam: SurfaceSeam }[],
  options: ModelSurfaceOptions,
  recordSurface: (
    name: string,
    surface: NurbsSurface,
    facts: Omit<NamedSurface, 'name' | 'surface'>,
  ) => string,
): void {
  const chord = options.chord ?? 0.001;
  const angle = options.angle ?? 12;
  for (const [k, patch] of patches.entries()) {
    const owned = seams.filter((s) => s.owner === k).map((s) => s.seam);
    recordSurface(names[k] as string, patch.surface, {
      ...(patch.inflections === undefined ? {} : { inflections: patch.inflections }),
      ...(patch.transition === undefined ? {} : { transition: patch.transition }),
      ...((trimLoops[k]?.length ?? 0) > 0 ? { trims: trimLoops[k] } : {}),
      ...(owned.length > 0 ? { seams: owned } : {}),
      chord,
      angle,
    });
  }
}

/** Execute `Model.surface(...)` directly in-place on `RustEditMeshStore` (zero FXEM round-trip). */
export function runSurfaceOnRustStore(
  store: RustEditMeshStore,
  options: ModelSurfaceOptions,
  attribution: Attribution,
  diagnostics: OpDiagnostic[],
  host: {
    readonly layouts: readonly DeclaredLayout[];
    readonly surfaces: readonly NamedSurface[];
    readonly domainChannel: CornerChannelName;
    readonly tolerance: number;
    readonly compute: ComputeOptions;
    readonly recordSurface: (
      name: string,
      surface: NurbsSurface,
      facts: Omit<NamedSurface, 'name' | 'surface'>,
    ) => string;
  },
): Result<RoleCounts, ModelingError> {
  let patches = options.patches ?? [];
  let blends = options.blends ?? [];
  let corners = options.corners ?? [];
  let layout: DeclaredLayout | undefined;
  if (options.layout !== undefined) {
    const laid = resolveSurfaceLayout(options.layout, host.layouts, diagnostics);
    if (!laid.ok) return laid;
    layout = laid.value.layout;
    patches = [...laid.value.patches, ...patches];
    blends = [...laid.value.blends, ...blends];
    corners = [...laid.value.corners, ...corners];
  }
  if (blends.length > 0) {
    const resolved = resolveBlends(patches, blends, corners, diagnostics);
    if (!resolved.ok) return resolved;
    patches = resolved.value.patches;
    if (layout !== undefined) recordLayoutCorners(layout, patches);
    diagnostics.push({
      severity: 'info',
      message: `${resolved.value.reports.length} blend(s) and corner(s): setback and gap per blend, setback, kink and fill residual per corner`,
      detail: { blends: resolved.value.reports },
    });
  }
  const names = allocatePatchNames(patches, host.surfaces);
  const declared = resolveDeclaredEdges(layout, patches);
  const trimLoops: Point2[][][] = [];
  const seams: { owner: number; seam: SurfaceSeam }[] = [];
  const before = host.domainChannel !== 'uv1' ? liveFaceSetOfStore(store) : undefined;
  const appended = appendSurfaceOnRustStore(
    store,
    { ...options, patches, blends },
    attribution,
    host.tolerance,
    host.compute,
    diagnostics,
    { names, declared, trimLoops, seams },
  );
  if (!appended.ok) return appended;
  if (before !== undefined) {
    moveDomainToCarrierOnRustStore(store, before, host.domainChannel, diagnostics);
  }
  recordBuiltSurfaces(patches, names, trimLoops, seams, options, host.recordSurface);
  return appended;
}
