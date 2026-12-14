import { err, ok, type Result } from '@forgeax/engine-types';
import { minOf } from './arrays';
import { type ModelingError, modelingError } from './errors';
import { dot, faceArea, faceCentroid, faceNormal, sub, type Tuple3 } from './geom';
import { type CornerChannelName, type EditMesh, NONE } from './mesh';

/** Corner values closer than this are equal (float32 storage of interpolated values). */
const VALUE_TOLERANCE = 1e-5;

function cornersEqual(mesh: EditMesh, h: number, k: number): boolean {
  for (const name of mesh.channels.keys()) {
    const a = mesh.corner(name, h);
    const b = mesh.corner(name, k);
    if (a === undefined || b === undefined) {
      if (a !== b) return false;
      continue;
    }
    for (let i = 0; i < a.length; i++) {
      if (Math.abs((a[i] as number) - (b[i] as number)) > VALUE_TOLERANCE) return false;
    }
  }
  return true;
}

export interface PlanarOutcome {
  /** Resulting faces in place of the input faces (merged and untouched). */
  readonly faces: number[];
  /** Resulting face -> the input face whose attributes it carries. */
  readonly origin: Map<number, number>;
  readonly merged: number;
  readonly removedVertices: number;
}

/**
 * Can `g` join the disk-shaped group? It shares one contiguous run of smooth edges
 * with the group (so the union stays one disk without holes), touches the group at
 * no other vertex, agrees with the group's corner values across the run, and lies
 * in the seed plane.
 */
function joinable(
  mesh: EditMesh,
  g: number,
  group: ReadonlySet<number>,
  groupVertices: ReadonlySet<number>,
  plane: { readonly n: Tuple3; readonly c: Tuple3 },
  distance: number,
): boolean {
  if (dot(faceNormal(mesh, g), plane.n) <= 0) return false;
  const halves = mesh.faceHalves(g);
  for (const h of halves) {
    if (Math.abs(dot(sub(mesh.position(mesh.hVert[h] as number), plane.c), plane.n)) > distance)
      return false;
  }
  const shared = halves.map((h) => group.has(mesh.hFace[h ^ 1] as number));
  const runs = shared.filter((s, i) => s && !shared[(i + halves.length - 1) % halves.length]);
  if (runs.length !== 1 || shared.every(Boolean)) return false;
  const onPath = new Set<number>();
  for (const [i, h] of halves.entries()) {
    if (!shared[i]) continue;
    if ((mesh.eFlags[h >> 1] as number) !== 0) return false;
    const twin = h ^ 1;
    if (!cornersEqual(mesh, h, mesh.hNext[twin] as number)) return false;
    if (!cornersEqual(mesh, mesh.hNext[h] as number, twin)) return false;
    onPath.add(mesh.hVert[h] as number);
    onPath.add(mesh.hVert[twin] as number);
  }
  for (const h of halves) {
    const v = mesh.hVert[h] as number;
    if (!onPath.has(v) && groupVertices.has(v)) return false;
  }
  return true;
}

function boundaryLoop(mesh: EditMesh, faces: readonly number[]): CornerSource[] | undefined {
  const inside = new Set(faces);
  const startOf = new Map<number, number>();
  for (const f of faces) {
    for (const h of mesh.faceHalves(f)) {
      if (inside.has(mesh.hFace[h ^ 1] as number)) continue;
      const v = mesh.hVert[h] as number;
      if (startOf.has(v)) return undefined;
      startOf.set(v, h);
    }
  }
  const first = minOf(startOf.values());
  const loop: CornerSource[] = [];
  let h = first;
  do {
    loop.push({ v: mesh.hVert[h] as number, corner: h });
    h = startOf.get(mesh.hVert[mesh.hNext[h] as number] as number) as number;
  } while (h !== first && h !== undefined && loop.length <= startOf.size);
  return loop.length === startOf.size ? loop : undefined;
}

