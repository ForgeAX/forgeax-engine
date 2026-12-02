// Build-time bakes from LOD0 geometry into the foliage atlas, with a small CPU rasterizer:
// - branch tiles: a reference branch seen from above, the texture of the LOD1 branch cards;
// - impostor views: the whole LOD0 tree seen from eight azimuths, the texture of the far
//   level (four crossed planes, each side showing its own view).
//
// Each sample keeps what the material needs to light it like the geometry it replaces:
// the alpha-tested coverage, the albedo times the vertex occlusion and tint, the normal
// (the crown-bent vertex normal perturbed by the needle normal map) re-expressed in the
// card's tangent frame, and occlusion, roughness and transmission from the atlas.
import { AO_SIZE, ATLAS, type AtlasMaps, type BarkMaps, crownAoFromUv, type Rect, TileCanvas } from './conifer-atlas.ts';
import { cross, dot, norm, type V3 } from './conifer-math.ts';
import { type Buffers, buffers, vertexCount } from './conifer-tree.ts';

/** An orthographic view: image right, image up, toward the viewer; and the extents imaged. */
export interface BakeView {
  readonly right: V3;
  readonly up: V3;
  readonly toward: V3;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

export interface BakeSource {
  readonly needles: Buffers;
  readonly bark: Buffers;
}

const unique = new WeakMap<Buffers, Uint32Array>();
/** Cards carry both windings of each triangle; the bakes rasterize each triangle once. */
function uniqueTriangles(b: Buffers): Uint32Array {
  const hit = unique.get(b);
  if (hit !== undefined) return hit;
  const seen = new Set<string>();
  const out: number[] = [];
  for (let k = 0; k < b.indices.length; k += 3) {
    const t = [b.indices[k] as number, b.indices[k + 1] as number, b.indices[k + 2] as number];
    const key = [...t].sort((x, y) => x - y).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(...t);
  }
  const arr = Uint32Array.from(out);
  unique.set(b, arr);
  return arr;
}

function rasterize(
  c: TileCanvas, view: BakeView, b: Buffers,
  sample: (uv: [number, number], n: V3, t: V3, w: number, col: V3, crownAo: number) => { color: V3; n: V3; ormt: [number, number, number, number] } | undefined,
): void {
  const W = c.w, H = c.h;
  const n = vertexCount(b);
  const sx = new Float32Array(n), sy = new Float32Array(n), sz = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p: V3 = [b.position[i * 3] as number, b.position[i * 3 + 1] as number, b.position[i * 3 + 2] as number];
    sx[i] = ((dot(p, view.right) - view.x0) / (view.x1 - view.x0)) * W;
    sy[i] = (1 - (dot(p, view.up) - view.y0) / (view.y1 - view.y0)) * H;
    sz[i] = dot(p, view.toward);
  }
  const vDir: V3 = [-view.up[0], -view.up[1], -view.up[2]];
  const idx = uniqueTriangles(b);
  for (let k = 0; k < idx.length; k += 3) {
    const a = idx[k] as number, bb = idx[k + 1] as number, cc = idx[k + 2] as number;
    const ax = sx[a] as number, ay = sy[a] as number, bx = sx[bb] as number, by = sy[bb] as number, cx = sx[cc] as number, cy = sy[cc] as number;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-9) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = minY; y <= maxY; y++)
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * (sz[a] as number) + w1 * (sz[bb] as number) + w2 * (sz[cc] as number);
        const s = y * W + x;
        if (z <= (c.depth[s] as number)) continue;
        const lerp = (arr: number[], stride: number, o: number) =>
          w0 * (arr[a * stride + o] as number) + w1 * (arr[bb * stride + o] as number) + w2 * (arr[cc * stride + o] as number);
        const uv: [number, number] = [lerp(b.uv, 2, 0), lerp(b.uv, 2, 1)];
        const nn = norm([lerp(b.normal, 3, 0), lerp(b.normal, 3, 1), lerp(b.normal, 3, 2)]);
        const tt = norm([lerp(b.tangent, 4, 0), lerp(b.tangent, 4, 1), lerp(b.tangent, 4, 2)]);
        const tw = (b.tangent[a * 4 + 3] as number) >= 0 ? 1 : -1;
        const col: V3 = [lerp(b.color, 4, 0), lerp(b.color, 4, 1), lerp(b.color, 4, 2)];
        const out = sample(uv, nn, tt, tw, col, crownAoFromUv(lerp(b.uv1, 2, 0)));
        if (out === undefined) continue;
        c.depth[s] = z;
        c.color.set(out.color, s * 3);
        // Into the card frame: T = image right, B = image down (+v), N = toward the viewer.
        const cn = norm([dot(out.n, view.right), dot(out.n, vDir), dot(out.n, view.toward)]);
        c.nrm.set(cn, s * 3);
        c.ormt.set(out.ormt, s * 4);
      }
  }
}

