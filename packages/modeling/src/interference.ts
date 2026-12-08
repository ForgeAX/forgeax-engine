import { ok, type Result } from '@forgeax/engine-types';
import {
  createRustPartSetFromSoups,
  RUST_PAIR_FLAG_CROSSING,
  RUST_PAIR_FLAG_SAME,
  type RustDesignedContact,
  type RustPairInterferenceResult,
  type RustPartSet,
  type RustPartSoupInput,
  type RustPosePairOverride,
  type RustScanIntervalItem,
  type RustScanPairSpec,
  type RustScanPairState,
  type RustScanSampleEntry,
  type RustScanSampleInput,
  rustPartNearestDistance,
  rustPartSetOverlappingPairs,
  rustPartSetPartGroups,
  rustPartSetScanIntervalKeep,
  rustPartSetScanPathSamples,
  rustPartSetTestPose,
} from '@forgeax/modeling-kernel';
import { type Affine, IDENTITY, invertRigid, multiply } from './affine';
import { maxOf, pushAll } from './arrays';
import { type ModelingError, modelingFailure } from './errors';
import { type Tuple3, triangulateLoop } from './geom';
import type { EditMesh } from './mesh';
import type { Clamp, PoseOptions } from './rig';

/**
 * A pair of parts designed to touch or nearly touch, exempt from the clearance check.
 * `seat` (default): one part sunk into the other, penetration accepted up to `tolerance`
 * (mount seats, faceted pins pressed into holes). `fit`: a running fit such as a pin in a
 * clearance hole, which accepts no penetration (`FIT_TOLERANCE`: the rounding of flush faces).
 */
export interface DesignedContact {
  readonly parts: readonly [string, string];
  readonly kind?: 'seat' | 'fit';
  /** Seats: penetration accepted in meters (default 0.001). */
  readonly tolerance?: number;
  /**
   * Fits: the band [min, max] (meters) the pair's closest surface distance must stay in, such
   * as an ISO 286 radial clearance; `interference`, `scan` and `validate` check it, so a
   * mis-sized bore cannot hide behind the fit's exemption. Without it a fit only refuses
   * penetration.
   */
  readonly gap?: readonly [number, number];
}

/** A fit's declared band against the closest distance measured (at one pose, or along a path). */
export interface FitCheck {
  readonly parts: readonly [string, string];
  readonly gap: readonly [number, number];
  /** Smallest and largest closest distance over the pose or the path samples (0 on contact). */
  readonly min: number;
  readonly max: number;
  /** Path u of the sample furthest outside the band (scans only). */
  readonly at?: number;
  /** Every measured distance is within the band (1 nm slack). */
  readonly pass: boolean;
}

/** @internal Penetration a designed contact accepts by default (meters), shared by `rig` and `validate`. */
export const DESIGNED_CONTACT_TOLERANCE = 1e-3;

/** @internal Penetration a `fit` accepts: none beyond the rounding of flush faces (meters). */
export const FIT_TOLERANCE = 1e-9;

/** @internal Penetration a designed contact accepts. */
export function contactTolerance(contact: DesignedContact): number {
  return contact.kind === 'fit' ? FIT_TOLERANCE : (contact.tolerance ?? DESIGNED_CONTACT_TOLERANCE);
}

export interface InterferenceOptions extends PoseOptions {
  /** Penetration accepted between any two parts in meters (default 1e-4). */
  readonly tolerance?: number;
  readonly contacts?: readonly DesignedContact[];
}

export interface ScanOptions extends InterferenceOptions {
  /** Largest spacing of the samples that test every pair, in u (default 0.05). */
  readonly step?: number;
  /**
   * Largest distance in meters any part may travel between samples (default 0.005).
   * Intervals where two parts with overlapping swept bounds could move farther are
   * subdivided. Near a closed part's wall thinner than this, the bound drops to that wall's
   * thickness (not below 0.1 mm), so closed parts cannot pass through each other unseen.
   * A graze whose path inside the other part is shorter than the bound (a corner clipping
   * a corner, 0.26 mm deep at the 5 mm default in one probe) can still fall between
   * samples: lower maxTravel to bound it. A path that needs subdivision below 1e-7 in u
   * or more than SCAN_WORK_LIMIT poses fails with `model-work-budget`.
   */
  readonly maxTravel?: number;
  /** Bisection steps that locate each pair's first contact between samples (default 6). */
  readonly refine?: number;
  /**
   * DMU clearance threshold in meters (CAD default 5 mm, `0.005`): pairs that come closer
   * than this without touching are reported as `clearance`, and every reported pair carries
   * its smallest surface distance along the path. Intervals where a pair could dip below
   * the threshold between samples are subdivided until its motion bound rules that out to
   * `CLEARANCE_PRECISION`. Designed contacts are exempt. Default: no clearance check.
   */
  readonly clearance?: number;
}

/** @internal Closest distance (meters) at or below which a pair is touching: rounding of flush faces. */
export const CONTACT_DISTANCE = 1e-9;

/** @internal Distance resolution of the clearance check: a pair whose minimum lies this close under the threshold may pass. */
export const CLEARANCE_PRECISION = 1e-4;

/**
 * `confirmed`: the parts penetrate deeper than the tolerance, one lies inside the other, or
 * closed parts pass through each other (reason `through`, whatever the tolerance);
 * `candidate`: they touch within the tolerance and are not a designed contact (review
 * them); `designed`: a declared contact within its tolerance.
 */
export type InterferenceStatus = 'confirmed' | 'candidate' | 'designed';

/**
 * `through`: closed parts slicing through each other, each with an edge that enters one face
 * of the other and leaves the opposite face (depth stops at half the thinner part's thickness
 * there, so no tolerance on depth can tell it from a seat).
 */
