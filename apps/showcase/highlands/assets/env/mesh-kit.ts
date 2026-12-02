/** Small hard-surface kit: tubes, boxes and tori appended to shared buffers, in metres. */
export type V3 = [number, number, number];

export interface Buffers {
  position: number[];
  normal: number[];
  uv: number[];
  color: number[];
  indices: number[];
}
export const buffers = (): Buffers => ({ position: [], normal: [], uv: [], color: [], indices: [] });
export const section = (b: Buffers, materialSlot: number) => ({
  materialSlot,
  attributes: {
    position: Float32Array.from(b.position),
    normal: Float32Array.from(b.normal),
    uv: Float32Array.from(b.uv),
    color: Float32Array.from(b.color),
  },
  indices: b.indices,
});

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
function push(b: Buffers, p: V3, n: V3): void {
  b.position.push(...p);
  b.normal.push(...n);
  // Real coordinates, not zeros: a constant UV left triplanar materials untextured.
  b.uv.push(p[0] + p[1] * 0.5, p[2] + p[1] * 0.5);
  b.color.push(1, 1, 1, 1);
}

/** A capped tube from `a` to `b` with radius `ra` at `a` and `rb` at `b`. */
export function tube(out: Buffers, a: V3, b: V3, ra: number, rb = ra, sides = 16): void {
  const axis = norm(sub(b, a));
  const helper: V3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(helper, axis));
  const v = cross(axis, u);
  const length = Math.hypot(...sub(b, a));
  const slope = (ra - rb) / (length || 1);
  const base = out.position.length / 3;
  for (let i = 0; i <= sides; i++) {
    const t = (i / sides) * Math.PI * 2;
    const dir: V3 = [
      u[0] * Math.cos(t) + v[0] * Math.sin(t),
      u[1] * Math.cos(t) + v[1] * Math.sin(t),
      u[2] * Math.cos(t) + v[2] * Math.sin(t),
    ];
    const n = norm([dir[0] + axis[0] * slope, dir[1] + axis[1] * slope, dir[2] + axis[2] * slope]);
    push(out, [a[0] + dir[0] * ra, a[1] + dir[1] * ra, a[2] + dir[2] * ra], n);
    push(out, [b[0] + dir[0] * rb, b[1] + dir[1] * rb, b[2] + dir[2] * rb], n);
  }
  for (let i = 0; i < sides; i++) {
    const k = base + i * 2;
    out.indices.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
  }
  for (const [centre, radius, facing] of [
    [a, ra, -1],
    [b, rb, 1],
  ] as const) {
    if (radius <= 0) continue;
    const n: V3 = [axis[0] * facing, axis[1] * facing, axis[2] * facing];
    const c = out.position.length / 3;
    push(out, [centre[0], centre[1], centre[2]], n);
    for (let i = 0; i <= sides; i++) {
      const t = (i / sides) * Math.PI * 2;
      push(
        out,
        [
          centre[0] + (u[0] * Math.cos(t) + v[0] * Math.sin(t)) * radius,
          centre[1] + (u[1] * Math.cos(t) + v[1] * Math.sin(t)) * radius,
          centre[2] + (u[2] * Math.cos(t) + v[2] * Math.sin(t)) * radius,
        ],
        n,
      );
    }
    for (let i = 0; i < sides; i++)
      if (facing > 0) out.indices.push(c, c + 1 + i, c + 2 + i);
      else out.indices.push(c, c + 2 + i, c + 1 + i);
  }
}