/**
 * Merge adjacent faces with equal `key` that are coplanar (every vertex within
 * `distance` of the seed face's plane) into hole-free n-gons, growing each group from
 * its largest face, then drop the collinear degree-2 vertices left on straight
 * edges. Edges with author intent (sharp, seam) and corner-value discontinuities
 * are never merged away.
 */
export function mergePlanar(
  mesh: EditMesh,
  faces: readonly number[],
  key: (f: number) => string,
  distance: number,
): Result<PlanarOutcome, ModelingError> {
  const candidates = new Set(faces);
  const order = [...faces]
    .map((f) => ({ f, area: faceArea(mesh, f) }))
    .sort((x, y) => y.area - x.area || x.f - y.f)
    .map((x) => x.f);
  const assigned = new Set<number>();
  const groups: number[][] = [];
  for (const seed of order) {
    if (assigned.has(seed)) continue;
    const plane = { n: faceNormal(mesh, seed), c: faceCentroid(mesh, seed) };
    const k = key(seed);
    const group = new Set([seed]);
    const groupVertices = new Set(mesh.faceVertices(seed));
    assigned.add(seed);
    const queue: number[] = [];
    const enqueue = (f: number) => {
      for (const h of mesh.faceHalves(f)) {
        const g = mesh.hFace[h ^ 1] as number;
        if (g !== NONE && !assigned.has(g) && candidates.has(g) && key(g) === k) queue.push(g);
      }
    };
    enqueue(seed);
    while (queue.length > 0) {
      const g = queue.shift() as number;
      if (assigned.has(g)) continue;
      if (!joinable(mesh, g, group, groupVertices, plane, distance)) continue;
      group.add(g);
      assigned.add(g);
      for (const v of mesh.faceVertices(g)) groupVertices.add(v);
      enqueue(g);
    }
    groups.push([...group].sort((a, b) => a - b));
  }
  const rewrites: FaceRewrite[] = [];
  const roots: number[] = [];
  const kept: number[] = [];
  const interior = new Set<number>();
  for (const group of groups) {
    if (group.length === 1) {
      kept.push(group[0] as number);
      continue;
    }
    const loop = boundaryLoop(mesh, group);
    if (loop === undefined) {
      return err(
        modelingError('model-degenerate', 'every merged planar group has one boundary loop', {
          faces: group.length,
        }),
      );
    }
    for (const f of group) for (const v of mesh.faceVertices(f)) interior.add(v);
    rewrites.push({ face: group[0] as number, loops: [loop] });
    roots.push(group[0] as number);
    for (const f of group.slice(1)) rewrites.push({ face: f, loops: [] });
  }
  const origin = new Map<number, number>();
  for (const f of kept) origin.set(f, f);
  if (rewrites.length > 0) {
    const done = rewriteFaces(mesh, rewrites);
    if (!done.ok) return done;
    for (const [i, rewrite] of rewrites.entries()) {
      const created = done.value[i] as number[];
      if (created.length > 0) origin.set(created[0] as number, rewrite.face);
    }
    removeUnused(mesh, interior);
  }
  const removed = removeCollinear(mesh, [...origin.keys()], distance, origin);

  if (!removed.ok) return removed;
  return ok({
    faces: [...origin.keys()].sort((a, b) => a - b),
    origin,
    merged: roots.length,
    removedVertices: removed.value,
  });
}

function removeUnused(mesh: EditMesh, vertices: Iterable<number>): void {
  const used = new Set<number>();
  for (const f of mesh.faces()) for (const v of mesh.faceVertices(f)) used.add(v);
  for (const v of vertices) if (!used.has(v)) mesh.removeVertex(v);
}