export type InterferenceReason = 'penetration' | 'contained' | 'contact' | 'through';

/**
 * What decided a pair's `depth`: the surface penetration of two closed parts (`depth`), or,
 * when either part has an open edge, the local `reach` of the crossing triangles (`reach`).
 */
export type InterferenceBasis = 'depth' | 'reach';

export interface InterferencePair {
  readonly parts: readonly [string, string];
  readonly status: InterferenceStatus;
  readonly reason: InterferenceReason;
  /**
   * `reach` when a part of the pair is open (has an edge with one face): its `depth` is the
   * `reach`, which overestimates when a third face bounds the overlap, so the status can
   * differ from the closed twin of the same pose. Close the part or review the pair.
   */
  readonly basis: InterferenceBasis;
  /**
   * Estimated penetration depth in meters (0 for touching surfaces): for closed parts the
   * farthest surface point inside the other part, so it is at most half the thinner
   * part's thickness when thin parts cross.
   */
  readonly depth: number;
  /**
   * How far crossing surfaces pass through each other: the largest over crossing triangle
   * pairs of the smaller reach of each through the other's plane (0 without crossings).
   * Thin parts slicing through each other show reach far above depth (their depth is at
   * most half the thinner part); the status still follows depth, so review `candidate`
   * pairs whose reach exceeds the tolerance. It overestimates when a third face bounds
   * the overlap.
   */
  readonly reach: number;
  /** Triangle pairs in contact. */
  readonly triangles: number;
  /** Session face ids of each part in contact (at most 16 per part). */
  readonly faces: readonly [readonly number[], readonly number[]];
  /** A posed model-space point in the contact region. */
  readonly at: Tuple3;
  /**
   * Translation of `parts[1]` in posed model space that was re-tested and leaves the pair
   * not confirmed: the shortest axis move among depth plus the pair's tolerance and the full
   * separation of the two posed bounds on either side. Absent without penetration, for a
   * designed pair, and when no tried move clears it.
   */
  readonly suggestedMove?: Tuple3;
}

export interface InterferenceReport {
  /** No confirmed interference. */
  readonly pass: boolean;
  readonly confirmed: number;
  readonly candidates: number;
  readonly designed: number;
  /** Part pairs whose bounds overlapped and were tested exactly. */
  readonly tested: number;
  readonly pairs: readonly InterferencePair[];
  readonly clamped: readonly Clamp[];
  /** Declared fit bands (`DesignedContact.gap`) against the measured distance. */
  readonly fits?: readonly FitCheck[];
}

export interface ScanSample {
  readonly u: number;
  readonly confirmed: number;
  readonly candidates: number;
  readonly designed: number;
  /** With a clearance threshold: pairs closer than it without touching. */
  readonly clearances?: number;
}

/**
 * The DMU classes along a path: `confirmed` (clash) and `candidate` (undesigned contact)
 * as at a pose, `clearance` (closer than the threshold, never touching) and `designed`.
 * Pairs that keep the clearance everywhere (ok) are not listed.
 */
export type ScanStatus = InterferenceStatus | 'clearance';

export interface ScanPair {
  readonly parts: readonly [string, string];
  /** The worst status along the path. */
  readonly status: ScanStatus;
  /**
   * First u with any contact, refined between samples; for `clearance` pairs the first u
   * closer than the threshold.
   */
  readonly firstContact: number;
  /** First u with a confirmed interference, refined between samples. */
  readonly firstConfirmed?: number;
  readonly maxDepth: number;
  readonly maxDepthAt: number;
  /** Largest `reach` along the path (see InterferencePair). */
  readonly maxReach: number;
  /** `reach` when any contact along the path was judged by reach (see `InterferencePair.basis`). */
  readonly basis: InterferenceBasis;
  /**
   * With a clearance threshold: the smallest surface distance along the path (0 when the
   * parts touch), as `partDistance` measures it at `minDistanceAt`, refined between samples.
   */
  readonly minDistance?: number;
  readonly minDistanceAt?: number;
}

export interface ScanReport {
  /** No confirmed interference at any sample. */
  readonly pass: boolean;
  readonly step: number;
  readonly maxTravel: number;
  /** The clearance threshold, when given. */
  readonly clearance?: number;
  /** The samples that tested every pair: every `step` and every key. */
  readonly samples: readonly ScanSample[];
  /** Poses evaluated in total, including travel subdivision and first-contact bisection. */
  readonly evaluated: number;
  readonly pairs: readonly ScanPair[];
  /** Joint values the path asked for outside their limits: the first u per joint and axis. */
  readonly clamped: readonly (Clamp & { readonly u: number })[];
  /** Declared fit bands (`DesignedContact.gap`) against the distance at every regular sample. */
  readonly fits?: readonly FitCheck[];
}

export interface ConnectivityOptions extends PoseOptions {
  /** Largest surface gap (m) that still counts as touching (default 5e-4). */
  readonly gap?: number;
  /**
   * Which parts are hardware: a joint is only crossed through a hardware part (default
   * parts named `mount-*`). The second argument is the tested connected shell's face ids,
   * so a mixed armor/frame binding can identify actual hardware by authored face tags.
   */
  readonly hardware?: (part: string, faces: readonly number[]) => boolean;
  /**
   * Seed joints whose parts are fixed (default the rig root); the joints above them (a
   * stand mechanism) are fixed with them and need no crossing.
   */
  readonly roots?: readonly string[];
}

