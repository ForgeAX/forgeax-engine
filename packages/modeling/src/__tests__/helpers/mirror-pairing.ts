import { type EditMesh, FACE_MIRRORED, NONE } from '../../mesh';

export type MirrorAxis = 0 | 1 | 2;

export interface MirrorPairs {
  readonly partner: ReadonlyMap<number, { readonly face: number; readonly axis: MirrorAxis }>;
  readonly unpaired: readonly number[];
  readonly asymmetric: readonly number[];
  image(axis: MirrorAxis, vertex: number): number | undefined;
  edgeImage(half: number): number | undefined;
}

const AXES: readonly MirrorAxis[] = [0, 1, 2];

function buildUnflaggedBuckets(
  mesh: EditMesh,
  faces: readonly number[],
  flagged: (f: number) => boolean,
  cellOf: (x: number) => number,
): Map<string, number[]> {
  const buckets = new Map<string, number[]>();
  const seen = new Set<number>();
  for (const f of faces) {
    if (flagged(f)) continue;
    for (const v of mesh.faceVertices(f)) {
      if (seen.has(v)) continue;
      seen.add(v);
      const key = `${cellOf(mesh.pos[v * 3] as number)},${cellOf(mesh.pos[v * 3 + 1] as number)},${cellOf(mesh.pos[v * 3 + 2] as number)}`;
      const list = buckets.get(key);
      if (list === undefined) buckets.set(key, [v]);
      else list.push(v);
    }
  }
  return buckets;
}

function findNearestBucketImage(
  mesh: EditMesh,
  buckets: ReadonlyMap<string, readonly number[]>,
  cellOf: (x: number) => number,
  tolerance: number,
  axis: MirrorAxis,
  vertex: number,
): number | undefined {
  const p = [
    mesh.pos[vertex * 3] as number,
    mesh.pos[vertex * 3 + 1] as number,
    mesh.pos[vertex * 3 + 2] as number,
  ];
  p[axis] = -(p[axis] as number);
  const [cx, cy, cz] = p.map(cellOf) as [number, number, number];
  let best: number | undefined;
  let bestDistance = Infinity;
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      for (let k = -1; k <= 1; k++) {
        for (const v of buckets.get(`${cx + i},${cy + j},${cz + k}`) ?? []) {
          const d = Math.max(
            Math.abs((mesh.pos[v * 3] as number) - (p[0] as number)),
            Math.abs((mesh.pos[v * 3 + 1] as number) - (p[1] as number)),
            Math.abs((mesh.pos[v * 3 + 2] as number) - (p[2] as number)),
          );
          if (
            d <= tolerance &&
            (d < bestDistance || (d === bestDistance && v < (best as number)))
          ) {
            best = v;
            bestDistance = d;
          }
        }
      }
    }
  }
  return best;
}

function findReflectedFace(
  mesh: EditMesh,
  f: number,
  inSet: ReadonlySet<number>,
  flagged: (face: number) => boolean,
  image: (axis: MirrorAxis, v: number) => number | undefined,
): { face: number; axis: MirrorAxis } | undefined {
  const loop = mesh.faceVertices(f);
  for (const axis of AXES) {
    const images = loop.map((v) => image(axis, v));
    if (images.some((v) => v === undefined)) continue;
    for (let i = 0; i < loop.length; i++) {
      const half = mesh.findHalf(images[(i + 1) % loop.length] as number, images[i] as number);
      if (half === NONE) continue;
      const g = mesh.hFace[half] as number;
      if (g === NONE || g === f || !inSet.has(g) || flagged(g)) continue;
      const members = new Set(mesh.faceVertices(g));
      if (members.size === loop.length && images.every((v) => members.has(v as number))) {
        return { face: g, axis };
      }
    }
  }
  return undefined;
}

export function mirrorPairs(
  mesh: EditMesh,
  faces: readonly number[],
  tolerance: number,
): MirrorPairs {
  const inSet = new Set(faces);
  const flagged = (f: number) => ((mesh.fFlags[f] as number) & FACE_MIRRORED) !== 0;
  const copies = faces.filter(flagged).sort((a, b) => a - b);
  const partner = new Map<number, { face: number; axis: MirrorAxis }>();
  const unpaired: number[] = [];
  const asymmetric: number[] = [];
  if (copies.length === 0) {
    return { partner, unpaired, asymmetric, image: () => undefined, edgeImage: () => undefined };
  }
  const cell = 2 * Math.max(tolerance, 1e-12);
  const cellOf = (x: number) => Math.floor(x / cell);
  const buckets = buildUnflaggedBuckets(mesh, faces, flagged, cellOf);
  const memo: Map<number, number | undefined>[] = AXES.map(() => new Map());
  const image = (axis: MirrorAxis, vertex: number): number | undefined => {
    const cache = memo[axis] as Map<number, number | undefined>;
    if (cache.has(vertex)) return cache.get(vertex);
    const best = findNearestBucketImage(mesh, buckets, cellOf, tolerance, axis, vertex);
    cache.set(vertex, best);
    return best;
  };
  const sameTags = (f: number, g: number) => {
    for (let w = 0; w < mesh.tagWords; w++) {
      if (mesh.fTags[f * mesh.tagWords + w] !== mesh.fTags[g * mesh.tagWords + w]) return false;
    }
    return true;
  };
  for (const f of copies) {
    const found = findReflectedFace(mesh, f, inSet, flagged, image);
    if (found === undefined) unpaired.push(f);
    else {
      partner.set(f, found);
      if (mesh.fMaterial[f] !== mesh.fMaterial[found.face] || !sameTags(f, found.face)) {
        asymmetric.push(f);
      }
    }
  }
  const edgeImage = (half: number): number | undefined => {
    const pair = partner.get(mesh.hFace[half] as number);
    if (pair === undefined) return undefined;
    const a = image(pair.axis, mesh.hVert[half] as number);
    const b = image(pair.axis, mesh.hVert[mesh.hNext[half] as number] as number);
    if (a === undefined || b === undefined) return undefined;
    const twin = mesh.findHalf(b, a);
    return twin === NONE ? undefined : twin >> 1;
  };
  return { partner, unpaired, asymmetric, image, edgeImage };
}
