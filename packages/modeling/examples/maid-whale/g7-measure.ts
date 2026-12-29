import { decodeSnapshot, exportMesh } from '@forgeax/engine-modeling/recipes';
import type { ExportOptions, Model } from '@forgeax/engine-modeling/edit';
import type { MeshAsset } from '@forgeax/engine-types';
import { APRON_RECT, emblemOutline, FACE_RECT, faceLayers } from './decals.ts';

type P2 = readonly [number, number];
type Rect = readonly [number, number, number, number];

/** Exported mesh plus its render-triangle -> source-face map (`Model.toMesh`). */
export interface Exported {
  readonly mesh: MeshAsset;
  readonly triangleFace: Int32Array;
}

/** Export with face provenance (an FXEM round trip: history-independent, so the same mesh as `toMesh`). */
export function exportWithFaces(m: Model, options: ExportOptions = {}): Exported {
  const edit = decodeSnapshot(m.snapshot());
  if (!edit.ok) throw edit.error;
  const out = exportMesh(edit.value.compact().mesh, options);
  if (!out.ok) throw out.error;
  return { mesh: out.value.mesh, triangleFace: out.value.sidecar.triangleFace };
}

interface Tri {
  readonly slot: string;
  readonly t: number;
  readonly v: readonly [number, number, number];
}

function triangles(mesh: MeshAsset): Tri[] {
  const out: Tri[] = [];
  const idx = mesh.indices;
  for (const s of mesh.submeshes) {
    if (s.topology !== 'triangle-list') continue;
    const slot = mesh.materialSlots[s.materialSlot]?.slotName ?? 'Default';
    for (let i = s.indexOffset; i + 2 < s.indexOffset + s.indexCount; i += 3) {
      const at = (k: number) => (idx === undefined ? k : (idx[k] as number));
      out.push({ slot, t: i / 3, v: [at(i), at(i + 1), at(i + 2)] });
    }
  }
  return out;
}

const attr = (mesh: MeshAsset, name: string): Float32Array | undefined => {
  const a = (mesh.attributes as unknown as Record<string, unknown>)[name];
  return a instanceof Float32Array ? a : undefined;
};

// Per-face colour

export interface FaceColourReport {
  readonly faces: number;
  readonly slots: Readonly<Record<string, number>>;
  /** Source faces whose triangles sit in more than one slot. */
  readonly mixedSlotFaces: readonly number[];
  /** Source faces whose corners carry different vertex colours (none without a colour attribute). */
  readonly colourVaryingFaces: readonly number[];
  readonly vertexColour: boolean;
  readonly pass: boolean;
}

/** Every source face renders in exactly one slot and with one vertex colour (no gradient in a face). */
export function faceColourCheck({ mesh, triangleFace }: Exported, tolerance = 1e-6): FaceColourReport {
  const color = attr(mesh, 'color');
  const slotOf = new Map<number, string>();
  const colourOf = new Map<number, number[]>();
  const mixed = new Set<number>();
  const varying = new Set<number>();
  for (const tri of triangles(mesh)) {
    const f = triangleFace[tri.t] as number;
    const prev = slotOf.get(f);
    if (prev === undefined) slotOf.set(f, tri.slot);
    else if (prev !== tri.slot) mixed.add(f);
    if (color === undefined) continue;
    for (const v of tri.v) {
      const c = Array.from(color.subarray(v * 4, v * 4 + 4));
      const first = colourOf.get(f);
      if (first === undefined) colourOf.set(f, c);
      else if (c.some((x, k) => Math.abs(x - (first[k] as number)) > tolerance)) varying.add(f);
    }
  }
  const slots: Record<string, number> = {};
  for (const s of slotOf.values()) slots[s] = (slots[s] ?? 0) + 1;
  return {
    faces: slotOf.size,
    slots,
    mixedSlotFaces: [...mixed],
    colourVaryingFaces: [...varying],
    vertexColour: color !== undefined,
    pass: mixed.size === 0 && varying.size === 0,
  };
}

// Decal charts

/** A decal layer footprint in uv1 meters: rings with even-odd fill (outer plus holes). */
export interface Footprint {
  readonly name: string;
  readonly rings: readonly (readonly P2[])[];
}

/** Footprints of every drawn decal layer per slot (face layers mirrored like the sheet draws them). */
export function decalFootprints(): Record<'face' | 'apron-front', Footprint[]> {
  const face: Footprint[] = [];
  for (const l of faceLayers()) {
    face.push({ name: l.name, rings: [l.points] });
    if (l.mirror) face.push({ name: `${l.name}-mirror`, rings: [l.points.map(([x, y]) => [-x, y] as P2)] });
  }
  const { outer, holes } = emblemOutline();
  return { face, 'apron-front': [{ name: 'emblem', rings: [outer, ...holes] }] };
}

/** Sheet rect of each decal slot (uv1 meters). */
export const DECAL_RECTS: Readonly<Record<'face' | 'apron-front', Rect>> = { face: FACE_RECT, 'apron-front': APRON_RECT };

export interface LayerCoverage {
  readonly name: string;
  readonly samples: number;
  readonly uncovered: number;
  /** One uncovered sample point (uv1 meters), if any. */
  readonly at?: P2;
}

export interface DecalChartReport {
  readonly slot: string;
  readonly triangles: number;
  /** Edge-connected triangle groups of the slot (a split chart reports more than one). */
  readonly components: number;
  /** Positions inside the slot carrying two different uv1 values (a seam). */
  readonly seamVertices: number;
  /** Slot triangles whose uv1 winding is reversed or degenerate (a fold of the planar chart). */
  readonly folds: number;
  /** Grid cells of the sheet rect covered by two or more slot triangles (a doubled print). */
  readonly overlapCells: number;
  readonly step: number;
  readonly layers: readonly LayerCoverage[];
  readonly pass: boolean;
}