/** A part not connected to the root through touching kinematic neighbours. */
export interface FloatingPart {
  /** Detached connected shell inside a part bound from several shells. */
  readonly faces?: readonly number[];
  readonly part: string;
  readonly joint: string;
  /**
   * The nearest part outside its group it may attach to (a part of its own joint, or across
   * a joint a hardware part), when within 5 cm.
   */
  readonly nearest?: { readonly part: string; readonly distance: number };
}

export interface ConnectivityPose {
  /** Index into the tested poses. */
  readonly index: number;
  readonly floating: readonly FloatingPart[];
  /**
   * The floating parts grouped by touch: each group hangs together but reaches neither the
   * root nor, through touch, its parent group; one mount per group reattaches it.
   */
  readonly detached: readonly (readonly string[])[];
  /** Part-carrying joints (not the root) whose parts no touching hardware links to their ancestor's parts. */
  readonly unlinked: readonly string[];
}

export interface ConnectivityReport {
  /** No part floats in any pose. */
  readonly attached: boolean;
  readonly gap: number;
  /** The seed joints' parts, which every connection is traced from (none: everything floats). */
  readonly roots: readonly string[];
  readonly poses: readonly ConnectivityPose[];
  /** Parts floating in at least one pose, sorted. */
  readonly floating: readonly string[];
}

type P = readonly [number, number, number];

/** @internal One bound part in its rest (model) space, prepared for exact tests. */
export interface PartGeometry {
  readonly name: string;
  readonly mesh: EditMesh;
  readonly faces: readonly number[];
  readonly closed: boolean;
  /** 9 numbers per triangle. */
  readonly tris: Float64Array;
  readonly triFace: Int32Array;
  /** Every vertex position (3 numbers each). */
  readonly points: Float64Array;
}

/**
 * Private symbol carrying indexed soup corners and the cached single-part `RustPartSet`.
 * Stored as an enumerable own symbol so shallow clones (`{ ...part, tris: proxy }`) reuse
 * the Rust BVH without rescanning `tris`.
 */
const PART_STATE = Symbol('partSoupState');

interface PartSoupState {
  readonly soupTris: Uint32Array;
  single?: RustPartSet;
}

type PartWithState = PartGeometry & { readonly [PART_STATE]?: PartSoupState };

/** Arena-backed RustPartSet caches (each RustPartSet registers its own FinalizationRegistry). */
const partSetCache = new WeakMap<readonly PartGeometry[], RustPartSet>();
const singlePartSetCache = new WeakMap<PartGeometry, RustPartSet>();
const pairPartSetCache = new WeakMap<PartGeometry, WeakMap<PartGeometry, RustPartSet>>();

function toSoupInput(part: PartGeometry): RustPartSoupInput {
  const state = (part as PartWithState)[PART_STATE];
  if (state !== undefined) {
    return {
      name: part.name,
      closed: part.closed,
      pos: part.points,
      tris: state.soupTris,
      triFace: part.triFace,
    };
  }
  const vertexCount = part.tris.length / 3;
  const tris = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) tris[i] = i;
  return {
    name: part.name,
    closed: part.closed,
    pos: part.tris,
    tris,
    triFace: part.triFace,
  };
}

function getPartSet(parts: readonly PartGeometry[]): RustPartSet {
  const cached = partSetCache.get(parts);
  if (cached !== undefined && !cached.isDisposed) return cached;
  const created = createRustPartSetFromSoups(parts.map(toSoupInput));
  if (!created.ok) throw new Error(created.error.reason);
  partSetCache.set(parts, created.value);
  return created.value;
}

function getSinglePartSet(part: PartGeometry): RustPartSet {
  const state = (part as PartWithState)[PART_STATE];
  if (state?.single !== undefined && !state.single.isDisposed) return state.single;
  const cached = singlePartSetCache.get(part);
  if (cached !== undefined && !cached.isDisposed) return cached;
  const created = createRustPartSetFromSoups([toSoupInput(part)]);
  if (!created.ok) throw new Error(created.error.reason);
  if (state !== undefined) state.single = created.value;
  singlePartSetCache.set(part, created.value);
  return created.value;
}

function getPairPartSet(a: PartGeometry, b: PartGeometry): RustPartSet {
  let inner = pairPartSetCache.get(a);
  const cached = inner?.get(b);
  if (cached !== undefined && !cached.isDisposed) return cached;
  const created = createRustPartSetFromSoups([toSoupInput(a), toSoupInput(b)]);
  if (!created.ok) throw new Error(created.error.reason);
  if (inner === undefined) {
    inner = new WeakMap<PartGeometry, RustPartSet>();
    pairPartSetCache.set(a, inner);
  }
  inner.set(b, created.value);
  return created.value;
}

function mapInterferencePair(v: RustPairInterferenceResult): InterferencePair {
  return {
    parts: [v.parts[0], v.parts[1]],
    status: v.status,
    reason: v.reason,
    basis: v.basis,
    depth: v.depth,
    reach: v.reach,
    triangles: v.triangles,
    faces: v.faces,
    at: [v.at[0], v.at[1], v.at[2]],
    ...(v.suggestedMove === undefined
      ? {}
      : { suggestedMove: [v.suggestedMove[0], v.suggestedMove[1], v.suggestedMove[2]] }),
  };
}

/** @internal Distance from `p` to the nearest triangle of a part (RustPartSet-backed). */
export function nearest(part: PartGeometry, p: P): number {
  const res = rustPartNearestDistance(getSinglePartSet(part), 0, p);
  if (!res.ok) throw new Error(res.error.reason);
  return res.value;
}