function linear(mesh: EditMesh, prev: number, at: number, next: number, t: number): boolean {
  for (const name of mesh.channels.keys()) {
    const a = mesh.corner(name, prev);
    const m = mesh.corner(name, at);
    const b = mesh.corner(name, next);
    if (a === undefined || m === undefined || b === undefined) {
      if (m !== undefined) return false;
      continue;
    }
    for (let i = 0; i < m.length; i++) {
      const expected = (a[i] as number) + ((b[i] as number) - (a[i] as number)) * t;
      if (Math.abs((m[i] as number) - expected) > VALUE_TOLERANCE) return false;
    }
  }
  return true;
}

/**
 * Remove vertices of the given faces that lie on a straight edge: exactly two edges
 * meet there, both carry the same intent flags, the vertex is within `distance` of
 * the line through its neighbors, and every corner value there is the linear blend
 * of its neighbors. Updates `origin` for rewritten faces.
 */
function removeCollinear(
  mesh: EditMesh,
  faces: readonly number[],
  distance: number,
  origin: Map<number, number>,
): Result<number, ModelingError> {
  let removed = 0;
  let current = new Set(faces);
  for (let pass = 0; pass < 64; pass++) {
    const around = new Map<number, number[]>();
    for (const f of mesh.faces()) {
      for (const h of mesh.faceHalves(f)) {
        const v = mesh.hVert[h] as number;
        const list = around.get(v);
        if (list === undefined) around.set(v, [h]);
        else list.push(h);
      }
    }
    const touched = new Set<number>();
    const drops = new Map<number, Set<number>>();
    const joined: { a: number; b: number; flags: number }[] = [];
    const candidates = [...new Set([...current].flatMap((f) => mesh.faceVertices(f)))].sort(
      (a, b) => a - b,
    );
    for (const v of candidates) {
      if (touched.has(v)) continue;
      const corners = around.get(v) ?? [];
      if (corners.length === 0 || corners.length > 2) continue;
      if (!corners.every((h) => current.has(mesh.hFace[h] as number))) continue;
      const neighbors = new Set<number>();
      for (const h of corners) {
        neighbors.add(mesh.hVert[mesh.hNext[h] as number] as number);
        neighbors.add(mesh.hVert[mesh.hPrev[h] as number] as number);
      }
      if (neighbors.size !== 2) continue;
      const [a, b] = [...neighbors] as [number, number];
      if (touched.has(a) || touched.has(b) || mesh.findHalf(a, b) !== NONE) continue;
      const pa = mesh.position(a);
      const pb = mesh.position(b);
      const pv = mesh.position(v);
      const d = sub(pb, pa);
      const len2 = dot(d, d);
      if (len2 === 0) continue;
      const t = dot(sub(pv, pa), d) / len2;
      if (t <= 0 || t >= 1) continue;
      const off = sub(sub(pv, pa), [d[0] * t, d[1] * t, d[2] * t]);
      if (dot(off, off) > distance * distance) continue;
      const ha = mesh.findHalf(a, v);
      const hb = mesh.findHalf(v, b);
      if ((mesh.eFlags[ha >> 1] as number) !== (mesh.eFlags[hb >> 1] as number)) continue;
      const fits = corners.every((h) => {
        const f = mesh.hFace[h] as number;
        const len = mesh.fLen[f] as number;
        const dropping = drops.get(f)?.size ?? 0;
        if (len - dropping <= 3) return false;
        const prev = mesh.hPrev[h] as number;
        const next = mesh.hNext[h] as number;
        const along = mesh.hVert[prev] as number;
        return linear(mesh, prev, h, next, along === a ? t : 1 - t);
      });
      if (!fits) continue;
      for (const h of corners) {
        const f = mesh.hFace[h] as number;
        const set = drops.get(f) ?? new Set<number>();
        set.add(v);
        drops.set(f, set);
      }
      joined.push({ a, b, flags: mesh.eFlags[ha >> 1] as number });
      touched.add(v);
      touched.add(a);
      touched.add(b);
    }
    if (drops.size === 0) break;
    const rewrites: FaceRewrite[] = [...drops.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([face, vertices]) => ({
        face,
        loops: [faceCorners(mesh, face).filter((c) => !vertices.has(c.v))],
      }));
    const done = rewriteFaces(mesh, rewrites);
    if (!done.ok) return done;
    for (const { a, b, flags } of joined) {
      const h = mesh.findHalf(a, b);
      if (h !== NONE) mesh.eFlags[h >> 1] = flags;
    }
    // Rewritten faces reuse freed ids in any order: retire every source id first.
    const next = new Set(current);
    const from = rewrites.map((rewrite) => origin.get(rewrite.face) ?? rewrite.face);
    for (const rewrite of rewrites) {
      next.delete(rewrite.face);
      origin.delete(rewrite.face);
    }
    for (const [i] of rewrites.entries()) {
      const g = (done.value[i] as number[])[0] as number;
      next.add(g);
      origin.set(g, from[i] as number);
    }
    current = next;
    const dropped = new Set<number>();
    for (const vertices of drops.values()) for (const v of vertices) dropped.add(v);
    for (const v of dropped) mesh.removeVertex(v);
    removed += dropped.size;
  }
  return ok(removed);
}

