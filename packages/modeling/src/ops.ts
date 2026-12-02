import { err, ok, type Result } from '@forgeax/engine-types';
import { mergeFlags, setFlag } from './crease';
import { type ModelingError, modelingError } from './errors';
import type { Axis, Tuple3 } from './geom';
import { type CornerChannelName, type EditMesh, edgeKey, NONE } from './mesh';

export const NO_ATTRIBUTION: Attribution = { label: 0, material: 0, tag: -1 };

export function removeOrphanVertices(mesh: EditMesh, candidates: Set<number>): void {
  if (mesh.faceCount !== 0 && candidates.size * 16 >= mesh.vertexHighWater) {
    const used = new Uint8Array(mesh.vertexHighWater);
    for (let h = 0; h < mesh.halfHighWater; h++) used[mesh.hVert[h] as number] = 1;
    for (const v of candidates) if (used[v] !== 1) mesh.removeVertex(v);
    return;
  }
  if (mesh.faceCount !== 0) {
    for (let h = 0; h < mesh.halfHighWater && candidates.size !== 0; h++)
      candidates.delete(mesh.hVert[h] as number);
  }
  for (const v of candidates) mesh.removeVertex(v);
}

/** Non-fatal fact an operation reports alongside its result. */
export interface OpDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** Number of faces an operation produced or moved, per role. */
export type RoleCounts = Record<string, number>;

/** One repair event: where it happened and how far the result departs from the input, in meters. */
export interface RepairSite {
  readonly at: Tuple3;
  readonly deviation: number;
}

interface RepairBase {
  /** One count per event. */
  readonly changed: number;
  /** One per event, by deviation descending then position; at most MAX_REPAIR_SITES. */
  readonly sites: readonly RepairSite[];
}

/** What a repair operation changed; `sites[0]` is its largest departure from the input. */
export type RepairReport =
  | (RepairBase & { readonly op: 'weld'; readonly collapsedFaces: number })
  | (RepairBase & { readonly op: 'resolveTJunctions' })
  | (RepairBase & { readonly op: 'weldEdgeSequence'; readonly inserted: number })
  | (RepairBase & {
      readonly op: 'fillHoles';
      readonly largestLoop: number;
      readonly nonplanar: number;
    })
  | (RepairBase & {
      readonly op: 'cleanup.slivers';
      readonly found: number;
      readonly kept: readonly Tuple3[];
      readonly keptCount: number;
    });

/** Receives the report of a repair operation that succeeded. */
export type RepairSink = (report: RepairReport) => void;

export const MAX_REPAIR_SITES = 32;

/** The `changed` and bounded, ordered `sites` of a repair report built from its events. */
export function repairBase(events: readonly RepairSite[]): RepairBase {
  const sites = [...events]
    .sort(
      (a, b) =>
        b.deviation - a.deviation || a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2],
    )
    .slice(0, MAX_REPAIR_SITES);
  return { changed: events.length, sites };
}

export interface Attribution {
  readonly label: number;
  readonly material: number;
  readonly tag: number;
}

export function requireFinite(name: string, value: number): Result<number, ModelingError> {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return err(
      modelingError('model-invalid-argument', `${name} is a finite number`, { [name]: value }),
    );
  }
  return ok(value);
}

export function requirePositive(name: string, value: number): Result<number, ModelingError> {
  const finite = requireFinite(name, value);
  if (!finite.ok) return finite;
  if (value <= 0) {
    return err(
      modelingError('model-invalid-argument', `${name} is greater than 0`, { [name]: value }),
    );
  }
  return ok(value);
}

export function requireSegments(
  name: string,
  value: number,
  minimum: number,
): Result<number, ModelingError> {
  if (!Number.isInteger(value) || value < minimum) {
    return err(
      modelingError('model-invalid-argument', `${name} is an integer >= ${minimum}`, {
        [name]: value,
      }),
    );
  }
  if (value > 0xffff_ffff) {
    return err(
      modelingError('model-invalid-argument', `${name} fits in an unsigned 32-bit count`, {
        [name]: value,
      }),
    );
  }
  return ok(value);
}