/** @internal Triangulate a part's faces in rest space and prepare its soup for RustPartSet. */
export function partGeometry(
  mesh: EditMesh,
  name: string,
  faces: readonly number[],
  closed: boolean,
): PartGeometry {
  const tris: number[] = [];
  const triFace: number[] = [];
  const rawCornerVerts: number[] = [];
  const vertices = new Set<number>();
  for (const f of faces) {
    const verts = mesh.faceVertices(f);
    for (const v of verts) vertices.add(v);
    const points = verts.map((v) => mesh.position(v));
    const indices = triangulateLoop(points);
    if (indices === undefined) continue;
    for (let i = 0; i < indices.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const local = indices[i + k] as number;
        pushAll(tris, points[local] as Tuple3);
        rawCornerVerts.push(verts[local] as number);
      }
      triFace.push(f);
    }
  }
  const sorted = [...vertices].sort((a, b) => a - b);
  const points = new Float64Array(sorted.length * 3);
  const vertToLocal = new Map<number, number>();
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i] as number;
    vertToLocal.set(v, i);
    const from = v * 3;
    for (let k = 0; k < 3; k++) points[i * 3 + k] = mesh.pos[from + k] as number;
  }
  const soupTris = new Uint32Array(rawCornerVerts.length);
  for (let i = 0; i < rawCornerVerts.length; i++) {
    soupTris[i] = vertToLocal.get(rawCornerVerts[i] as number) ?? 0;
  }
  const geometry: PartWithState = {
    name,
    mesh,
    faces,
    closed,
    tris: Float64Array.from(tris),
    triFace: Int32Array.from(triFace),
    points,
    [PART_STATE]: { soupTris },
  };
  return geometry;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

function toRustContacts(contacts: ReadonlyMap<string, number>): RustDesignedContact[] {
  const out: RustDesignedContact[] = [];
  for (const [key, tolerance] of contacts) {
    const sep = key.indexOf('\n');
    if (sep < 0) continue;
    out.push({
      parts: [key.slice(0, sep), key.slice(sep + 1)],
      kind: 'seat',
      tolerance,
    });
  }
  return out;
}

/**
 * @internal Placement of every part at one pose: `deltas` map rest model space to posed
 * model space; `relative(a, b)` maps part b's rest space into part a's, computed from the
 * joints below the pair's common ancestor only, so motion both parts share cannot perturb
 * the exact tests.
 */
export interface Placement {
  readonly deltas: readonly Affine[];
  readonly relative: (a: number, b: number) => Affine;
}

/** @internal Exact interference of parts `a` and `b` at one placement (RustPartSet-backed). */
export function pairInterference(
  parts: readonly PartGeometry[],
  a: number,
  b: number,
  placement: Placement,
  contacts: ReadonlyMap<string, number>,
  tolerance: number,
  suggest = true,
): InterferencePair | undefined {
  const A = parts[a] as PartGeometry;
  const B = parts[b] as PartGeometry;
  const designedTolerance = contacts.get(pairKey(A.name, B.name));
  const res = getPartSet(parts).pairInterference(
    a,
    b,
    placement.deltas[a] as Affine,
    placement.deltas[b] as Affine,
    {
      tolerance,
      ...(designedTolerance === undefined ? {} : { designedTolerance }),
      suggest,
      relative: placement.relative(a, b),
    },
  );
  if (!res.ok) throw new Error(res.error.reason);
  return res.value === null ? undefined : mapInterferencePair(res.value);
}

const RANK: Record<ScanStatus, number> = { confirmed: 0, candidate: 1, clearance: 2, designed: 3 };

/** @internal Every part pair at one pose (RustPartSet-backed). */
export function testPose(
  parts: readonly PartGeometry[],
  placement: Placement,
  contacts: ReadonlyMap<string, number>,
  tolerance: number,
  clamped: readonly Clamp[],
): InterferenceReport {
  if (parts.length < 2) {
    return { pass: true, confirmed: 0, candidates: 0, designed: 0, tested: 0, pairs: [], clamped };
  }
  const partSet = getPartSet(parts);
  // World boxes carry the rounding of shared ancestor motion; a micron of padding keeps
  // exactly touching parts in the exact test, which runs in the pair's own frame.
  const overlapRes = rustPartSetOverlappingPairs(partSet, placement.deltas, 1e-6, 0);
  if (!overlapRes.ok) throw new Error(overlapRes.error.reason);
  if (overlapRes.value.length === 0) {
    return { pass: true, confirmed: 0, candidates: 0, designed: 0, tested: 0, pairs: [], clamped };
  }
  const overrides: RustPosePairOverride[] = overlapRes.value.map(([a, b]) => ({
    a,
    b,
    relative: placement.relative(a, b),
  }));
  const res = rustPartSetTestPose(
    partSet,
    placement.deltas,
    toRustContacts(contacts),
    { tolerance, suggest: true, checkFits: false },
    overrides,
  );
  if (!res.ok) throw new Error(res.error.reason);
  const pairs = res.value.pairs.map(mapInterferencePair);
  pairs.sort(
    (x, y) =>
      RANK[x.status] - RANK[y.status] ||
      y.depth - x.depth ||
      pairKey(...x.parts).localeCompare(pairKey(...y.parts)),
  );
  return {
    pass: res.value.pass,
    confirmed: res.value.confirmed,
    candidates: res.value.candidates,
    designed: res.value.designed,
    tested: res.value.tested,
    pairs,
    clamped,
  };
}

/** One joint moving between two samples, seen from a part's rest frame at the first. */
export interface JointTurn {
  /** Turn in radians (spherical: the sum over axes). */
  readonly angle: number;
  readonly origin: P;
  /** Revolute joints: points move by their distance from this line. */
  readonly axis?: P;
}

/** Motion of a part relative to the other part of a pair between two samples. */
export interface MotionBound {
  /** Prismatic travel in meters. */
  readonly linear: number;
  readonly turns: readonly JointTurn[];
}