export interface QuadOptions {
  /** Largest angle in degrees between the two triangles' normals (default 15). */
  readonly maxAngle?: number;
  /** Largest distance between the quad's diagonals over the longer diagonal (default 0.02). */
  readonly maxPlanarity?: number;
}

/** Quad-dominance facts of faces: quad share of the area, quad planarity p99 and vertex valence. */
export interface QuadMetrics {
  readonly quads: number;
  readonly triangles: number;
  readonly polygons: number;
  readonly quadAreaRatio: number;
  readonly planarityP99: number;
  /** Interior vertices with valence 3 to 6 over all interior vertices (1 without any). */
  readonly regularValence: number;
  readonly highValence: number;
}

type CornerSource =
  | { readonly v: number; readonly corner: number }
  | { readonly v: number; readonly from: number; readonly to: number; readonly t: number }
  | { readonly v: number; readonly weights: readonly (readonly [number, number])[] };

interface FaceRewrite {
  readonly face: number;
  readonly loops: readonly (readonly CornerSource[])[];
}

interface RewriteFaceAttributes {
  readonly material: number;
  readonly label: number;
  readonly role: number;
  readonly flags: number;
  readonly tags: readonly number[];
}

const rewritePairKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);

function captureRewriteSnapshot(mesh: EditMesh, rewrites: readonly FaceRewrite[]) {
  const flags = new Map<string, number>();
  const attributes = new Map<number, RewriteFaceAttributes>();
  const before = new Map<CornerChannelName, Map<number, Float32Array | undefined>>();
  for (const name of mesh.channels.keys()) before.set(name, new Map());
  const keep = (h: number) => {
    for (const [name, values] of before) {
      if (!values.has(h)) values.set(h, mesh.corner(name, h)?.slice());
    }
  };
  for (const { face, loops } of rewrites) {
    for (const h of mesh.faceHalves(face)) {
      const f = mesh.eFlags[h >> 1] as number;
      if (f !== 0) {
        flags.set(
          rewritePairKey(mesh.hVert[h] as number, mesh.hVert[mesh.hNext[h] as number] as number),
          f,
        );
      }
    }
    const tags: number[] = [];
    for (let w = 0; w < mesh.tagWords; w++)
      tags.push(mesh.fTags[face * mesh.tagWords + w] as number);
    attributes.set(face, {
      material: mesh.fMaterial[face] as number,
      label: mesh.fLabel[face] as number,
      role: mesh.fRole[face] as number,
      flags: mesh.fFlags[face] as number,
      tags,
    });
    for (const loop of loops) {
      for (const c of loop) {
        if ('corner' in c) keep(c.corner);
        else if ('weights' in c) for (const [corner] of c.weights) keep(corner);
        else {
          keep(c.from);
          keep(c.to);
        }
      }
    }
  }
  return { flags, attributes, before };
}

