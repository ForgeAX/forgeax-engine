import { dot, length, normalize, sub, type Tuple3 } from '../geom';
import { type EditMesh, FACE_FLOAT } from '../mesh';
import type { BakeCage, BakeDirection, BakeJobParams } from './job';

/**
 * Shared bake cage constants, direction-field interpolation (used by WebGPU rasterizer
 * and analytic verifier), and floater-face helper. Cage resolution, steep-wall estimation,
 * and hovering stray analysis live in the Rust kernel (`bake/full_cage.rs`).
 */

export interface FaceGroups {
  readonly ids: readonly string[];
  /** Per FXEM face id: group index, NONE for dead faces. */
  readonly face: Int32Array;
}

/** Floater faces of a detail: the floater tag's faces and floating detail shells. */
export function floaterFaces(mesh: EditMesh, tag: string | undefined): Uint8Array {
  const out = new Uint8Array(mesh.faceHighWater);
  const t = tag === undefined ? -1 : mesh.tagNames.indexOf(tag);
  for (const f of mesh.faces()) {
    const floating = ((mesh.fFlags[f] as number) & FACE_FLOAT) !== 0;
    if (floating || (t >= 0 && mesh.hasTag(f, t))) out[f] = 1;
  }
  return out;
}

export interface BaseTriangles {
  readonly position: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  /** Per triangle: group index. */
  readonly group: Int32Array;
  readonly averaged: Float64Array;
  readonly shading: Float64Array;
  readonly face: Float64Array;
  /** Per triangle: its face carries the group's `{ face: tag }` direction tag. */
  readonly tagged: Uint8Array;
}

/**
 * Hard-edge distance lookup grid populated from Rust-computed hard-edge segments
 * (consumed by WebGPU correspondence and analytic verification for `{ blend }` directions).
 */
export class HardEdges {
  private readonly cells = new Map<string, number[]>();
  private readonly segments: Float64Array;
  readonly radius: number;

  constructor(segments: Float64Array, radius: number) {
    this.segments = segments;
    this.radius = radius;
    const n = segments.length / 6;
    for (let s = 0; s < n; s++) {
      const o = s * 6;
      const a0 = segments[o] as number;
      const a1 = segments[o + 1] as number;
      const a2 = segments[o + 2] as number;
      const b0 = segments[o + 3] as number;
      const b1 = segments[o + 4] as number;
      const b2 = segments[o + 5] as number;
      const lo = this.cell([Math.min(a0, b0), Math.min(a1, b1), Math.min(a2, b2)]);
      const hi = this.cell([Math.max(a0, b0), Math.max(a1, b1), Math.max(a2, b2)]);
      for (let x = lo[0]; x <= hi[0]; x++) {
        for (let y = lo[1]; y <= hi[1]; y++) {
          for (let z = lo[2]; z <= hi[2]; z++) {
            const key = `${x},${y},${z}`;
            const list = this.cells.get(key);
            if (list === undefined) this.cells.set(key, [s]);
            else list.push(s);
          }
        }
      }
    }
  }

  private cell(p: readonly number[]): [number, number, number] {
    return [
      Math.floor((p[0] as number) / this.radius),
      Math.floor((p[1] as number) / this.radius),
      Math.floor((p[2] as number) / this.radius),
    ];
  }

  get count(): number {
    return this.segments.length / 6;
  }

  /** Distance from p to the nearest hard edge, capped at `radius`. */
  distance(p: Tuple3): number {
    const [cx, cy, cz] = this.cell(p);
    let best = this.radius;
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (let z = cz - 1; z <= cz + 1; z++) {
          for (const s of this.cells.get(`${x},${y},${z}`) ?? []) {
            const o = s * 6;
            const a: Tuple3 = [
              this.segments[o] as number,
              this.segments[o + 1] as number,
              this.segments[o + 2] as number,
            ];
            const d = sub(
              [
                this.segments[o + 3] as number,
                this.segments[o + 4] as number,
                this.segments[o + 5] as number,
              ],
              a,
            );
            const ap = sub(p, a);
            const dd = dot(d, d);
            const u = dd > 0 ? Math.max(0, Math.min(1, dot(ap, d) / dd)) : 0;
            const q = sub(ap, [d[0] * u, d[1] * u, d[2] * u]);
            best = Math.min(best, length(q));
          }
        }
      }
    }
    return best;
  }
}

export function rayDirection(
  base: BaseTriangles,
  t: number,
  w: readonly number[],
  direction: BakeDirection,
  p: Tuple3,
  hard: HardEdges | undefined,
): Tuple3 {
  const lerp = (a: Float64Array): Tuple3 => {
    const out: Tuple3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      for (let c = 0; c < 3; c++)
        out[c] = (out[c] as number) + (w[k] as number) * (a[t * 9 + k * 3 + c] as number);
    }
    return normalize(out);
  };
  const face: Tuple3 = [
    base.face[t * 3] as number,
    base.face[t * 3 + 1] as number,
    base.face[t * 3 + 2] as number,
  ];
  if (direction === 'averaged') return lerp(base.averaged);
  if (direction === 'shading') return lerp(base.shading);
  if (direction === 'face') return face;
  if ('face' in direction) return base.tagged[t] === 1 ? face : lerp(base.averaged);
  const averaged = lerp(base.averaged);
  const s = Math.min(1, (hard as HardEdges).distance(p) / direction.blend);
  const k = s * s * (3 - 2 * s);
  return normalize([
    averaged[0] * (1 - k) + face[0] * k,
    averaged[1] * (1 - k) + face[1] * k,
    averaged[2] * (1 - k) + face[2] * k,
  ]);
}

/** Smallest cosine between a corresponding detail triangle and the ray direction. */
export const FACING_MIN = 0.1;

export function averagedPart(
  base: BaseTriangles,
  t: number,
  direction: BakeDirection,
  p: Tuple3,
  hard: HardEdges | undefined,
): boolean {
  if (direction === 'averaged') return true;
  if (direction === 'shading' || direction === 'face') return false;
  if ('face' in direction) return base.tagged[t] !== 1;
  return (hard as HardEdges).distance(p) < direction.blend;
}

/** Margin of the automatic cage over the largest measured deviation. */
export const CAGE_MARGIN = 1.05;
/** Smallest automatic offset and depth as a fraction of the group diagonal. */
export const CAGE_FLOOR = 1e-3;
/** Largest automatic offset or depth as a fraction of the group diagonal before it is an error. */
export const CAGE_LIMIT = 0.2;
/** Cosine below which a detail wall stands too close to the ray to be seen (75 degrees off the ray). */
export const STEEP_COS = 0.2588190451025207;

function settingsOf(params: BakeJobParams, id: string) {
  const settings = params.groups;
  return settings !== undefined && Object.hasOwn(settings, id) ? settings[id] : undefined;
}

export function cageOf(params: BakeJobParams, id: string): BakeCage {
  const own = settingsOf(params, id)?.cage;
  return {
    offset: own?.offset ?? params.cage.offset,
    maxRay: own?.maxRay ?? params.cage.maxRay,
  };
}

export function directionOf(params: BakeJobParams, id: string): BakeDirection {
  return settingsOf(params, id)?.direction ?? params.direction;
}