/** @internal What the scan needs from the rig at one u. */
export interface ScanPose extends Placement {
  readonly clamped: readonly Clamp[];
  /** Joint coordinates (radians, meters) and joint world transforms for the motion bound. */
  readonly q: Float64Array;
  readonly worlds: readonly Affine[];
}

interface Posed extends ScanPose {
  readonly u: number;
}

/** One pair tested at one u: its interference and, with a clearance threshold, its surface distance. */
interface Entry {
  readonly u: number;
  readonly hit: InterferencePair | undefined;
  readonly distance: number;
}

const GOLDEN = 0.6180339887498949;

/** Poses the travel and clearance subdivision of one scan may evaluate. */
const SCAN_WORK_LIMIT = 65536;

interface ScanContext {
  readonly parts: readonly PartGeometry[];
  readonly partSet: RustPartSet;
  readonly pairs: readonly (readonly [number, number])[];
  readonly pairSpecs: readonly RustScanPairSpec[];
  readonly measured: readonly boolean[];
  readonly tolerance: number;
  readonly maxTravel: number;
  readonly refine: number;
  readonly clearance: number | undefined;
  readonly log: Entry[][];
  readonly tested: WeakMap<Posed, Map<number, Entry>>;
  readonly clamped: (Clamp & { u: number })[];
  pairStates: RustScanPairState[];
  evaluated: number;
  readonly pose: (u: number) => Result<Posed, ModelingError>;
}

function buildRelatives(
  posed: Posed,
  pairs: readonly (readonly [number, number])[],
  active?: readonly number[],
): RustPosePairOverride[] {
  if (active === undefined) {
    return pairs.map(([a, b]) => ({ a, b, relative: posed.relative(a, b) }));
  }
  return active.map((k) => {
    const [a, b] = pairs[k] as readonly [number, number];
    return { a, b, relative: posed.relative(a, b) };
  });
}

function recordScanEntries(
  entries: readonly RustScanSampleEntry[],
  posedList: readonly Posed[],
  log: Entry[][],
  tested: WeakMap<Posed, Map<number, Entry>>,
): Entry[] {
  const out: Entry[] = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as RustScanSampleEntry;
    const entry: Entry = {
      u: e.u,
      hit: e.hit === null ? undefined : mapInterferencePair(e.hit),
      distance: e.distance,
    };
    (log[e.pairIndex] as Entry[]).push(entry);
    const posed = posedList[e.sampleIndex] as Posed;
    let row = tested.get(posed);
    if (row === undefined) {
      row = new Map<number, Entry>();
      tested.set(posed, row);
    }
    row.set(e.pairIndex, entry);
    out[i] = entry;
  }
  return out;
}

function evalScanBatch(
  ctx: ScanContext,
  posedList: readonly Posed[],
  activePairs?: readonly number[],
  exact = false,
): { readonly entries: Entry[]; readonly summaries: ScanSample[] } {
  if (posedList.length === 0) return { entries: [], summaries: [] };
  const samples: RustScanSampleInput[] = posedList.map((posed) => ({
    u: posed.u,
    poses: posed.deltas,
    relatives: buildRelatives(posed, ctx.pairs, activePairs),
    ...(activePairs === undefined ? {} : { activePairs }),
    exact,
  }));
  const res = rustPartSetScanPathSamples(ctx.partSet, {
    pairs: ctx.pairSpecs,
    samples,
    tolerance: ctx.tolerance,
    ...(ctx.clearance === undefined ? {} : { clearance: ctx.clearance }),
    maxTravel: ctx.maxTravel,
    suggest: true,
    initialStates: ctx.pairStates,
  });
  if (!res.ok) throw new Error(res.error.reason);
  ctx.pairStates = [...res.value.pairStates];
  const entries = recordScanEntries(res.value.entries, posedList, ctx.log, ctx.tested);
  const summaries: ScanSample[] = res.value.summaries.map((s) => ({
    u: s.u,
    confirmed: s.confirmed,
    candidates: s.candidates,
    designed: s.designed,
    ...(s.clearances === undefined ? {} : { clearances: s.clearances }),
  }));
  return { entries, summaries };
}

