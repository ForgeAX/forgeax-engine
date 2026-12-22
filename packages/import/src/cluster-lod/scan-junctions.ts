// A regular edge has one opposite half-edge. At a junction retain every
// opposite incidence, independently of the attribute row at either endpoint.
export interface ScanJunctions {
  readonly opposite: Map<number, readonly number[]>;
  readonly direct: Map<number, number>;
  readonly reversedTriangles: Map<number, number>;
  readonly fixed: Set<number>;
}

function next(i: number): number {
  return i % 3 === 2 ? i - 2 : i + 1;
}

function collectRepeatedEdges(indices: Uint32Array, positions: readonly number[], stride: number) {
  const head = new Int32Array(indices.length).fill(-1);
  const chain = new Int32Array(indices.length);
  const repeated = new Map<number, number[]>();
  const at = (i: number) => positions[indices[i] as number] as number;
  for (let i = 0; i < indices.length; i++) {
    const a = at(i),
      b = at(next(i));
    const lo = Math.min(a, b),
      hi = Math.max(a, b);
    const key = lo * stride + hi;
    const group = repeated.get(key);
    if (group) {
      group.push(i);
      continue;
    }
    const bucket = key % head.length;
    let first = -1;
    for (let j = head[bucket] as number; j >= 0; j = chain[j] as number) {
      const x = at(j),
        y = at(next(j));
      if (Math.min(x, y) !== lo || Math.max(x, y) !== hi) continue;
      if (first >= 0) {
        repeated.set(key, [j, first, i]);
        break;
      }
      first = j;
    }
    chain[i] = head[bucket] as number;
    head[bucket] = i;
  }
  return repeated;
}

// Coincident triangles are allowed only as an exact reverse pair attached
// to a junction. A second copy with the same winding remains invalid.
function uniqueFaces(edges: number[], indices: Uint32Array, positions: readonly number[]) {
  const seen = new Map<number, number>();
  for (const edge of edges) {
    const tip = positions[indices[next(next(edge))] as number] as number;
    if (seen.has(tip)) return undefined;
    seen.set(tip, edge);
  }
  return seen;
}

export function scanJunctions(
  indices: Uint32Array,
  positions: readonly number[],
  locks: Uint8Array,
): ScanJunctions | undefined {
  if (!Number.isSafeInteger(locks.length ** 2)) return undefined;
  const groups = collectRepeatedEdges(indices, positions, locks.length);
  if (!groups.size) return undefined;
  const opposite = new Map<number, number[]>();
  const reversedTriangles = new Map<number, number>();
  const direct = new Map<number, number>();
  const fixed = new Set<number>();
  const at = (e: number) => positions[indices[e] as number] as number;
  for (const edges of groups.values()) {
    const forward = edges.filter((e) => at(e) < at(next(e)));
    const backward = edges.filter((e) => at(e) > at(next(e)));
    if (forward.length !== backward.length) return undefined;
    const a = uniqueFaces(forward, indices, positions),
      b = uniqueFaces(backward, indices, positions);
    if (!a || !b) return undefined;
    // At least one host face in each direction must remain after matching fins.
    if (forward.every((e) => b.has(at(next(next(e)))))) return undefined;
    for (const [tip, i] of a) {
      const j = b.get(tip);
      if (j === undefined) continue;
      // The two faces can carry different wedges. Identify them by the
      // reversed position edge and its exact third position, not by row.
      reversedTriangles.set(Math.floor(i / 3), Math.floor(j / 3));
      reversedTriangles.set(Math.floor(j / 3), Math.floor(i / 3));
    }
    // Pair opposite incidences deterministically for per-edge accounting.
    // Connectivity uses the complete reverse lists, never just this pairing.
    for (const [i, edge] of forward.entries()) {
      direct.set(edge, backward[i] as number);
      direct.set(backward[i] as number, edge);
    }
    for (const e of edges) {
      opposite.set(e, at(e) < at(next(e)) ? backward : forward);
      fixed.add(Math.floor(e / 3));
      locks[at(e)] = locks[at(next(e))] = locks[at(next(next(e)))] = 1;
    }
  }
  return { opposite, direct, fixed, reversedTriangles };
}

export function partitionFixedFaces(
  indices: Uint32Array,
  junctions?: ReadonlySet<number>,
  isolated?: ReadonlySet<number>,
) {
  // A junction has neighbours, so it can never be an isolated face.
  const count = (junctions?.size ?? 0) + (isolated?.size ?? 0);
  if (!count) return undefined;
  const roots = new Uint32Array(3 * count);
  const body = new Uint32Array(indices.length - roots.length);
  let a = 0,
    b = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const keep = junctions?.has(i / 3) || isolated?.has(i / 3);
    for (let j = i; j < i + 3; j++) {
      if (keep) roots[a++] = indices[j] as number;
      else body[b++] = indices[j] as number;
    }
  }
  return { roots, body };
}

// Only faces with no position neighbour on any side are independent leaves.
// Validate the full mesh before this step, including duplicate edges and pinches.
export function isolatedScanFaces(twin: Int32Array) {
  const faces = new Set<number>();
  for (let i = 0; i < twin.length; i += 3) {
    if (twin[i] === -1 && twin[i + 1] === -1 && twin[i + 2] === -1) faces.add(i / 3);
  }
  return faces.size ? faces : undefined;
}

export function isConnectedSurface(
  twin: Int32Array,
  junctions?: ScanJunctions,
  isolated?: ReadonlySet<number>,
): boolean {
  const queue = new Uint32Array(twin.length / 3);
  const seen = new Uint8Array(queue.length);
  let seed = 0;
  while (isolated?.has(seed)) seed++;
  if (seed === queue.length) return false;
  queue[0] = seed;
  seen[seed] = 1;
  let end = 1;
  for (let i = 0; i < end; i++) {
    const start = (queue[i] as number) * 3;
    for (let k = 0; k < 3; k++) {
      const edge = twin[start + k] as number;
      if (edge < 0) continue;
      const peers = junctions?.opposite.get(start + k);
      for (let iPeer = 0; iPeer < (peers?.length ?? 1); iPeer++) {
        const adj = peers?.[iPeer] ?? edge;
        const next = Math.floor(adj / 3);
        if (!seen[next]) {
          seen[next] = 1;
          queue[end++] = next;
        }
      }
    }
  }
  return end + (isolated?.size ?? 0) === queue.length;
}
