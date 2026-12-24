// Scan parents share the immutable source vertex stream. Evaluate the
// attribute quadric at the retained endpoint, including its actual wedge.
import { DeterministicCandidateHeap } from './candidate-heap.js';

interface Vertex {
  x: number;
  y: number;
  z: number;
  u: number;
  v: number;
  position: number;
  corners: Set<number>;
  siblings?: Vertex[];
  locked: boolean;
  revision: number;
}

interface Candidate {
  from: number;
  to: number;
  loPos: number;
  hiPos: number;
  revision: number;
  cost: number;
  error: number;
}

function next(i: number) {
  return i % 3 === 2 ? i - 2 : i + 1;
}

function orientation(a: Vertex, b: Vertex, c: Vertex) {
  return (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u);
}

function doubleArea(p: Vertex, a: Vertex, b: Vertex) {
  const ux = a.x - p.x,
    uy = a.y - p.y,
    uz = a.z - p.z;
  const vx = b.x - p.x,
    vy = b.y - p.y,
    vz = b.z - p.z;
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

function prepare(indices: Uint32Array, vertices: Vertex[]) {
  const edges = new Map<number, number>();
  const owners = new Map<number, Vertex>();
  const at = (i: number) => vertices[indices[i] as number] as Vertex;
  for (let i = 0; i < indices.length; i++) {
    const x = at(i);
    const other = owners.get(x.position);
    if (!other) owners.set(x.position, x);
    else if (other !== x && !x.siblings) {
      other.locked = x.locked = true;
      const siblings = other.siblings ?? [other];
      siblings.push(x);
      other.siblings = x.siblings = siblings;
    }
    x.corners.add(i);
    edges.set((indices[i] as number) * vertices.length + (indices[next(i)] as number), i);
  }
  let area = 0;
  for (let i = 0; i < indices.length; i++) {
    const j = next(i),
      a = at(i),
      b = at(j),
      c = at(next(j));
    const rev = edges.get((indices[j] as number) * vertices.length + (indices[i] as number));
    // Lock the actual group perimeter and both sides of a mirrored UV chart.
    const mirrored = orientation(a, b, c) < 0;
    if (rev === undefined || mirrored !== orientation(b, a, at(next(next(rev)))) < 0) {
      a.locked = b.locked = true;
    }
    if (i % 3 === 0) area += 0.5 * doubleArea(a, b, c);
  }
  // Quantize the RMS triangle length to a power of two, targeting 0.25.
  const size = Math.max(0.00002, Math.sqrt(area / (indices.length / 3)));
  return 2 ** Math.min(126, Math.max(-126, -2 - Math.floor(Math.log2(size))));
}

// The edge link must consist of the two opposite vertices. Test every
// destination wedge in position space, even though only one row moves.
function passesLink(x: Vertex, y: Vertex, at: (i: number) => Vertex, seen: Set<number>) {
  seen.clear();
  const wedges = y.siblings ?? [y];
  for (const v of wedges)
    for (const i of v.corners) {
      seen.add(at(next(i)).position);
      seen.add(at(next(next(i))).position);
    }
  let common = 0,
    shared = 0;
  for (const i of x.corners) {
    const a = at(next(i)),
      b = at(next(next(i)));
    if (a === y || b === y) shared++;
    else if (x.corners.size === 3 && hasFace(wedges, a.position, b.position, at)) return false;
    if (seen.has(a.position)) common++;
  }
  return shared === 2 && common === 2;
}

// A degree-three source can otherwise fold a tetrahedron onto its opposite face.
function hasFace(wedges: Vertex[], a: number, b: number, at: (i: number) => Vertex) {
  for (const v of wedges)
    for (const i of v.corners) {
      const p = at(next(i)).position,
        q = at(next(next(i))).position;
      if ((p === a && q === b) || (p === b && q === a)) return true;
    }
  return false;
}

function wedgeError(
  x: Vertex,
  y: Vertex,
  at: (i: number) => Vertex,
  attributes: Float32Array,
  rows: Uint32Array,
  to: number,
  scaleSq: number,
  uvWeightSq: number,
) {
  let sum = 0,
    area = 0;
  for (const i of x.corners) {
    const j = next(i),
      k = next(j),
      a = at(j),
      b = at(k);
    const ux = a.x - x.x,
      uy = a.y - x.y,
      uz = a.z - x.z;
    const vx = b.x - x.x,
      vy = b.y - x.y,
      vz = b.z - x.z;
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    const denom = nx * nx + ny * ny + nz * nz;
    const weight = 0.5 * Math.sqrt(denom) * scaleSq;
    area += weight;
    if (a === y || b === y) continue;
    const dx = y.x - x.x,
      dy = y.y - x.y,
      dz = y.z - x.z;
    // Orthogonal projection onto the old triangle. The remaining
    // barycentric coordinate is the signed projected area ratio.
    const alpha =
      ((dy * vz - dz * vy) * nx + (dz * vx - dx * vz) * ny + (dx * vy - dy * vx) * nz) / denom;
    const beta =
      ((uy * dz - uz * dy) * nx + (uz * dx - ux * dz) * ny + (ux * dy - uy * dx) * nz) / denom;
    const before = orientation(x, a, b),
      after = orientation(y, a, b);
    if (alpha + beta >= 1 || Math.sign(before) !== Math.sign(after)) return Infinity;
    let error = ((nx * dx + ny * dy + nz * dz) ** 2 / denom) * scaleSq;
    for (let lane = 0; lane < 5; lane++) {
      const source = attributes[(rows[i] as number) * 5 + lane] as number;
      const delta =
        (attributes[to * 5 + lane] as number) -
        source -
        alpha * ((attributes[(rows[j] as number) * 5 + lane] as number) - source) -
        beta * ((attributes[(rows[k] as number) * 5 + lane] as number) - source);
      error += delta * delta * (lane < 3 ? 1 : uvWeightSq);
    }
    sum += weight * error;
  }
  // Unchanged faces at the destination have zero residual but contribute
  // to the area of this wedge. Do not include faces on unrelated UV charts.
  if (sum > area) {
    for (const i of y.corners) {
      const a = at(next(i)),
        b = at(next(next(i)));
      if (a !== x && b !== x) area += 0.5 * doubleArea(y, a, b) * scaleSq;
    }
  }
  return Math.min(sum, area);
}

function collapse(
  rows: Uint32Array,
  x: Vertex,
  to: number,
  at: (i: number) => Vertex,
  vertices: Vertex[],
  dirty: Set<number>,
) {
  const y = vertices[to] as Vertex;
  dirty.clear();
  for (const i of x.corners) {
    const j = next(i),
      k = next(j);
    dirty.add(rows[j] as number);
    dirty.add(rows[k] as number);
    if (at(j) === y || at(k) === y) {
      at(j).corners.delete(j);
      at(k).corners.delete(k);
      rows[i] = rows[j] = rows[k] = 0xffffffff;
    } else {
      rows[i] = to;
      y.corners.add(i);
    }
  }
  x.corners.clear();
  x.revision++;
}

// A collapse changes the link, degree and area cap of each touched fan.
// Refresh incoming pairs too, including pairs on other wedges at that position.
function refreshFans(
  changed: Set<number>,
  sources: Set<number>,
  vertices: Vertex[],
  rows: Uint32Array,
  refresh: (from: number) => void,
) {
  sources.clear();
  for (const i of changed) {
    sources.add(i);
    const v = vertices[i] as Vertex;
    for (const wedge of v.siblings ?? [v]) {
      for (const corner of wedge.corners) {
        sources.add(rows[next(corner)] as number);
        sources.add(rows[next(next(corner))] as number);
      }
    }
  }
  for (const i of sources) refresh(i);
}

export function simplifyScanWedges(
  indices: Uint32Array,
  xyz: Float32Array,
  attrs: Float32Array,
  w: number,
  pinned: Uint8Array,
  target: number,
  classes: readonly number[],
): [Uint32Array, number] {
  const rows = indices.slice();
  const vertices: Vertex[] = classes.map((position, i) => ({
    position,
    x: xyz[3 * i] as number,
    y: xyz[3 * i + 1] as number,
    z: xyz[3 * i + 2] as number,
    u: attrs[i * 5 + 3] as number,
    v: attrs[i * 5 + 4] as number,
    corners: new Set<number>(),
    locked: pinned[i] !== 0,
    revision: 0,
  }));
  const scale = prepare(rows, vertices);
  const heap = new DeterministicCandidateHeap<Candidate>();
  const dirty = new Set<number>(),
    sources = new Set<number>(),
    seen = new Set<number>();
  const at = (i: number) => vertices[rows[i] as number] as Vertex;
  function refresh(from: number) {
    const x = vertices[from] as Vertex;
    if (x.locked) return;
    x.revision++;
    let best = Infinity,
      to = -1,
      raw = 0;
    for (const i of x.corners) {
      const t = rows[next(i)] as number,
        y = vertices[t] as Vertex;
      const error = wedgeError(x, y, at, attrs, rows, t, scale * scale, w * w);
      // The degree penalty only orders candidates. Never publish it as LOD error.
      const degree = y.siblings?.reduce((sum, v) => sum + v.corners.size, 0) ?? y.corners.size;
      const cost = error + 0.5 * Math.max(0, x.corners.size + degree - 24);
      if (cost < best && passesLink(x, y, at, seen)) {
        best = cost;
        to = t;
        raw = error;
      }
    }
    if (to >= 0)
      heap.push({
        from,
        to,
        cost: best,
        error: raw,
        revision: x.revision,
        loPos: Math.min(from, to),
        hiPos: Math.max(from, to),
      });
  }
  for (let i = 0; i < vertices.length; i++) refresh(i);
  let count = rows.length / 3,
    error = 0;
  while (count > target) {
    const pair = heap.pop();
    if (!pair) break;
    const x = vertices[pair.from] as Vertex;
    if (pair.revision !== x.revision) continue;
    // Another wedge at the destination may have acquired a new neighbour.
    if (!passesLink(x, vertices[pair.to] as Vertex, at, seen)) {
      refresh(pair.from);
      continue;
    }
    error = Math.max(error, pair.error);
    collapse(rows, x, pair.to, at, vertices, dirty);
    count -= 2;
    refreshFans(dirty, sources, vertices, rows, refresh);
  }
  return [rows.filter((x) => x !== 0xffffffff), Math.sqrt(error) / scale];
}