function subdivideScanIntervals(
  ctx: ScanContext,
  full: readonly Posed[],
  motion: (s0: ScanPose, s1: ScanPose, a: number, b: number) => readonly [MotionBound, MotionBound],
): Result<void, ModelingError> {
  const stack: { s0: Posed; s1: Posed; active: readonly number[] }[] = [];
  const allPairs = ctx.pairs.map((_, k) => k);
  for (let i = 0; i + 1 < full.length; i++) {
    stack.push({ s0: full[i] as Posed, s1: full[i + 1] as Posed, active: allPairs });
  }
  let split = 0;
  while (stack.length > 0) {
    const { s0, s1, active } = stack.pop() as (typeof stack)[number];
    if (active.length === 0) continue;
    const items: RustScanIntervalItem[] = active.map((k) => {
      const [a, b] = ctx.pairs[k] as readonly [number, number];
      const rel = multiply(invertRigid(s0.deltas[a] as Affine), s0.deltas[b] as Affine);
      const [motionA, motionB] = motion(s0, s1, a, b);
      const checkDips =
        ctx.clearance !== undefined &&
        ctx.measured[k] === true &&
        s0.u < (ctx.pairStates[k] as RustScanPairState).firstUnder;
      const d0 = ctx.tested.get(s0)?.get(k)?.distance ?? 0;
      const d1 = ctx.tested.get(s1)?.get(k)?.distance ?? 0;
      return { pairIndex: k, partA: a, partB: b, rel, motionA, motionB, checkDips, d0, d1 };
    });
    const keepRes = rustPartSetScanIntervalKeep(ctx.partSet, items, {
      maxTravel: ctx.maxTravel,
      ...(ctx.clearance === undefined ? {} : { clearance: ctx.clearance }),
    });
    if (!keepRes.ok) throw new Error(keepRes.error.reason);
    const keep = keepRes.value;
    if (keep.length === 0) continue;
    if (s1.u - s0.u < 1e-7 || ++split > SCAN_WORK_LIMIT) {
      const [a, b] = ctx.pairs[keep[0] as number] as readonly [number, number];
      return modelingFailure(
        'model-work-budget',
        `a path whose motion bound is met within ${SCAN_WORK_LIMIT} subdivision poses and 1e-7 in u`,
        {
          u: [s0.u, s1.u],
          parts: [(ctx.parts[a] as PartGeometry).name, (ctx.parts[b] as PartGeometry).name],
          evaluated: ctx.evaluated,
        },
        'the motion between samples cannot be bounded: a joint near a singularity, or a part ' +
          'moving fast against a wall thinner than maxTravel. Raise maxTravel, split the path ' +
          'into shorter keys, or check the loop for a lock-up at this u',
      );
    }
    const mid = ctx.pose((s0.u + s1.u) / 2);
    if (!mid.ok) return mid;
    evalScanBatch(ctx, [mid.value], keep, false);
    stack.push({ s0, s1: mid.value, active: keep }, { s0: mid.value, s1, active: keep });
  }
  return ok(undefined);
}

function sampleSinglePair(
  ctx: ScanContext,
  k: number,
  u: number,
  exact = false,
): Result<Entry, ModelingError> {
  const posed = ctx.pose(u);
  if (!posed.ok) return posed;
  const { entries } = evalScanBatch(ctx, [posed.value], [k], exact);
  return ok(entries[0] as Entry);
}

function bisectScanPair(
  ctx: ScanContext,
  k: number,
  lo: number,
  hi: number,
  hit: (e: Entry) => boolean,
): Result<number, ModelingError> {
  let l = lo;
  let h = hi;
  for (let i = 0; i < ctx.refine; i++) {
    const e = sampleSinglePair(ctx, k, (l + h) / 2);
    if (!e.ok) return e;
    if (hit(e.value)) h = e.value.u;
    else l = e.value.u;
  }
  return ok(h);
}

function firstScanHit(
  ctx: ScanContext,
  k: number,
  entries: readonly Entry[],
  hit: (e: Entry) => boolean,
): Result<number | undefined, ModelingError> {
  const i = entries.findIndex(hit);
  if (i < 0) return ok(undefined);
  const found = entries[i] as Entry;
  if (i === 0) return ok(found.u);
  return bisectScanPair(ctx, k, (entries[i - 1] as Entry).u, found.u, hit);
}

function closestEntry(entries: readonly Entry[]): Entry {
  return entries.reduce((best, e) => (e.distance < best.distance ? e : best));
}

function refinePairDistance(ctx: ScanContext, k: number): Result<void, ModelingError> {
  const sorted = [...(ctx.log[k] as Entry[])].sort((x, y) => x.u - y.u);
  const i = sorted.indexOf(closestEntry(sorted));
  if ((sorted[i] as Entry).distance === 0) return ok(undefined);
  let lo = (sorted[i - 1] ?? sorted[i]) as Entry;
  let hi = (sorted[i + 1] ?? sorted[i]) as Entry;
  if (hi.u - lo.u < 1e-9) return ok(undefined);
  let x1 = sampleSinglePair(ctx, k, hi.u - GOLDEN * (hi.u - lo.u), true);
  if (!x1.ok) return x1;
  let x2 = sampleSinglePair(ctx, k, lo.u + GOLDEN * (hi.u - lo.u), true);
  if (!x2.ok) return x2;
  for (let r = 0; r < ctx.refine; r++) {
    if (x1.value.distance <= x2.value.distance) {
      hi = x2.value;
      x2 = x1;
      x1 = sampleSinglePair(ctx, k, hi.u - GOLDEN * (hi.u - lo.u), true);
      if (!x1.ok) return x1;
    } else {
      lo = x1.value;
      x1 = x2;
      x2 = sampleSinglePair(ctx, k, lo.u + GOLDEN * (hi.u - lo.u), true);
      if (!x2.ok) return x2;
    }
  }
  return ok(undefined);
}

function buildScanPairSummary(
  names: readonly [string, string],
  hits: readonly Entry[],
  sorted: readonly Entry[],
  nearestEntry: Entry | undefined,
  firstContact: number,
  firstConfirmed: number | undefined,
): ScanPair {
  let worst: ScanStatus =
    nearestEntry !== undefined && nearestEntry.distance <= CONTACT_DISTANCE
      ? 'candidate'
      : 'clearance';
  let deepest: Entry | undefined;
  for (const e of hits) {
    const h = e.hit as InterferencePair;
    if (worst === 'clearance' || RANK[h.status] < RANK[worst]) worst = h.status;
    if (deepest === undefined || h.depth > (deepest.hit as InterferencePair).depth) deepest = e;
  }
  return {
    parts: [names[0], names[1]].sort() as unknown as readonly [string, string],
    status: worst,
    firstContact,
    ...(firstConfirmed === undefined ? {} : { firstConfirmed }),
    maxDepth: deepest === undefined ? 0 : (deepest.hit as InterferencePair).depth,
    maxDepthAt: (deepest ?? nearestEntry ?? (sorted[0] as Entry)).u,
    maxReach: Math.max(0, maxOf(hits.map((e) => (e.hit as InterferencePair).reach))),
    basis: hits.some((e) => (e.hit as InterferencePair).basis === 'reach') ? 'reach' : 'depth',
    ...(nearestEntry === undefined
      ? {}
      : { minDistance: nearestEntry.distance, minDistanceAt: nearestEntry.u }),
  };
}

