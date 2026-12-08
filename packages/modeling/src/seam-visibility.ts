import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustUvChannelIslandsCompact,
  rustUvChannelIslandsCompact,
} from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from './bevel';
import { invalidArgument as fail, failedPrecondition, type ModelingError } from './errors';
import { faceNormal, length, sub, type Tuple3 } from './geom';
import { type CornerChannelName, type EditMesh, NONE, PART_ROLES, type PartRole } from './mesh';
import { kernelErrorToModelingError, syncTsToRust } from './mesh-store-rust';
import { UnionFind } from './mesh-topology';
import { DEFAULT_VIEWS, MAX_VIEWS, visibilityScene } from './visibility-audit';

const CHANNEL_IDS: Readonly<Record<CornerChannelName, number>> = {
  uv0: 0,
  uv1: 1,
  uv2: 2,
  uv3: 3,
  uv4: 4,
  uv5: 5,
  uv6: 6,
  uv7: 7,
  color: 8,
};

export interface SeamVisibilityOptions {
  /** UV channel whose islands define the seams (default 'uv0'). */
  readonly channel?: CornerChannelName;
  /** Viewpoints on a Fibonacci sphere around the bounding box (default 96). */
  readonly views?: number;
  /** Roles that block sight (default form and detail). */
  readonly occluders?: readonly PartRole[];
  /** A chain whose hidden share is below this is listed in `exposed` (default 0.5). */
  readonly minHidden?: number;
  /** Atlas size in texels for the `thin` island flag (default 1024). */
  readonly resolution?: number;
}

export interface SeamChain {
  /** Seam edges of the chain (connected through shared vertices, one pair of islands). */
  readonly edges: readonly number[];
  readonly length: number;
  /** Length-weighted share of the chain that no counted viewpoint sees (0 to 1). */
  readonly hidden: number;
  readonly islands: readonly [number, number];
  /** Midpoint of the most exposed edge. */
  readonly worst: Tuple3;
}

export interface SeamIslandScore {
  readonly island: number;
  readonly faces: number;
  /** Seam length bounding the island (meters, edges shared with other islands). */
  readonly border: number;
  readonly hidden: number;
  /** The island is under 6 texels across or 6 or more times longer than wide, as the turret baseline counts. */
  readonly thin: boolean;
}

export interface SeamVisibilityReport {
  readonly views: number;
  readonly seams: number;
  readonly length: number;
  /** Length-weighted share of all seam length that is hidden; 1 when there are no seams. */
  readonly hiddenScore: number;
  readonly visibleLength: number;
  /** Chains by visible length, up to 32. */
  readonly chains: readonly SeamChain[];
  /** Chains whose hidden share is under `minHidden`. */
  readonly exposed: number;
  readonly byIsland: readonly SeamIslandScore[];
}

const MAX_CHAINS = 32;

/**
 * Proxy for how well the UV seams are hidden: for each seam edge (interior edge whose two
 * sides disagree on a corner value of the channel) the share of the viewpoints that face it
 * and cannot see its midpoint. Reads the mesh only; it is not an aesthetic judgment.
 *
 * Stated semantics: a seam no counted viewpoint faces (zero-area or degenerate faces) scores
 * hidden 1; the faces on either side of a seam never occlude it, so on open sheets or thin
 * shells a concave crease reads as visible from viewpoints behind the neighbouring face.
 */