function inRings(rings: readonly (readonly P2[])[], x: number, y: number): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as P2;
      const [xj, yj] = ring[j] as P2;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/**
 * The uv1 chart of `slot`: seams (same position, different uv1), folds (reversed winding in
 * the chart), overlaps (cells covered twice) and the coverage of each footprint by the slot's
 * triangles, on a `step`-meter grid over the slot's sheet rect.
 */
export function decalChartCheck(ex: Exported, slot: string, rect: Rect, footprints: readonly Footprint[], step = 2.5e-4): DecalChartReport {
  const { mesh } = ex;
  const pos = attr(mesh, 'position') as Float32Array;
  const uv = attr(mesh, 'uv1');
  if (uv === undefined) throw new Error('decalChartCheck: the mesh has no uv1');
  const tris = triangles(mesh).filter((t) => t.slot === slot);
  const key = (v: number) => `${Math.round((pos[v * 3] as number) * 1e6)},${Math.round((pos[v * 3 + 1] as number) * 1e6)},${Math.round((pos[v * 3 + 2] as number) * 1e6)}`;
  // Seams and connectivity by position.
  const uvAt = new Map<string, P2[]>();
  const parent = tris.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i] as number] as number;
    return i;
  };
  const owner = new Map<string, number>();
  tris.forEach((tri, i) => {
    for (const v of tri.v) {
      const k = key(v);
      const u: P2 = [uv[v * 2] as number, uv[v * 2 + 1] as number];
      const list = uvAt.get(k) ?? [];
      if (!list.some((w) => Math.abs(w[0] - u[0]) < 1e-6 && Math.abs(w[1] - u[1]) < 1e-6)) list.push(u);
      uvAt.set(k, list);
    }
    for (let e = 0; e < 3; e++) {
      const a = key(tri.v[e] as number);
      const b = key(tri.v[(e + 1) % 3] as number);
      const edge = a < b ? `${a}|${b}` : `${b}|${a}`;
      const o = owner.get(edge);
      if (o === undefined) owner.set(edge, i);
      else parent[find(o)] = find(i);
    }
  });
  const seamVertices = [...uvAt.values()].filter((l) => l.length > 1).length;
  const components = new Set(tris.map((_, i) => find(i))).size;
  // Folds and coverage on the grid.
  const [x0, y0, x1, y1] = rect;
  const nx = Math.ceil((x1 - x0) / step);
  const ny = Math.ceil((y1 - y0) / step);
  const cover = new Uint8Array(nx * ny);
  let folds = 0;
  for (const tri of tris) {
    const p = tri.v.map((v) => [uv[v * 2] as number, uv[v * 2 + 1] as number] as P2) as [P2, P2, P2];
    const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[2][0] - p[0][0]) * (p[1][1] - p[0][1]);
    if (!(area > 0)) {
      folds++;
      if (area === 0) continue;
    }
    const s = Math.sign(area);
    const ix0 = Math.max(0, Math.floor((Math.min(p[0][0], p[1][0], p[2][0]) - x0) / step));
    const ix1 = Math.min(nx - 1, Math.floor((Math.max(p[0][0], p[1][0], p[2][0]) - x0) / step));
    const iy0 = Math.max(0, Math.floor((Math.min(p[0][1], p[1][1], p[2][1]) - y0) / step));
    const iy1 = Math.min(ny - 1, Math.floor((Math.max(p[0][1], p[1][1], p[2][1]) - y0) / step));
    for (let iy = iy0; iy <= iy1; iy++) {
      const y = y0 + (iy + 0.5) * step;
      for (let ix = ix0; ix <= ix1; ix++) {
        const x = x0 + (ix + 0.5) * step;
        let inside = true;
        for (let e = 0; e < 3 && inside; e++) {
          const a = p[e] as P2;
          const b = p[(e + 1) % 3] as P2;
          // Half-open edge rule so a shared edge counts once.
          const c = s * ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]));
          if (c < 0 || (c === 0 && !(b[1] > a[1] || (b[1] === a[1] && b[0] < a[0])))) inside = false;
        }
        if (inside) cover[iy * nx + ix] = Math.min(255, (cover[iy * nx + ix] as number) + 1);
      }
    }
  }
  let overlapCells = 0;
  for (const c of cover) if (c > 1) overlapCells++;
  const layers = footprints.map((fp): LayerCoverage => {
    let samples = 0;
    let uncovered = 0;
    let at: P2 | undefined;
    const all = fp.rings.flat();
    const span = (k: 0 | 1, lo: number, n: number) => [Math.max(0, Math.floor((Math.min(...all.map((p) => p[k])) - lo) / step)), Math.min(n - 1, Math.floor((Math.max(...all.map((p) => p[k])) - lo) / step))];
    const [jx0, jx1] = span(0, x0, nx) as [number, number];
    const [jy0, jy1] = span(1, y0, ny) as [number, number];
    for (let iy = jy0; iy <= jy1; iy++) {
      for (let ix = jx0; ix <= jx1; ix++) {
        const x = x0 + (ix + 0.5) * step;
        const y = y0 + (iy + 0.5) * step;
        if (!inRings(fp.rings, x, y)) continue;
        samples++;
        if (cover[iy * nx + ix] === 0) {
          uncovered++;
          at ??= [Number(x.toFixed(5)), Number(y.toFixed(5))];
        }
      }
    }
    return { name: fp.name, samples, uncovered, ...(at === undefined ? {} : { at }) };
  });
  const pass = seamVertices === 0 && folds === 0 && overlapCells === 0 && layers.every((l) => l.samples > 0 && l.uncovered === 0);
  return { slot, triangles: tris.length, components, seamVertices, folds, overlapCells, step, layers, pass };
}
