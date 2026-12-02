// The parametric conifer: trunk, branch whorls and needle-spray cards, at two geometric
// levels of detail. LOD0 is built the way a SpeedTree spruce is: a tapered trunk with a
// root flare, whorls of swooping primary branches with per-whorl jitter, secondary sprays
// (alpha cards from the atlas) fanned along each branch, hanging comb sprays under the
// branches, a bare interior near the trunk, dead branches on the trunk below the crown,
// and gaps where single branches or whole whorls are missing. LOD1 replaces each branch's
// sprays with one branch card baked from a LOD0 branch (conifer-impostor.ts).
//
// Shading conventions shared with the bakes:
// - card vertex normals lean toward an ellipsoid round the crown, so a crown shades as one
//   soft volume instead of hundreds of separately lit planes;
// - both windings of every card are emitted with the same vertices, so each side is a
//   front face and keeps the crown normal (no two-sided normal flip);
// - vertex colour carries occlusion (darker toward the trunk and low in the crown) and the
//   variant tint, and multiplies the base colour;
// - tangents are explicit: T is +u across the card, B = cross(N, T) * w runs toward +v.
import { crownAoUv, type Rect, rectUv, SPRAY, type SprayKind, sprayRect, branchRect } from './conifer-atlas.ts';
import { add, clamp01, cross, dot, mix, norm, rng, type Rng, rotate, scale, smoothstep, sub, type V3 } from './conifer-math.ts';
import type { ConiferSpec } from './conifer-species.ts';

export interface Buffers {
  position: number[];
  normal: number[];
  tangent: number[];
  uv: number[];
  color: number[];
  /** UV set 1: the crown occlusion, as a coordinate into the occlusion ramp (crownAoUv). */
  uv1: number[];
  indices: number[];
}
export const buffers = (): Buffers => ({ position: [], normal: [], tangent: [], uv: [], color: [], uv1: [], indices: [] });
export const vertexCount = (b: Buffers): number => b.position.length / 3;

export interface TreeGeometry {
  readonly bark: Buffers;
  readonly needles: Buffers;
  /** Horizontal radius about the base axis that holds every vertex. */
  readonly radius: number;
  readonly height: number;
  readonly base: number;
}

const UP: V3 = [0, 1, 0];
const BARK_REPEAT_V = 1.6;

/** Orthonormal tangent against the normal, and its handedness so that B runs toward `along`. */
function frame(n: V3, t: V3, along: V3): [V3, number] {
  const tt = norm(sub(t, scale(n, dot(n, t))));
  const w = dot(cross(n, tt), along) >= 0 ? 1 : -1;
  return [tt, w];
}

function pushVertex(b: Buffers, p: V3, n: V3, t: V3, w: number, uv: readonly [number, number], c: V3, ao = c[1]): void {
  const [ou, ov] = crownAoUv(ao);
  b.uv1.push(ou, ov);
  b.position.push(p[0], p[1], p[2]);
  b.normal.push(n[0], n[1], n[2]);
  b.tangent.push(t[0], t[1], t[2], w);
  b.uv.push(uv[0], uv[1]);
  b.color.push(c[0], c[1], c[2], 1);
}

/** A tube along a polyline: `sides` faces round, bark UVs in metres. */
export function tube(b: Buffers, pts: readonly V3[], radii: readonly number[], sides: number, color: (i: number) => V3, uRepeat = 1): void {
  const base = vertexCount(b);
  let arc = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i] as V3;
    const along = norm(sub(pts[Math.min(pts.length - 1, i + 1)] as V3, pts[Math.max(0, i - 1)] as V3));
    if (i > 0) arc += Math.hypot(...sub(p, pts[i - 1] as V3));
    const ref: V3 = Math.abs(along[1]) > 0.9 ? [1, 0, 0] : UP;
    const x = norm(cross(ref, along));
    const y = cross(along, x);
    for (let s = 0; s <= sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const n = norm(add(scale(x, Math.cos(a)), scale(y, Math.sin(a))));
      const pos = add(p, scale(n, radii[i] as number));
      const t = norm(add(scale(x, -Math.sin(a)), scale(y, Math.cos(a))));
      const [tt, w] = frame(n, t, along);
      pushVertex(b, pos, n, tt, w, [(s / sides) * uRepeat, arc / BARK_REPEAT_V], color(i));
    }
  }
  for (let i = 0; i < pts.length - 1; i++)
    for (let s = 0; s < sides; s++) {
      const a = base + i * (sides + 1) + s;
      const c = a + sides + 1;
      b.indices.push(a, a + 1, c, a + 1, c + 1, c);
    }
}