export function addFaces(
  mesh: EditMesh,
  loops: readonly (readonly number[])[],
  attribution: Attribution,
  role: string,
  counts: RoleCounts,
): Result<number[], ModelingError> {
  const roleIndex = attribution.label === 0 ? 0 : mesh.nameIndex(mesh.roleNames, role);
  const faces: number[] = [];
  for (const loop of loops) {
    const added = mesh.addFace(loop, attribution.material);
    if (!added.ok) return added;
    const f = added.value;
    mesh.fLabel[f] = attribution.label;
    mesh.fRole[f] = roleIndex;
    if (attribution.tag >= 0) mesh.addTag(f, attribution.tag);
    faces.push(f);
  }
  counts[role] = (counts[role] ?? 0) + faces.length;
  return ok(faces);
}

/** Set the flag on the edge between two vertices (no-op when they share no edge). */
export function flagEdge(mesh: EditMesh, a: number, b: number, flag: number): void {
  const h = mesh.findHalf(a, b);
  if (h !== NONE) mesh.eFlags[h >> 1] = mergeFlags(mesh.eFlags[h >> 1] as number, flag);
}

/** Write one uv0 value per corner of each face (`corners[k]` follows the loop order of `faces[k]`). */
export function setFaceUv(
  mesh: EditMesh,
  faces: readonly number[],
  corners: readonly (readonly (readonly [number, number])[])[],
): void {
  for (const [k, f] of faces.entries()) {
    const uv = corners[k] as readonly (readonly [number, number])[];
    for (const [c, h] of mesh.faceHalves(f).entries())
      mesh.setCorner('uv0', h, uv[c] as readonly [number, number]);
  }
}

/** Planar cap UVs (metres) of a loop, mirrored in u when needed so the chart winds counter-clockwise like the face. */
export function planarCapUv(loop: readonly (readonly [number, number])[]): [number, number][] {
  let area = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] as readonly [number, number];
    const b = loop[(i + 1) % loop.length] as readonly [number, number];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return loop.map((p) => [area < 0 ? -p[0] : p[0], p[1]]);
}

// ---- region operations ----------------------------------------------------------

interface Region {
  readonly faces: Set<number>;
  /** Region half-edges whose twin face is outside the region. */
  readonly boundary: number[];
}

export function region(mesh: EditMesh, faces: readonly number[]): Region {
  const set = new Set(faces);
  const boundary: number[] = [];
  for (const f of faces) {
    for (const h of mesh.faceHalves(f)) {
      const other = mesh.hFace[h ^ 1] as number;
      if (other === NONE || !set.has(other)) boundary.push(h);
    }
  }
  return { faces: set, boundary };
}

export interface SavedFace {
  readonly loop: number[];
  readonly face: number;
  readonly corners: readonly number[];
}

export function detachFaces(mesh: EditMesh, faces: readonly number[]): SavedFace[] {
  return faces.map((f) => ({ loop: mesh.faceVertices(f), face: f, corners: mesh.faceHalves(f) }));
}

/** What restoreFace reads from the mesh state before an edit: an EditMesh copy, or a region snapshot. */
export interface FaceSource {
  readonly channels: ReadonlyMap<CornerChannelName, unknown>;
  corner(name: CornerChannelName, h: number): ArrayLike<number> | undefined;
  copyFaceAttributesTo(from: number, target: EditMesh, to: number): void;
}

/**
 * The parts of `faces` that restoring them needs, copied before they are removed:
 * corner values, face attributes, positions and edge flags. Costs the region, not the
 * mesh (a full clone per call made repeated region edits quadratic).
 */
export class RegionSnapshot implements FaceSource {
  readonly channels = new Map<CornerChannelName, true>();
  private readonly corners = new Map<number, Map<CornerChannelName, Float32Array>>();
  private readonly attributes = new Map<
    number,
    { material: number; label: number; role: number; flags: number; tags: Uint32Array }
  >();
  private readonly positions = new Map<number, Tuple3>();
  private readonly flags = new Map<number, number>();