/** Bake `src` as seen in `view` into `rect` of the atlas maps. */
export function bakeView(maps: AtlasMaps, bark: BarkMaps, src: BakeSource, view: BakeView, rect: Rect, ss = 2): void {
  const c = new TileCanvas(rect, ss);
  rasterize(c, view, src.bark, (uv, n, _t, _w, col, ao) => {
    void uv;
    return { color: [bark.mean[0] * col[0], bark.mean[1] * col[1], bark.mean[2] * col[2]], n, ormt: [ao, 0.9, 0, 0] };
  });
  rasterize(c, view, src.needles, (uv, n, t, w, col, ao) => {
    const i = maps.index(uv[0], uv[1]);
    if ((maps.albedo[i + 3] as number) < 0.5) return undefined;
    const b = cross(n, t);
    const tx = maps.normal[i] as number, ty = maps.normal[i + 1] as number, tz = maps.normal[i + 2] as number;
    const wn = norm([
      t[0] * tx + b[0] * w * ty + n[0] * tz,
      t[1] * tx + b[1] * w * ty + n[1] * tz,
      t[2] * tx + b[2] * w * ty + n[2] * tz,
    ]);
    return {
      color: [(maps.albedo[i] as number) * col[0], (maps.albedo[i + 1] as number) * col[1], (maps.albedo[i + 2] as number) * col[2]],
      n: wn,
      ormt: [(maps.ormt[i] as number) * ao, maps.ormt[i + 1] as number, maps.ormt[i + 2] as number, maps.ormt[i + 3] as number],
    };
  });
  c.resolve(maps, rect);
  // The resolved occlusion (crown times needle) into the half-resolution occlusion map.
  const k = ATLAS / AO_SIZE;
  for (let y = rect.y / k; y < (rect.y + rect.h) / k; y++)
    for (let x = rect.x / k; x < (rect.x + rect.w) / k; x++) {
      let s = 0;
      for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += maps.ormt[((y * k + j) * ATLAS + x * k + i) * 4] as number;
      maps.ao[y * AO_SIZE + x] = s / (k * k);
    }
}

/** The eight impostor azimuths: view k looks from (cos, 0, sin) of k * 45 degrees. */
export function impostorView(view: number, radius: number, base: number, height: number): BakeView {
  const a = (view * Math.PI) / 4;
  const toward: V3 = [Math.cos(a), 0, Math.sin(a)];
  const up: V3 = [0, 1, 0];
  const right = norm(cross([-toward[0], 0, -toward[2]], up));
  return { right, up, toward, x0: -radius, x1: radius, y0: base, y1: height };
}

/** The branch-tile view: the reference branch (along +X) from above, base at the top of the tile. */
export function branchView(length: number): BakeView {
  const toward: V3 = [0, 1, 0];
  const up: V3 = [-1, 0, 0];
  const right = norm(cross([0, -1, 0], up));
  return { right, up, toward, x0: -length * 0.25, x1: length * 0.25, y0: -length, y1: 0 };
}

/**
 * The far level: four planes through the trunk axis at 45 degree steps, each side mapped to
 * its own baked view (front: view k, back: view k + 4), and a three-sided stub of trunk so
 * the bark section keeps the LOD chain's two submeshes.
 */
export function impostorMesh(
  variant: number, radius: number, base: number, height: number, uv: (variant: number, view: number, u: number, v: number) => [number, number],
): { needles: Buffers; bark: Buffers } {
  const needles = buffers();
  for (let k = 0; k < 4; k++) {
    for (const view of [k, k + 4]) {
      const v = impostorView(view, radius, base, height);
      const vDir: V3 = [0, -1, 0];
      const b0 = vertexCount(needles);
      const w = dot(cross(v.toward, v.right), vDir) >= 0 ? 1 : -1;
      for (const [su, sv] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
        const x = radius * (su * 2 - 1);
        const y = height - (height - base) * sv;
        needles.position.push(v.right[0] * x, y, v.right[2] * x);
        needles.normal.push(...v.toward);
        needles.tangent.push(v.right[0], v.right[1], v.right[2], w);
        needles.uv.push(...uv(variant, view, su, sv));
        needles.color.push(1, 1, 1, 1);
        // The occlusion map shares the atlas's normalized coordinates in the impostor region.
        needles.uv1.push(...uv(variant, view, su, sv));
      }
      // Front faces toward the viewer of this view (counter-clockwise seen from `toward`).
      const p = (i: number): V3 => [needles.position[(b0 + i) * 3] as number, needles.position[(b0 + i) * 3 + 1] as number, needles.position[(b0 + i) * 3 + 2] as number];
      const e1 = p(1).map((c, i) => c - (p(0)[i] as number)) as V3;
      const e2 = p(2).map((c, i) => c - (p(0)[i] as number)) as V3;
      const ccw = dot(cross(e1, e2), v.toward) > 0;
      if (ccw) needles.indices.push(b0, b0 + 1, b0 + 2, b0 + 1, b0 + 3, b0 + 2);
      else needles.indices.push(b0, b0 + 2, b0 + 1, b0 + 1, b0 + 2, b0 + 3);
    }
  }
  return { needles, bark: buffers() };
}