function writeRewrittenCorner(
  mesh: EditMesh,
  name: CornerChannelName,
  dim: number,
  h: number,
  c: CornerSource,
  before: ReadonlyMap<CornerChannelName, ReadonlyMap<number, Float32Array | undefined>>,
): void {
  const map = before.get(name);
  if (!map) return;
  if ('corner' in c) {
    const value = map.get(c.corner);
    if (value !== undefined) mesh.setCorner(name, h, value);
    return;
  }
  if ('weights' in c) {
    const value = new Float32Array(dim);
    for (const [corner, w] of c.weights) {
      const source = map.get(corner);
      if (source === undefined) return;
      for (let k = 0; k < dim; k++) value[k] = (value[k] as number) + (source[k] as number) * w;
    }
    mesh.setCorner(name, h, value);
    return;
  }
  const from = map.get(c.from);
  const to = map.get(c.to);
  if (from === undefined || to === undefined) return;
  const value = new Float32Array(dim);
  for (let k = 0; k < dim; k++) {
    value[k] = (from[k] as number) + ((to[k] as number) - (from[k] as number)) * c.t;
  }
  mesh.setCorner(name, h, value);
}

function resolveRewrittenEdgeIntent(
  a: number,
  b: number,
  flags: ReadonlyMap<string, number>,
  parent: ReadonlyMap<number, readonly [number, number]>,
  origin: ReadonlyMap<number, number>,
): number {
  const own = flags.get(rewritePairKey(origin.get(a) ?? a, origin.get(b) ?? b));
  if (own !== undefined) return own;
  const pa = parent.get(a);
  const pb = parent.get(b);
  const source =
    pa !== undefined &&
    (pb === undefined ? pa.includes(b) : rewritePairKey(...pa) === rewritePairKey(...pb))
      ? pa
      : pb?.includes(a)
        ? pb
        : undefined;
  return source === undefined ? 0 : (flags.get(rewritePairKey(...source)) ?? 0);
}

function rewriteFaces(
  mesh: EditMesh,
  rewrites: readonly FaceRewrite[],
  parent: ReadonlyMap<number, readonly [number, number]> = new Map(),
  origin: ReadonlyMap<number, number> = new Map(),
): Result<number[][], ModelingError> {
  const { flags, attributes, before } = captureRewriteSnapshot(mesh, rewrites);
  for (const { face } of rewrites) mesh.removeFace(face);
  const created: number[][] = [];
  for (const { face, loops } of rewrites) {
    const faces: number[] = [];
    const a = attributes.get(face) as RewriteFaceAttributes;
    for (const loop of loops) {
      const added = mesh.addFace(loop.map((c) => c.v));
      if (!added.ok) return added;
      const g = added.value;
      mesh.fMaterial[g] = a.material;
      mesh.fLabel[g] = a.label;
      mesh.fRole[g] = a.role;
      mesh.fFlags[g] = a.flags;
      for (const [w, word] of a.tags.entries()) mesh.fTags[g * mesh.tagWords + w] = word;
      const halves = mesh.faceHalves(g);
      for (const [i, c] of loop.entries()) {
        for (const [name, channel] of mesh.channels) {
          writeRewrittenCorner(mesh, name, channel.dim, halves[i] as number, c, before);
        }
      }
      faces.push(g);
    }
    created.push(faces);
  }
  for (const faces of created) {
    for (const g of faces) {
      for (const h of mesh.faceHalves(g)) {
        const f = resolveRewrittenEdgeIntent(
          mesh.hVert[h] as number,
          mesh.hVert[mesh.hNext[h] as number] as number,
          flags,
          parent,
          origin,
        );
        if (f !== 0) mesh.eFlags[h >> 1] = f;
      }
    }
  }
  return ok(created);
}

function faceCorners(mesh: EditMesh, f: number): CornerSource[] {
  return mesh.faceHalves(f).map((h) => ({ v: mesh.hVert[h] as number, corner: h }));
}