export function measureSeamVisibility(
  mesh: EditMesh,
  options: SeamVisibilityOptions = {},
): Result<SeamVisibilityReport, ModelingError> {
  const channel = options.channel ?? 'uv0';
  const views = options.views ?? DEFAULT_VIEWS;
  if (!Number.isInteger(views) || views < 6 || views > MAX_VIEWS)
    return fail(`views is an integer in [6, ${MAX_VIEWS}]`, { code: 'views', views });
  const minHidden = options.minHidden ?? 0.5;
  if (!(minHidden >= 0 && minHidden <= 1))
    return fail('minHidden is in [0, 1]', { code: 'minHidden', minHidden });
  const resolution = options.resolution ?? 1024;
  if (!(resolution > 0 && Number.isFinite(resolution)))
    return fail('resolution is a positive number', { code: 'resolution', resolution });
  const blocking = options.occluders ?? ['form', 'detail'];
  const unknown = blocking.filter((r) => !PART_ROLES.includes(r));
  if (unknown.length > 0)
    return fail("occluders are 'form', 'detail' or 'tool'", {
      code: 'occluders',
      unknown,
    });

  for (const v of mesh.vertices()) {
    const p = mesh.position(v);
    if (!(Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])))
      return failedPrecondition('every vertex position is finite', {
        code: 'non-finite-position',
        vertex: v,
        position: p,
        hint: 'repair or delete the vertex before measuring seam visibility',
      });
  }

  const srcFaces = mesh.faces();
  const srcEdges: number[] = [];
  for (const e of mesh.edges()) {
    const a = mesh.hVert[e * 2] as number;
    const b = mesh.hVert[e * 2 + 1] as number;
    if (a === NONE || b === NONE || a === b) continue;
    srcEdges.push(e);
  }
  const synced = syncTsToRust(mesh);
  if (!synced.ok) return synced;
  const store = synced.value;
  let compact: RustUvChannelIslandsCompact;
  try {
    const found = rustUvChannelIslandsCompact(store.rustMesh, CHANNEL_IDS[channel]);
    if (!found.ok) return err(kernelErrorToModelingError(found.error));
    if (!found.value.ok) {
      const e = found.value.error;
      if (typeof e.detail.face === 'number') {
        const origFace = srcFaces[e.detail.face];
        if (origFace !== undefined) {
          return err(fullOpErrorToModelingError({ ...e, detail: { ...e.detail, face: origFace } }));
        }
      }
      return err(fullOpErrorToModelingError(e));
    }
    compact = found.value.value;
  } finally {
    store.dispose();
  }

  const faceIsland = new Int32Array(mesh.faceHighWater).fill(NONE);
  for (let i = 0; i < srcFaces.length; i++) {
    faceIsland[srcFaces[i] as number] = compact.faceIsland[i] ?? NONE;
  }

  // Each UV boundary lists both halves of an interior seam. Preserve edge-id order for reductions and tie breaks.
  const seamEdges: number[] = [];
  const { islandCount, islandFaceCounts, islandUvBounds, boundaryHalves } = compact;
  for (let i = 0; i < boundaryHalves.length; i++) {
    const h = boundaryHalves[i] as number;
    if ((h & 1) === 0) {
      const edge = srcEdges[h >> 1];
      if (edge !== undefined && mesh.hFace[edge * 2 + 1] !== NONE) seamEdges.push(edge);
    }
  }
  seamEdges.sort((a, b) => a - b);
  const sample = visibilityScene(mesh, blocking, views);
  const connected = new UnionFind(seamEdges.length);
  const atVertex = new Map<string, number>();
  let total = 0,
    hiddenLength = 0;
  const perIsland = Array.from({ length: islandCount }, () => ({ border: 0, hidden: 0 }));
  const samples = seamEdges.map((edge, ordinal) => {
    const [a, b] = mesh.edgeVertices(edge);
    const pa = mesh.position(a),
      pb = mesh.position(b);
    const mid: Tuple3 = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
    const f0 = mesh.hFace[edge * 2] as number,
      f1 = mesh.hFace[edge * 2 + 1] as number;
    const exposure = { facing: 0, seen: 0 };
    sample(mid, f0, faceNormal(mesh, f0), exposure, undefined, f1, faceNormal(mesh, f1));
    const hidden = exposure.facing === 0 ? 1 : 1 - exposure.seen / exposure.facing;
    const edgeLength = length(sub(pa, pb));
    const x = faceIsland[f0] as number,
      y = faceIsland[f1] as number;
    const pair: [number, number] = x <= y ? [x, y] : [y, x];
    total += edgeLength;
    hiddenLength += edgeLength * hidden;
    for (const island of pair) {
      const cell = perIsland[island] as (typeof perIsland)[number];
      cell.border += edgeLength;
      cell.hidden += edgeLength * hidden;
    }
    for (const v of [a, b]) {
      const key = `${pair[0]}:${pair[1]}:${v}`;
      const other = atVertex.get(key);
      if (other === undefined) atVertex.set(key, ordinal);
      else connected.union(ordinal, other);
    }
    return { edge, mid, length: edgeLength, hidden, pair };
  });
  const groups = new Map<number, typeof samples>();
  for (let i = 0; i < samples.length; i++) {
    const key = connected.find(i),
      sample = samples[i] as (typeof samples)[number];
    const group = groups.get(key);
    if (group) group.push(sample);
    else groups.set(key, [sample]);
  }
  const chains: SeamChain[] = [...groups.values()].map((group) => {
    let len = 0,
      hid = 0,
      worst = group[0] as (typeof samples)[number];
    const edges: number[] = [];
    for (const sample of group) {
      edges.push(sample.edge);
      len += sample.length;
      hid += sample.length * sample.hidden;
      if (sample.hidden < worst.hidden) worst = sample;
    }
    return {
      edges,
      length: len,
      hidden: len === 0 ? 1 : hid / len,
      islands: worst.pair,
      worst: worst.mid,
    };
  });
  chains.sort(
    (a, b) =>
      b.length * (1 - b.hidden) - a.length * (1 - a.hidden) ||
      (a.edges[0] as number) - (b.edges[0] as number),
  );

  const byIsland: SeamIslandScore[] = [];
  for (let i = 0; i < islandCount; i++) {
    const u0 = islandUvBounds[i * 4] as number;
    const v0 = islandUvBounds[i * 4 + 1] as number;
    const u1 = islandUvBounds[i * 4 + 2] as number;
    const v1 = islandUvBounds[i * 4 + 3] as number;
    const w = (u1 - u0) * resolution,
      h = (v1 - v0) * resolution;
    const cell = perIsland[i] as { border: number; hidden: number };
    byIsland.push({
      island: i,
      faces: islandFaceCounts[i] as number,
      border: cell.border,
      hidden: cell.border === 0 ? 1 : cell.hidden / cell.border,
      thin: Math.min(w, h) < 6 || Math.max(w, h) / Math.max(1e-9, Math.min(w, h)) >= 6,
    });
  }
  return ok({
    views,
    seams: seamEdges.length,
    length: total,
    hiddenScore: total === 0 ? 1 : hiddenLength / total,
    visibleLength: total - hiddenLength,
    chains: chains.slice(0, MAX_CHAINS),
    exposed: chains.filter((c) => c.hidden < minHidden).length,
    byIsland,
  });
}