  constructor(mesh: EditMesh, faces: readonly number[]) {
    for (const name of mesh.channels.keys()) this.channels.set(name, true);
    for (const f of faces) {
      this.attributes.set(f, {
        material: mesh.fMaterial[f] as number,
        label: mesh.fLabel[f] as number,
        role: mesh.fRole[f] as number,
        flags: mesh.fFlags[f] as number,
        tags: mesh.fTags.slice(f * mesh.tagWords, (f + 1) * mesh.tagWords),
      });
      for (const h of mesh.faceHalves(f)) {
        const v = mesh.hVert[h] as number;
        if (!this.positions.has(v)) this.positions.set(v, mesh.position(v));
        const w = mesh.hVert[mesh.hNext[h] as number] as number;
        const e = mesh.eFlags[h >> 1] as number;
        if (e !== 0) this.flags.set(edgeKey(v, w), e);
        const values = new Map<CornerChannelName, Float32Array>();
        for (const name of mesh.channels.keys()) {
          const value = mesh.corner(name, h);
          if (value !== undefined) values.set(name, value.slice());
        }
        this.corners.set(h, values);
      }
    }
  }

  corner(name: CornerChannelName, h: number): Float32Array | undefined {
    return this.corners.get(h)?.get(name);
  }

  position(v: number): Tuple3 {
    return this.positions.get(v) as Tuple3;
  }

  edgeFlags(a: number, b: number): number {
    return this.flags.get(edgeKey(a, b)) ?? 0;
  }

  copyFaceAttributesTo(from: number, target: EditMesh, to: number): void {
    const a = this.attributes.get(from);
    if (a === undefined) return;
    target.fMaterial[to] = a.material;
    target.fLabel[to] = a.label;
    target.fRole[to] = a.role;
    target.fFlags[to] = a.flags;
    for (let w = 0; w < Math.min(a.tags.length, target.tagWords); w++) {
      target.fTags[to * target.tagWords + w] = a.tags[w] as number;
    }
  }
}

/** Re-create a face from a saved loop with remapped vertices, keeping attributes and corner values. */
export function restoreFace(
  mesh: EditMesh,
  scratch: FaceSource,
  saved: SavedFace,
  remap: (v: number) => number,
): Result<number, ModelingError> {
  const added = mesh.addFace(saved.loop.map(remap));
  if (!added.ok) return added;
  const f = added.value;
  scratch.copyFaceAttributesTo(saved.face, mesh, f);
  const halves = mesh.faceHalves(f);
  for (let i = 0; i < halves.length; i++) {
    for (const name of scratch.channels.keys()) {
      const value = scratch.corner(name, saved.corners[i] as number);
      if (value !== undefined) mesh.setCorner(name, halves[i] as number, value);
    }
  }
  return ok(f);
}

export function edgeFlagsBetween(mesh: EditMesh, a: number, b: number): number {
  const h = mesh.findHalf(a, b);
  return h === NONE ? 0 : (mesh.eFlags[h >> 1] as number);
}

export function setEdgeFlags(mesh: EditMesh, a: number, b: number, flags: number): void {
  const h = mesh.findHalf(a, b);
  if (h !== NONE) mesh.eFlags[h >> 1] = flags;
}

export function markRole(
  mesh: EditMesh,
  faces: readonly number[],
  label: number,
  role: string,
  counts: RoleCounts,
) {
  if (faces.length === 0) return;
  if (label !== 0) {
    const roleIndex = mesh.nameIndex(mesh.roleNames, role);
    for (const f of faces) {
      mesh.fLabel[f] = label;
      mesh.fRole[f] = roleIndex;
    }
  }
  counts[role] = (counts[role] ?? 0) + faces.length;
}