export interface Card {
  /** Centre of the card's v = 0 edge. */
  readonly root: V3;
  /** Unit direction of +v at the root. */
  readonly along: V3;
  /** Unit direction of +u. */
  readonly across: V3;
  readonly length: number;
  readonly width: number;
  /** Metres the tip hangs below the straight line (quadratic). */
  readonly droop: number;
  /** Roll of the card about `along` from root to tip, radians. */
  readonly twist: number;
  readonly segments: number;
  readonly rect: Rect;
  /** Fraction of the rect's v the card uses from v = 0 (short cards show the tip-less part). */
  readonly vSpan?: number;
}

/** Emit a card. `shade` gives the vertex normal (from position and face normal) and colour. */
export function card(b: Buffers, k: Card, shade: (p: V3, face: V3, v: number) => { n: V3; c: V3; ao?: number }): void {
  const base = vertexCount(b);
  const down: V3 = [0, -1, 0];
  const span = k.vSpan ?? 1;
  for (let j = 0; j <= k.segments; j++) {
    const v = j / k.segments;
    const centre = add(add(k.root, scale(k.along, k.length * v)), scale(down, k.droop * v * v));
    const dir = norm(add(scale(k.along, k.length), scale(down, 2 * k.droop * v)));
    const a = rotate(k.across, k.along, k.twist * v);
    let face = norm(cross(a, dir));
    for (const side of [-0.5, 0.5]) {
      const p = add(centre, scale(a, k.width * side));
      const { n, c, ao } = shade(p, face, v);
      if (dot(face, n) < 0) face = scale(face, -1);
      const [t, w] = frame(n, a, dir);
      pushVertex(b, p, n, t, w, rectUv(k.rect, side + 0.5, v * span), c, ao ?? Math.max(c[0], c[1], c[2]));
    }
  }
  for (let j = 0; j < k.segments; j++) {
    const a = base + j * 2;
    // Both windings, same vertices: either side is a front face with the crown normal.
    b.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3, a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
}

// ---- the tree -----------------------------------------------------------------------------

export interface LodDetail {
  readonly level: 0 | 1;
  /** Radial segments of the trunk. */
  readonly trunkSides: number;
  readonly branchSides: number;
  /** Branch tubes shorter than this are left out (metres). */
  readonly minTube: number;
  readonly cardSegments: number;
}
export const LOD_DETAIL: readonly LodDetail[] = [
  { level: 0, trunkSides: 12, branchSides: 3, minTube: 0.35, cardSegments: 3 },
  { level: 1, trunkSides: 7, branchSides: 3, minTube: 1.1, cardSegments: 2 },
];

interface Branch {
  readonly pts: V3[];
  readonly radii: number[];
  readonly length: number;
  /** Height in the live crown, 0 at the crown base, 1 at the top; < 0 for dead branches. */
  readonly h: number;
  readonly heading: V3;
  readonly dead: boolean;
  readonly seed: number;
}

/** The tree's skeleton and crown shape, shared by every level of detail. */
export class ConiferModel {
  readonly spec: ConiferSpec;
  readonly height: number;
  readonly crownBaseY: number;
  readonly branches: Branch[] = [];
  readonly leanDir: V3;
  constructor(spec: ConiferSpec) {
    this.spec = spec;
    const r = rng(spec.seed);
    this.height = spec.height * r.range(0.95, 1.05);
    this.crownBaseY = spec.crownBase * this.height;
    const la = r() * Math.PI * 2;
    this.leanDir = [Math.cos(la), 0, Math.sin(la)];
    this.grow(r);
  }

  /** Trunk axis at height y (leaning quadratically toward the top). */
  axis(y: number): V3 {
    const t = clamp01(y / this.height);
    const o = this.spec.lean * t * t;
    return [this.leanDir[0] * o, y, this.leanDir[2] * o];
  }
  trunkRadius(y: number): number {
    const t = clamp01(y / this.height);
    const flare = 1 + 0.75 * Math.exp(-Math.max(0, y) / 0.45);
    return Math.max(0.02, this.spec.trunkRadius * 1.08 * (1 - t) ** 0.85 * flare);
  }
  /** Reach of the live crown at height y. */
  reach(y: number): number {
    const s = this.spec;
    const h = (y - this.crownBaseY) / (this.height - this.crownBaseY);
    if (h < 0 || h > 1) return 0;
    const round = 0.72 + 0.28 * smoothstep(0, 0.12, h);
    return Math.max(0.12, s.crownRadius * (1 - h) ** s.taper * round);
  }
  /** Outward normal of the crown volume at p: an ellipsoid hugging the crown, tilted up. */
  crownNormal(p: V3): V3 {
    const a = this.axis(p[1]);
    const top = this.height;
    const yc = this.crownBaseY + 0.42 * (top - this.crownBaseY);
    const ry = Math.max(2, 0.62 * (top - this.crownBaseY));
    const rx = Math.max(1, this.spec.crownRadius);
    const n: V3 = [(p[0] - a[0]) / (rx * rx), (p[1] - yc) / (ry * ry), (p[2] - a[2]) / (rx * rx)];
    const nn = norm(n);
    // Tilt toward the sky: the shaded side of a crown faces the dim sky, not the ground.
    return norm([nn[0], nn[1] + 0.35, nn[2]]);
  }
  /** Occlusion at p: dark toward the trunk and low in the crown. */
  occlusion(p: V3): number {
    const a = this.axis(p[1]);
    const radial = Math.hypot(p[0] - a[0], p[2] - a[2]);
    const reach = Math.max(0.35, this.reach(p[1]) || this.spec.crownRadius * 0.3);
    const rel = clamp01(radial / reach);
    const h = clamp01((p[1] - this.crownBaseY) / (this.height - this.crownBaseY));
    return mix(0.18, 1, smoothstep(0.1, 1.0, rel) ** 1.4) * mix(0.55, 1, h ** 0.7);
  }

  private grow(r: Rng): void {
    const s = this.spec;
    let phase = r() * Math.PI * 2;
    let seed = s.seed * 31;
    // Dead branches on the bare trunk, then the live whorls up to the leader.
    for (let y = 0.9 + r() * 0.4; y < this.height - 0.35; y += s.whorlSpacing * r.range(0.82, 1.2)) {
      phase += 2.39996 + r.jitter(0.4);
      const live = y >= this.crownBaseY;
      const h = live ? (y - this.crownBaseY) / (this.height - this.crownBaseY) : -1;
      let n = Math.round(r.range(s.branchesPerWhorl[0], s.branchesPerWhorl[1] + 0.99) - 0.49);
      if (!live) n = Math.round(n * s.deadBranches * r.range(0.3, 1.1));
      if (live && r.chance(s.gaps)) n = Math.min(n, 1 + Math.floor(r() * 2));
      // Smaller inter-whorl branches between the main whorls of a spruce.
      const inter = live && s.species === 'spruce' && h < 0.85 ? Math.round(r.range(0, 2.4)) : 0;
      for (let k = 0; k < n + inter; k++) {
        const isInter = k >= n;
        const yy = isInter ? y + s.whorlSpacing * r.range(0.3, 0.7) : y + r.jitter(0.05);
        const theta = isInter ? r() * Math.PI * 2 : phase + (k / n) * Math.PI * 2 + r.jitter(0.38);
        if (live && r.chance(s.missing)) continue;
        seed++;
        const heading: V3 = [Math.cos(theta), 0, Math.sin(theta)];
        if (live) {
          const len = this.reach(yy) * r.range(0.8, 1.12) * (isInter ? 0.6 : 1);
          if (len < 0.15) continue;
          this.branches.push(this.liveBranch(yy, heading, len, h, seed, r));
        } else {
          // Dead: short, thin, drooping, often broken off.
          const len = r.range(0.25, 1.0) * (0.6 + 0.6 * Math.min(1, s.crownRadius / 3)) * (r.chance(0.35) ? 0.35 : 1);
          this.branches.push(this.deadBranch(yy, heading, len, seed, r));
        }
      }
    }
  }

  private liveBranch(y: number, heading: V3, len: number, h: number, seed: number, r: Rng): Branch {
    const s = this.spec;
    const start = add(this.axis(y), scale(heading, this.trunkRadius(y) * 0.8));
    // Pitch from the trunk: low branches leave level or slightly down, top ones reach up.
    const a0 = mix(-0.22, 0.75, h ** 1.2) + r.jitter(0.1);
    const old = 1 - h;
    const sag = s.droop * old * (s.species === 'spruce' ? 1.1 : 0.5);
    const upturn = s.droop * old * (s.species === 'spruce' ? 1.0 : 0.25);
    const steps = 5;
    const pts: V3[] = [start];
    const radii: number[] = [];
    let p = start;
    for (let i = 1; i <= steps; i++) {
      const t = (i - 0.5) / steps;
      const ang = a0 - sag * t + upturn * t * t;
      const dir = norm(add(scale(heading, Math.cos(ang)), scale(UP, Math.sin(ang))));
      p = add(p, scale(dir, len / steps));
      pts.push(p);
    }
    // Spruce branches are slim: 4 to 8 cm across at the trunk.
    const r0 = Math.min(this.trunkRadius(y) * 0.35, 0.012 + 0.009 * len);
    for (let i = 0; i <= steps; i++) radii.push(mix(r0, 0.006, (i / steps) ** 0.8));
    return { pts, radii, length: len, h, heading, dead: false, seed };
  }

  private deadBranch(y: number, heading: V3, len: number, seed: number, r: Rng): Branch {
    const start = add(this.axis(y), scale(heading, this.trunkRadius(y) * 0.7));
    const a0 = r.range(-0.55, -0.05);
    const steps = 3;
    const pts: V3[] = [start];
    let p = start;
    for (let i = 1; i <= steps; i++) {
      const ang = a0 - 0.25 * (i / steps);
      p = add(p, scale(norm(add(scale(heading, Math.cos(ang)), scale(UP, Math.sin(ang)))), len / steps));
      pts.push(p);
    }
    const r0 = Math.min(this.trunkRadius(y) * 0.25, 0.01 + 0.01 * len);
    return { pts, radii: pts.map((_, i) => mix(r0, 0.004, i / steps)), length: len, h: -1, heading, dead: true, seed };
  }

  /** Point and tangent along a branch polyline at t in [0, 1]. */
  static along(b: Branch, t: number): [V3, V3] {
    const n = b.pts.length - 1;
    const f = clamp01(t) * n;
    const i = Math.min(n - 1, Math.floor(f));
    const a = b.pts[i] as V3;
    const c = b.pts[i + 1] as V3;
    const u = f - i;
    return [add(a, scale(sub(c, a), u)), norm(sub(c, a))];
  }

  // ---- geometry ----------------------------------------------------------------------------

  /** Shade for foliage at p: crown-bent normal and occlusion times tint. */
  foliageShade(p: V3, face: V3, extraAo = 1, faceWeight = 0.3): { n: V3; c: V3; ao: number } {
    const cn = this.crownNormal(p);
    const f = dot(face, cn) < 0 ? scale(face, -1) : face;
    const n = norm(add(scale(cn, 1 - faceWeight), scale(f, faceWeight)));
    const ao = this.occlusion(p) * extraAo;
    const t = this.spec.tint;
    // Occlusion goes to the material's occlusion (UV set 1), which also gates the sky light
    // transmitted through the needles; the base colour takes only part of it.
    const k = mix(1, ao, 0.45);
    return { n, c: [t[0] * k, t[1] * k, t[2] * k], ao };
  }

  trunk(b: Buffers, detail: LodDetail): void {
    const pts: V3[] = [];
    const radii: number[] = [];
    const rows = Math.max(6, Math.round(this.height / (detail.level === 0 ? 0.9 : 2.4)));
    for (let i = 0; i <= rows; i++) {
      const y = -0.3 + ((this.height + 0.3) * (i / rows) ** 1.15);
      pts.push(this.axis(Math.min(this.height, y)));
      radii.push(i === rows ? 0.012 : this.trunkRadius(y));
    }
    const ao = (i: number): V3 => {
      const y = (pts[i] as V3)[1];
      // The trunk inside the crown is in deep shade; the bare stem below it is not.
      const inCrown = smoothstep(this.crownBaseY - 1, this.crownBaseY + 2, y);
      const g = mix(0.95, 0.45, inCrown) * (0.75 + 0.25 * smoothstep(0, 1.2, y));
      return [g, g, g];
    };
    tube(b, pts, radii, detail.trunkSides, ao, Math.max(1, Math.round(this.spec.trunkRadius * 7)));
  }

  /** Branch tubes for branches long enough to read at this level. */
  branchTubes(b: Buffers, detail: LodDetail): void {
    for (const br of this.branches) {
      if (br.length < detail.minTube && !(br.dead && detail.level === 0)) continue;
      const pts = detail.level === 0 ? br.pts : [br.pts[0] as V3, br.pts[2] as V3, br.pts[br.pts.length - 1] as V3];
      const radii = detail.level === 0 ? br.radii : [br.radii[0] as number, br.radii[2] as number, br.radii[br.radii.length - 1] as number];
      tube(b, pts, radii, detail.branchSides, (i) => {
        const g = br.dead ? 0.85 : this.occlusion(pts[i] as V3) * 0.9 + 0.1;
        return [g, g, g];
      }, 1);
    }
  }

  /** LOD0 foliage: sprays fanned along each branch, combs under them, the leader on top. */
  sprays(b: Buffers, segments: number): void {
    const s = this.spec;
    const spruce = s.species === 'spruce';
    for (const br of this.branches) {
      const r = rng(br.seed);
      if (br.dead) {
        // A dead twig spray at the end of some dead branches.
        if (br.length > 0.35 && r.chance(0.6)) {
          const [p, dir] = ConiferModel.along(br, 0.45);
          const side = norm(cross(UP, dir));
          card(b, { root: p, along: dir, across: side, length: br.length * 0.75, width: br.length * 0.45, droop: 0.05, twist: r.jitter(0.6), segments: 2, rect: sprayRect(SPRAY('dead')) },
            (pp, face) => {
              const n = norm(add(scale(face, 0.4), [0, 0.8, 0]));
              const g = 0.7 * this.occlusion(pp) + 0.25;
              return { n, c: [g, g, g] };
            });
        }
        continue;
      }
      const sprayLen = 0.62 * s.sprayScale * mix(1, 0.75, br.h);
      // Interior near the trunk is bare twig on old branches; young top branches are full.
      const t0 = Math.min(0.8, mix(0.22, 0.03, br.h) + r.jitter(0.05));
      const step = Math.max(0.025, (sprayLen * 0.17) / br.length);
      const top = br.h > 0.86;
      const pick = (): SprayKind => {
        if (!spruce) return top ? 'fir-tip' : 'fir';
        if (top) return 'tip';
        const x = r();
        return x < 0.4 ? 'spruce-a' : x < 0.75 ? 'spruce-b' : 'spruce-sparse';
      };
      for (let t = t0; t < 0.95; t += step * r.range(0.75, 1.3)) {
        const [p, dir] = ConiferModel.along(br, t);
        const lateral = norm(cross(dir, UP));
        // Secondary branchlets leave the branch to both sides and lean toward its tip; some
        // rise, some hang, and each card rolls on its own axis, so from any side the crown
        // shows needle mass and not plates seen edge-on.
        for (const side of [-1, 1]) {
          if (r.chance(0.1)) continue;
          // Each spray its own shade: older yellower, fresher bluer, a few sun-bleached.
          const g = r.range(0.85, 1.15);
          const hue: V3 = [g * r.range(0.9, 1.15), g, g * r.range(0.85, 1.1)];
          // Some sprays stand off the branch on a short twig: the crown gets depth, not a sheet.
          const off = scale(norm([r.jitter(1), r.range(-0.6, 0.8), r.jitter(1)]), r.range(0, 0.12));
          const splay = side * r.range(0.4, 1.2) * (1 - 0.4 * t);
          const pitch = r.range(-0.35, 0.45);
          const heading = rotate(rotate(dir, UP, splay), lateral, pitch * side);
          const len = sprayLen * mix(1.0, 0.7, t) * r.range(0.75, 1.15);
          const across = rotate(norm(cross(UP, heading)), heading, r.jitter(0.95));
          card(b, {
            root: add(p, off), along: heading, across, length: len, width: len * 0.52,
            droop: len * (spruce ? mix(0.35, 0.12, br.h) : 0.12) * r.range(0.5, 1.3), twist: r.jitter(0.6), segments: len > 0.6 ? segments : 2,
            rect: sprayRect(SPRAY(pick())),
          }, (pp, face) => {
            const sh = this.foliageShade(pp, face, 1);
            return { ...sh, c: [sh.c[0] * hue[0], sh.c[1] * hue[1], sh.c[2] * hue[2]] };
          });
        }
        // Norway spruce: combs of pendulous branchlets hang under the mid and low crown.
        if (spruce && br.h < 0.8 && r.chance(s.comb * 0.6)) {
          const len = sprayLen * mix(1.0, 0.7, t);
          const hang = len * r.range(0.55, 0.95);
          card(b, {
            root: add(p, scale(lateral, r.jitter(0.15))), along: norm([dir[0] * 0.25, -1, dir[2] * 0.25]), across: rotate(dir, UP, r.jitter(0.6)),
            length: hang, width: len * 0.6, droop: 0, twist: r.jitter(0.5), segments: 2, rect: sprayRect(SPRAY('comb')),
          }, (pp, face) => this.foliageShade(pp, face, 0.85, 0.15));
        }
      }
      // The branch tip: a spray straight out along the branch.
      const [tipP, tipDir] = ConiferModel.along(br, 0.88);
      const tipLen = sprayLen * 0.9;
      card(b, {
        root: tipP, along: norm(add(tipDir, [0, 0.15, 0])), across: rotate(norm(cross(UP, tipDir)), tipDir, r.jitter(0.3)), length: tipLen, width: tipLen * 0.5,
        droop: tipLen * 0.12, twist: r.jitter(0.4), segments, rect: sprayRect(SPRAY(pick())),
      }, (pp, face) => this.foliageShade(pp, face, 1));
    }
    this.leader(b, segments);
  }

  /** The leader: two crossed upright tip cards above the last whorl. */
  leader(b: Buffers, segments: number): void {
    const tile = this.spec.species === 'spruce' ? 'tip' : 'fir-tip';
    const root = this.axis(this.height - 1.4);
    const top = this.axis(this.height);
    const up = norm(sub(top, root));
    for (let k = 0; k < 2; k++) {
      const a = (k * Math.PI) / 2 + 0.4;
      card(b, {
        root, along: up, across: [Math.cos(a), 0, Math.sin(a)], length: 1.55, width: 0.55, droop: 0, twist: 0, segments, rect: sprayRect(SPRAY(tile)),
      }, (pp, face) => this.foliageShade(pp, face, 1, 0.1));
    }
  }

  /** LOD1 foliage: one baked branch card per branch, plus a crossed or hanging card. */
  branchCards(b: Buffers, segments: number): void {
    const s = this.spec;
    const spruce = s.species === 'spruce';
    const rect = branchRect(spruce ? 0 : 1);
    for (const br of this.branches) {
      if (br.dead) continue;
      const r = rng(br.seed + 7);
      const [p0] = ConiferModel.along(br, 0);
      const [pm, dm] = ConiferModel.along(br, 0.5);
      const [p1] = ConiferModel.along(br, 1);
      const chord = norm(sub(p1, p0));
      const sagNow = Math.max(0, dot(sub(add(p0, scale(sub(p1, p0), 0.5)), pm), [0, 1, 0]));
      const len = br.length * 1.08;
      const across = rotate(norm(cross(UP, chord)), chord, r.jitter(0.25));
      card(b, { root: p0, along: chord, across, length: len, width: len * 0.5 * 1.05, droop: sagNow * 2, twist: r.jitter(0.3), segments, rect },
        (pp, face) => this.foliageShade(pp, face, 1, 0.35));
      // A second, steeply rolled card gives the branch body from the side.
      if (br.length > 0.9)
        card(b, { root: p0, along: chord, across: rotate(across, chord, spruce ? 1.15 : 0.9), length: len * 0.95, width: len * 0.42, droop: sagNow * 2, twist: 0, segments, rect },
          (pp, face) => this.foliageShade(pp, face, 0.85, 0.2));
      void dm;
    }
    this.leader(b, segments);
  }
}

/** Build both geometric levels of one variant. */
export function buildTree(spec: ConiferSpec, level: 0 | 1): TreeGeometry {
  const model = new ConiferModel(spec);
  const detail = LOD_DETAIL[level] as LodDetail;
  const bark = buffers();
  const needles = buffers();
  model.trunk(bark, detail);
  model.branchTubes(bark, detail);
  if (level === 0) model.sprays(needles, detail.cardSegments);
  else model.branchCards(needles, detail.cardSegments);
  let radius = 0;
  for (const p of [bark.position, needles.position])
    for (let i = 0; i < p.length; i += 3) radius = Math.max(radius, Math.hypot(p[i] as number, p[i + 2] as number));
  return { bark, needles, radius, height: model.height, base: -0.3 };
}

/**
 * The reference branch the LOD1 branch cards are baked from: a live mid-crown branch of
 * `length` metres along +X from the origin, flat, with its LOD0 sprays and combs.
 */
export function referenceBranch(spec: ConiferSpec, length: number): { needles: Buffers; bark: Buffers } {
  const flat: ConiferSpec = { ...spec, droop: 0, missing: 0, gaps: 0, deadBranches: 0, lean: 0, crownBase: 0, crownRadius: length, tint: [1, 1, 1] };
  const model = new ConiferModel(flat);
  const pts: V3[] = [];
  for (let i = 0; i <= 5; i++) pts.push([(length * i) / 5, 0, 0]);
  const br: Branch = { pts, radii: pts.map((_, i) => mix(0.04, 0.006, i / 5)), length, h: 0.3, heading: [1, 0, 0], dead: false, seed: spec.seed * 7 + 3 };
  (model.branches as Branch[]).length = 0;
  (model.branches as Branch[]).push(br);
  const b = buffers();
  // Its own shading: normals up, occlusion only from the distance to the trunk.
  const shade = model.foliageShade.bind(model);
  model.foliageShade = (p: V3, face: V3) => {
    void shade;
    const f = face[1] < 0 ? scale(face, -1) : face;
    const n = norm(add(scale(f, 0.4), [0, 0.6, 0]));
    const g = mix(0.55, 1, smoothstep(0, 0.6, p[0] / length));
    return { n, c: [g, g, g], ao: g };
  };
  // Draw the branch's sprays without the leader.
  model.leader = () => {};
  model.sprays(b, 3);
  const bark = buffers();
  tube(bark, pts, br.radii, 4, () => [0.8, 0.8, 0.8], 1);
  return { needles: b, bark };
}