function summarizeScanPair(
  ctx: ScanContext,
  k: number,
): Result<ScanPair | undefined, ModelingError> {
  const under = (e: Entry) =>
    ctx.clearance !== undefined && e.hit === undefined && e.distance < ctx.clearance;
  let sorted = [...(ctx.log[k] as Entry[])].sort((x, y) => x.u - y.u);
  const near = ctx.measured[k] === true && sorted.some((e) => e.hit !== undefined || under(e));
  if (near) {
    const refined = refinePairDistance(ctx, k);
    if (!refined.ok) return refined;
    sorted = [...(ctx.log[k] as Entry[])].sort((x, y) => x.u - y.u);
  }
  const hits = sorted.filter((e) => e.hit !== undefined);
  if (hits.length === 0 && !near) return ok(undefined);
  const contact = firstScanHit(
    ctx,
    k,
    sorted,
    hits.length > 0 ? (e) => e.hit !== undefined : under,
  );
  if (!contact.ok) return contact;
  const confirmed = firstScanHit(ctx, k, sorted, (e) => e.hit?.status === 'confirmed');
  if (!confirmed.ok) return confirmed;
  const allSorted = [...(ctx.log[k] as Entry[])].sort((x, y) => x.u - y.u);
  const nearestEntry = near ? closestEntry(allSorted) : undefined;
  const [a, b] = ctx.pairs[k] as readonly [number, number];
  const names: readonly [string, string] = [
    (ctx.parts[a] as PartGeometry).name,
    (ctx.parts[b] as PartGeometry).name,
  ];
  return ok(
    buildScanPairSummary(
      names,
      hits,
      sorted,
      nearestEntry,
      contact.value as number,
      confirmed.value,
    ),
  );
}

/**
 * @internal Test every pair at the given samples, subdivide intervals by travel (and, with
 * a clearance threshold, wherever a pair could dip below it), then bisect each pair's
 * first contact and first confirmation and refine its smallest distance.
 */
export function scanPath(
  parts: readonly PartGeometry[],
  at: (u: number) => Result<ScanPose, ModelingError>,
  contacts: ReadonlyMap<string, number>,
  tolerance: number,
  us: readonly number[],
  options: {
    readonly step: number;
    readonly maxTravel: number;
    readonly refine: number;
    readonly clearance?: number;
    /** Motion of parts `a` and `b` relative to each other between two samples. */
    readonly motion: (
      s0: ScanPose,
      s1: ScanPose,
      a: number,
      b: number,
    ) => readonly [MotionBound, MotionBound];
  },
): Result<ScanReport, ModelingError> {
  const pairs: [number, number][] = [];
  for (let a = 0; a < parts.length; a++) {
    for (let b = a + 1; b < parts.length; b++) pairs.push([a, b]);
  }
  const pairSpecs: RustScanPairSpec[] = pairs.map(([a, b]) => {
    const tol = contacts.get(
      pairKey((parts[a] as PartGeometry).name, (parts[b] as PartGeometry).name),
    );
    return tol === undefined ? { a, b } : { a, b, designedTolerance: tol };
  });
  const clearance = options.clearance;
  const ctx: ScanContext = {
    parts,
    partSet: getPartSet(parts),
    pairs,
    pairSpecs,
    measured: pairSpecs.map((p) => clearance !== undefined && p.designedTolerance === undefined),
    tolerance,
    maxTravel: options.maxTravel,
    refine: options.refine,
    clearance,
    log: pairs.map(() => []),
    tested: new WeakMap(),
    clamped: [],
    pairStates: pairs.map(() => ({ firstUnder: Infinity, smallest: Infinity })),
    evaluated: 0,
    pose: (u: number): Result<Posed, ModelingError> => {
      const posed = at(u);
      if (!posed.ok) return posed;
      ctx.evaluated++;
      for (const c of posed.value.clamped) ctx.clamped.push({ ...c, u });
      return ok({ u, ...posed.value });
    },
  };
  const full: Posed[] = [];
  for (const u of us) {
    const posed = ctx.pose(u);
    if (!posed.ok) return posed;
    full.push(posed.value);
  }
  const { summaries: samples } = evalScanBatch(ctx, full);
  const sub = subdivideScanIntervals(ctx, full, options.motion);
  if (!sub.ok) return sub;
  const out: ScanPair[] = [];
  for (let k = 0; k < pairs.length; k++) {
    const pairSummary = summarizeScanPair(ctx, k);
    if (!pairSummary.ok) return pairSummary;
    if (pairSummary.value !== undefined) out.push(pairSummary.value);
  }
  out.sort(
    (x, y) =>
      RANK[x.status] - RANK[y.status] ||
      x.firstContact - y.firstContact ||
      pairKey(...x.parts).localeCompare(pairKey(...y.parts)),
  );
  return ok({
    pass: out.every((p) => p.status !== 'confirmed'),
    step: options.step,
    maxTravel: options.maxTravel,
    ...(clearance === undefined ? {} : { clearance }),
    samples,
    evaluated: ctx.evaluated,
    pairs: out,
    clamped: dedupeClamps(ctx.clamped),
  });
}