/** How selected faces group: one region, one per face, or one per edge-connected island. */
export const REGION_MODES = ['merged', 'perFace', 'perIsland'] as const;
export type RegionMode = (typeof REGION_MODES)[number];

/** Reject a region mode outside {@link REGION_MODES} (untyped callers reach here with any string). */
export function requireRegionMode(value: RegionMode): Result<RegionMode, ModelingError> {
  if (!(REGION_MODES as readonly unknown[]).includes(value)) {
    return err(
      modelingError(
        'model-invalid-argument',
        `region is one of ${REGION_MODES.map((m) => `'${m}'`).join(', ')}`,
        { region: value, allowed: REGION_MODES },
        `set region to ${REGION_MODES.join(', ')}: one group, one per face, or one per edge-connected island`,
      ),
    );
  }
  return ok(value);
}

/** Split selected faces into the groups a region operation treats independently. */
export function regionGroups(
  mesh: EditMesh,
  faces: readonly number[],
  mode: RegionMode,
): number[][] {
  if (mode === 'merged') return [[...faces]];
  if (mode === 'perFace') return faces.map((f) => [f]);
  const selected = new Set(faces);
  const seen = new Set<number>();
  const groups: number[][] = [];
  for (const seed of faces) {
    if (seen.has(seed)) continue;
    const group: number[] = [];
    const stack = [seed];
    seen.add(seed);
    while (stack.length > 0) {
      const f = stack.pop() as number;
      group.push(f);
      for (const h of mesh.faceHalves(f)) {
        const g = mesh.hFace[h ^ 1] as number;
        if (g !== NONE && selected.has(g) && !seen.has(g)) {
          seen.add(g);
          stack.push(g);
        }
      }
    }
    groups.push(group.sort((a, b) => a - b));
  }
  return groups;
}

/**
 * Region vertices that faces outside the region also use (shared edges or pinched
 * corners); with `openBoundary`, also the vertices on open mesh boundary edges.
 */
export function sharedVertices(
  mesh: EditMesh,
  faces: readonly number[],
  openBoundary: boolean,
): Set<number> {
  // Typed marks keep the one pass over the half-edges cheap; it stays exact for pinched
  // vertices, which a walk around the region's fans would miss.
  const inside = new Uint8Array(mesh.faceHighWater);
  for (const f of faces) inside[f] = 1;
  const regionVertex = new Uint8Array(mesh.vertexHighWater);
  for (const f of faces) for (const v of mesh.faceVertices(f)) regionVertex[v] = 1;
  const shared = new Set<number>();
  for (let h = 0; h < mesh.halfHighWater; h++) {
    const f = mesh.hFace[h] as number;
    if (f === NONE || inside[f] === 1) continue;
    const v = mesh.hVert[h] as number;
    if (regionVertex[v] === 1) shared.add(v);
  }
  for (const h of region(mesh, faces).boundary) {
    if (!openBoundary && (mesh.hFace[h ^ 1] as number) === NONE) continue;
    shared.add(mesh.hVert[h] as number);
    shared.add(mesh.hVert[mesh.hNext[h] as number] as number);
  }
  return shared;
}

/**
 * For each shared region vertex whose region faces form more than one fan (faces
 * linked through edges at that vertex), the fan of every face corner there, keyed
 * `face:vertex`; vertices with one fan are absent (fan 0).
 */