/** An axis-aligned box centred at `c` with full size `s`. */
export function box(out: Buffers, c: V3, s: V3): void {
  const h: V3 = [s[0] / 2, s[1] / 2, s[2] / 2];
  const faces: readonly (readonly [V3, V3, V3])[] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = out.position.length / 3;
    for (const [su, sv] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const)
      push(
        out,
        [
          c[0] + (n[0] + u[0] * su + v[0] * sv) * h[0],
          c[1] + (n[1] + u[1] * su + v[1] * sv) * h[1],
          c[2] + (n[2] + u[2] * su + v[2] * sv) * h[2],
        ],
        n,
      );
    out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

/**
 * A torus about the axis `axis` through `c`. `tubeRadius(t)` may vary with the turn
 * t in [0, 1]: a growing radius makes a turbine's spiral (volute) casing.
 */
export function torus(
  out: Buffers,
  c: V3,
  axis: V3,
  ringRadius: number,
  tubeRadius: (t: number) => number,
  ringSegments = 40,
  tubeSegments = 14,
): void {
  const ax = norm(axis);
  const helper: V3 = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(helper, ax));
  const v = cross(ax, u);
  const base = out.position.length / 3;
  for (let i = 0; i <= ringSegments; i++) {
    const t = i / ringSegments;
    const a = t * Math.PI * 2;
    const radial: V3 = [
      u[0] * Math.cos(a) + v[0] * Math.sin(a),
      u[1] * Math.cos(a) + v[1] * Math.sin(a),
      u[2] * Math.cos(a) + v[2] * Math.sin(a),
    ];
    const r = tubeRadius(t);
    for (let j = 0; j <= tubeSegments; j++) {
      const bAngle = (j / tubeSegments) * Math.PI * 2;
      const n: V3 = [
        radial[0] * Math.cos(bAngle) + ax[0] * Math.sin(bAngle),
        radial[1] * Math.cos(bAngle) + ax[1] * Math.sin(bAngle),
        radial[2] * Math.cos(bAngle) + ax[2] * Math.sin(bAngle),
      ];
      push(
        out,
        [
          c[0] + radial[0] * ringRadius + n[0] * r,
          c[1] + radial[1] * ringRadius + n[1] * r,
          c[2] + radial[2] * ringRadius + n[2] * r,
        ],
        n,
      );
    }
  }
  const row = tubeSegments + 1;
  for (let i = 0; i < ringSegments; i++)
    for (let j = 0; j < tubeSegments; j++) {
      const k = base + i * row + j;
      out.indices.push(k, k + row, k + 1, k + 1, k + row, k + row + 1);
    }
}

/** A flat quad a-b-c-d, wound counter-clockwise seen from its front. */
export function quad(out: Buffers, a: V3, b: V3, c: V3, d: V3): void {
  const n = norm(cross(sub(b, a), sub(d, a)));
  const base = out.position.length / 3;
  for (const p of [a, b, c, d]) push(out, p, n);
  out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/**
 * A convex polygon whose front faces `toward`: the winding and the normal are derived, so a
 * caller states which way a face looks instead of getting a point order right. `uvOf` gives
 * a face its own texture coordinates; without it they follow position, for triplanar use.
 */
export function face(
  out: Buffers,
  points: readonly V3[],
  toward: V3,
  uvOf?: (p: V3) => [number, number],
  colour: readonly number[] | ((p: V3) => readonly number[]) = [1, 1, 1, 1],
): void {
  const a = points[0] as V3;
  let n = norm(cross(sub(points[1] as V3, a), sub(points[points.length - 1] as V3, a)));
  let ring = points;
  if (n[0] * toward[0] + n[1] * toward[1] + n[2] * toward[2] < 0) {
    ring = [...points].reverse();
    n = [-n[0], -n[1], -n[2]];
  }
  const base = out.position.length / 3;
  for (const p of ring) {
    out.position.push(...p);
    out.normal.push(...n);
    const uv = uvOf?.(p) ?? [p[0] + p[1] * 0.5, p[2] + p[1] * 0.5];
    out.uv.push(uv[0], uv[1]);
    out.color.push(...(typeof colour === 'function' ? colour(p) : colour));
  }
  for (let i = 1; i + 1 < ring.length; i++) out.indices.push(base, base + i, base + i + 1);
}