/** One clamp entry per joint and axis: the first u where the path left the limits. */
function dedupeClamps(clamped: readonly (Clamp & { u: number })[]): (Clamp & { u: number })[] {
  const seen = new Map<string, Clamp & { u: number }>();
  for (const c of [...clamped].sort((x, y) => x.u - y.u)) {
    const key = `${c.joint}\n${c.axis ?? ''}`;
    if (!seen.has(key)) seen.set(key, c);
  }
  return [...seen.values()];
}

/**
 * @internal Distance between two triangles: 0 when they touch or cross. `disjoint` skips the exact
 * contact test for triangles already known not to meet. Delegated to RustPartSet.
 */
export function triangleDistance(t1: readonly P[], t2: readonly P[], disjoint = false): number {
  const [a, b, c] = t1 as [P, P, P];
  const [d, e, f] = t2 as [P, P, P];
  const created = createRustPartSetFromSoups([
    {
      name: 'a',
      closed: false,
      pos: [a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]],
      tris: [0, 1, 2],
    },
    {
      name: 'b',
      closed: false,
      pos: [d[0], d[1], d[2], e[0], e[1], e[2], f[0], f[1], f[2]],
      tris: [0, 1, 2],
    },
  ]);
  if (!created.ok) throw new Error(created.error.reason);
  const set = created.value;
  try {
    const res = set.pairDistance(0, 1, IDENTITY, IDENTITY, {
      limit: Infinity,
      enough: 0,
      disjoint,
    });
    if (!res.ok) throw new Error(res.error.reason);
    return res.value?.distance ?? Infinity;
  } finally {
    set.dispose();
  }
}

/**
 * @internal Smallest surface distance between parts `a` and `b` at one placement, searched
 * up to `limit` (Infinity beyond it). Delegated to RustPartSet.
 */
export function partDistance(
  parts: readonly PartGeometry[],
  a: number,
  b: number,
  placement: Placement,
  limit: number,
  enough = 0,
  disjoint = false,
): number {
  const res = getPartSet(parts).pairDistance(
    a,
    b,
    placement.deltas[a] as Affine,
    placement.deltas[b] as Affine,
    {
      limit,
      enough,
      disjoint,
      relative: placement.relative(a, b),
    },
  );
  if (!res.ok) throw new Error(res.error.reason);
  return res.value?.distance ?? Infinity;
}

const NEAREST_LIMIT = 0.05;

/**
 * @internal Groups of parts linked by touching (within `gap`): pairs on one joint (`same`)
 * and `crossing` pairs, as a group id per part (union-find, ids are the smallest member
 * index); the seeds form one group. Delegated to RustPartSet.
 */
export function partGroups(
  parts: readonly PartGeometry[],
  placement: Placement,
  same: (a: number, b: number) => boolean,
  crossing: (a: number, b: number) => boolean,
  seeds: readonly number[],
  gap: number,
): {
  readonly group: Int32Array;
  readonly nearest: ReadonlyMap<number, { part: number; distance: number }>;
  readonly touching: readonly (readonly [number, number])[];
} {
  const n = parts.length;
  if (n === 0) {
    return { group: new Int32Array(0), nearest: new Map(), touching: [] };
  }
  const pairFlags = new Uint8Array(n * n);
  for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) {
      if (a === b) continue;
      let flags = 0;
      if (same(a, b)) flags |= RUST_PAIR_FLAG_SAME;
      if (crossing(a, b)) flags |= RUST_PAIR_FLAG_CROSSING;
      pairFlags[a * n + b] = flags;
    }
  }
  const partSet = getPartSet(parts);
  const overlapRes = rustPartSetOverlappingPairs(
    partSet,
    placement.deltas,
    0,
    Math.max(gap, NEAREST_LIMIT),
  );
  if (!overlapRes.ok) throw new Error(overlapRes.error.reason);
  const overrides: RustPosePairOverride[] = [];
  for (const [a, b] of overlapRes.value) {
    if ((pairFlags[a * n + b] as number) !== 0) {
      overrides.push({ a, b, relative: placement.relative(a, b) });
    }
    if ((pairFlags[b * n + a] as number) !== 0) {
      overrides.push({ a: b, b: a, relative: placement.relative(b, a) });
    }
  }
  const res = rustPartSetPartGroups(partSet, placement.deltas, pairFlags, seeds, gap, overrides);
  if (!res.ok) throw new Error(res.error.reason);
  return res.value;
}

/** @internal The closest surface point of a part (rest space) to `p`, with its triangle's unit normal. */
export function closestPoint(
  part: PartGeometry,
  p: Tuple3,
): { readonly point: Tuple3; readonly normal: Tuple3; readonly distance: number } | undefined {
  if (part.tris.length === 0) return undefined;
  const res = getSinglePartSet(part).closestPoint(0, p);
  if (!res.ok) throw new Error(res.error.reason);
  if (res.value === null) return undefined;
  return {
    point: [res.value.point[0], res.value.point[1], res.value.point[2]],
    normal: [res.value.normal[0], res.value.normal[1], res.value.normal[2]],
    distance: res.value.distance,
  };
}

/**
 * @internal An approximately closest pair of surface points of two parts in one frame
 * (each vertex of either part against the other's surface).
 */
export function closestPair(
  a: PartGeometry,
  b: PartGeometry,
): { readonly onA: Tuple3; readonly onB: Tuple3; readonly distance: number } | undefined {
  if (a.tris.length === 0 || b.tris.length === 0) return undefined;
  const res = getPairPartSet(a, b).closestPair(0, 1);
  if (!res.ok) throw new Error(res.error.reason);
  if (res.value === null) return undefined;
  return {
    onA: [res.value.onA[0], res.value.onA[1], res.value.onA[2]],
    onB: [res.value.onB[0], res.value.onB[1], res.value.onB[2]],
    distance: res.value.distance,
  };
}