function regionFans(saved: readonly SavedFace[], shared: ReadonlySet<number>): Map<string, number> {
  const around = new Map<number, number[]>();
  for (const [i, s] of saved.entries()) {
    for (const v of s.loop) {
      if (!shared.has(v)) continue;
      const list = around.get(v);
      if (list === undefined) around.set(v, [i]);
      else list.push(i);
    }
  }
  const out = new Map<string, number>();
  for (const [v, list] of around) {
    if (list.length < 2) continue;
    // Faces at v that share an edge (v, w) belong to one fan.
    const parent = list.map((_, k) => k);
    const find = (k: number): number => {
      while (parent[k] !== k) k = parent[k] as number;
      return k;
    };
    const neighbours = (i: number) => {
      const loop = (saved[i] as SavedFace).loop;
      const at = loop.indexOf(v);
      return [
        loop[(at + 1) % loop.length] as number,
        loop[(at + loop.length - 1) % loop.length] as number,
      ];
    };
    for (let x = 0; x < list.length; x++) {
      const nx = neighbours(list[x] as number);
      for (let y = x + 1; y < list.length; y++) {
        if (neighbours(list[y] as number).some((w) => nx.includes(w))) {
          const rx = find(x);
          const ry = find(y);
          if (rx !== ry) parent[Math.max(rx, ry)] = Math.min(rx, ry);
        }
      }
    }
    const roots = [...new Set(list.map((_, k) => find(k)))];
    if (roots.length < 2) continue;
    for (const [k, i] of list.entries()) {
      out.set(`${(saved[i] as SavedFace).face}:${v}`, roots.indexOf(find(k)));
    }
  }
  return out;
}

/**
 * Detach a face region and move it: region vertices shared with the rest of the
 * mesh are duplicated (with `openBoundary`, also those on open mesh boundaries,
 * where walls attach), other region vertices move in place, and `position` gives
 * each moved vertex its new position (absent = unchanged). Region faces keep their
 * attributes, corner values and edge intent. Returns the vertex remap and the
 * region boundary as (old a, old b, flags) for the caller to stitch.
 */
export function detachRegion(
  mesh: EditMesh,
  faces: readonly number[],
  position: (v: number) => Tuple3 | undefined,
  openBoundary: boolean,
  /**
   * The region's shared vertices when the caller knows them (no mesh scan): `'boundary'`
   * when only the region and the faces along its boundary use its vertices (a region
   * extruded just before), or the set itself.
   */
  shared?: 'boundary' | ReadonlySet<number>,
): Result<
  {
    /** Where a region face's vertex went: its moved copy, or itself when it moved in place. */
    readonly target: (face: number, v: number) => number;
    readonly moved: number[];
    readonly boundary: { a: number; b: number; flags: number; face: number }[];
    readonly scratch: RegionSnapshot;
  },
  ModelingError
> {
  const outline = region(mesh, faces).boundary;
  const sharedSet =
    shared === 'boundary'
      ? new Set(
          outline.flatMap((h) => [
            mesh.hVert[h] as number,
            mesh.hVert[mesh.hNext[h] as number] as number,
          ]),
        )
      : (shared ?? sharedVertices(mesh, faces, openBoundary));
  const boundary = outline.map((h) => ({
    a: mesh.hVert[h] as number,
    b: mesh.hVert[mesh.hNext[h] as number] as number,
    flags: mesh.eFlags[h >> 1] as number,
    face: mesh.hFace[h] as number,
  }));
  const scratch = new RegionSnapshot(mesh, faces);
  const saved = detachFaces(mesh, faces);
  // A region vertex whose region faces form several edge-connected fans (lobes that touch
  // only there, as a row of triangles) gets one moved copy per fan: one copy would carry
  // two rung edges in the same direction (non-manifold walls).
  const fanOf = regionFans(saved, sharedSet);
  for (const f of faces) mesh.removeFace(f);
  const copies = new Map<string, number>();
  const unmoved = new Set<number>();
  const target = (face: number, v: number): number => {
    if (unmoved.has(v)) return v;
    const id = `${v}:${fanOf.get(`${face}:${v}`) ?? 0}`;
    const known = copies.get(id);
    if (known !== undefined) return known;
    const q = position(v) ?? scratch.position(v);
    if (!sharedSet.has(v)) {
      mesh.setPosition(v, ...q);
      unmoved.add(v);
      return v;
    }
    const copy = mesh.addVertex(...q);
    copies.set(id, copy);
    return copy;
  };
  for (const s of saved) for (const v of s.loop) target(s.face, v);
  const moved: number[] = [];
  for (const s of saved) {
    const restored = restoreFace(mesh, scratch, s, (v) => target(s.face, v));
    if (!restored.ok) return restored;
    moved.push(restored.value);
  }
  for (const s of saved) {
    for (let i = 0; i < s.loop.length; i++) {
      const a = s.loop[i] as number;
      const b = s.loop[(i + 1) % s.loop.length] as number;
      const flags = scratch.edgeFlags(a, b);
      if (flags !== 0) setEdgeFlags(mesh, target(s.face, a), target(s.face, b), flags);
    }
  }
  return ok({ target, moved, boundary, scratch });
}

/**
 * Shared base of extrude, inset and offset (disconnect, displace, stitch):
 * detach the region to `position`, then grow one wall quad from every region
 * boundary edge. Walls copy the material, flags and tags of the region face they
 * grow from but no role identity (only a labeled call gives them one), and the
 * boundary keeps its edge intent; the new rung edges are smooth.
 */
export function extrudeRegion(
  mesh: EditMesh,
  faces: readonly number[],
  position: (v: number) => Tuple3 | undefined,
  shared?: 'boundary' | ReadonlySet<number>,
): Result<{ readonly moved: number[]; readonly walls: number[] }, ModelingError> {
  const detached = detachRegion(mesh, faces, position, true, shared);
  if (!detached.ok) return detached;
  const { target, moved, boundary, scratch } = detached.value;
  const walls: number[] = [];
  for (const { a, b, flags, face } of boundary) {
    const a2 = target(face, a);
    const b2 = target(face, b);
    const added = mesh.addFace([a, b, b2, a2]);
    if (!added.ok) return added;
    scratch.copyFaceAttributesTo(face, mesh, added.value);
    mesh.fLabel[added.value] = 0;
    mesh.fRole[added.value] = 0;
    walls.push(added.value);
    if (flags !== 0) setEdgeFlags(mesh, a, b, flags);
  }
  return ok({ moved, walls });
}

export interface ExtrudeOptions {
  readonly distance: number;
  readonly region: RegionMode;
}

/** Every edge has a face on both sides (and the mesh has faces). */
export function isClosed(mesh: EditMesh): boolean {
  const edges = mesh.edges();
  return edges.length > 0 && edges.every((e) => !mesh.isBoundaryEdge(e));
}

export interface OffsetOptions {
  readonly distance: number;
  readonly region: RegionMode;
}

export interface InsetOptions {
  readonly thickness: number;
  readonly region: RegionMode;
}

// ---- whole-mesh and attribute operations ------------------------------------------------

export function deleteFaces(
  mesh: EditMesh,
  faces: readonly number[],
): Result<RoleCounts, ModelingError> {
  const touched = new Set<number>();
  for (const f of faces) for (const v of mesh.faceVertices(f)) touched.add(v);
  for (const f of faces) mesh.removeFace(f);
  const used = new Set<number>();
  for (const f of mesh.faces()) for (const v of mesh.faceVertices(f)) used.add(v);
  for (const v of touched) if (!used.has(v)) mesh.removeVertex(v);
  return ok({ deleted: faces.length });
}

export type ProjectionMode = 'box' | 'planar' | 'cylinder';

export interface ProjectOptions {
  readonly mode: ProjectionMode;
  /** Plane normal for planar projection; cylinder axis (through the origin) for cylinder. */
  readonly axis?: Axis;
  /** World meters per UV unit. */
  readonly scale: number;
  readonly channel?: 'uv0' | 'uv1';
}

export function uvProjectionReport(
  count: number,
  flat: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (flat > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${flat} face(s) received zero-area UVs; choose a projection axis that does not run along them`,
      detail: { faces: flat },
    });
  }
  return ok({ projected: count });
}

export function markEdges(mesh: EditMesh, edges: readonly number[], flag: number, on: boolean) {
  for (const e of edges) {
    mesh.eFlags[e] = setFlag(mesh.eFlags[e] as number, flag, on);
  }
  return ok({ edges: edges.length });
}
