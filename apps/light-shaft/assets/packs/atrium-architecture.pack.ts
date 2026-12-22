import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from '../shared/asset-refs.ts';
import { add, cross, lerp, mesh, mul, polar, sub, Surface, unit, up, type V, white } from '../shared/mesh.ts';
import { clamp, fract, hash, mulberry32, smooth, tau, value2 } from '../shared/prng.ts';
import { type Assets, surface } from '../shared/surfaces.ts';

const id = PACKAGE_IDS.atriumArchitecture;

function beam(s: Surface, a: V, b: V, width: number, height: number, tint = white, bevel = 0.035) {
  const dir = unit(sub(b, a)),
    tall = Math.abs(dir[1]) > 0.9;
  const x = tall ? unit(cross(dir, [0, 0, 1])) : unit(cross(up, dir)),
    y = cross(dir, x);
  const w = width / 2,
    h = height / 2,
    c = Math.min(w * 0.41, h * 0.41, bevel);
  const rim = [
    [-w + c, -h],
    [w - c, -h],
    [w, -h + c],
    [w, h - c],
    [w - c, h],
    [-w + c, h],
    [-w, h - c],
    [-w, -h + c],
  ].map(([u, v]) => add(mul(x, u), mul(y, v)));
  const length = Math.hypot(...sub(b, a)) / 5.4;
  let offset = 0.06;
  for (let i = 0; i < 8; i++) {
    const p = rim[i]!,
      q = rim[(i + 1) % 8]!,
      span = Math.hypot(...sub(q, p)) / 14;
    const axis = sub(q, p),
      n = cross(axis, dir);
    s.grid(1, 1, (u, v) =>
      s.vertex(
        add(v ? b : a, u ? q : p),
        n,
        tall ? axis : dir,
        tall ? dir : axis,
        tall ? offset + u * span : 0.06 + fract(v * length) * 0.36,
        tall ? v * length : offset + u * span,
        tint,
      ),
    );
    offset += span;
  }
  for (const end of [0, 1]) {
    const start = s.position.length / 3;
    for (const p of rim)
      s.vertex(
        add(end ? b : a, p),
        mul(dir, end ? 1 : -1),
        x,
        y,
        0.18 + (p[0] * x[0] + p[1] * x[1] + p[2] * x[2]) / 16,
        (p[0] * y[0] + p[1] * y[1] + p[2] * y[2]) / 6,
        tint,
      );
    for (let i = 1; i < 7; i++) {
      if (end) s.indices.push(start, start + i, start + i + 1);
      else s.indices.push(start, start + i + 1, start + i);
    }
  }
}

function wallSlab(
  s: Surface,
  [x0, y0, z0]: V,
  [x1, y1, z1]: V,
  tintBot: V,
  tintTop: V,
  uRange: [number, number],
  vRange: [number, number],
) {
  const faces: [V, V, V, V, V][] = [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],
    [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
    [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]],
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
    [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]],
  ];
  for (const [a, b, c, d, n] of faces) {
    const uAxis = sub(b, a),
      vAxis = sub(d, a);
    s.grid(1, 2, (i, j) => {
      const vt = j / 2;
      const pos = lerp(i ? b : a, i ? c : d, vt);
      const tint = Math.abs(n[1]) > 0.5 ? (n[1] > 0 ? tintTop : tintBot) : lerp(tintBot, tintTop, vt);
      const u = uRange[0] + i * (uRange[1] - uRange[0]);
      const v = vRange[0] + vt * (vRange[1] - vRange[0]);
      s.vertex(pos, n, uAxis, vAxis, u, v, tint);
    });
  }
}

function hall() {
  const concrete = new Surface(),
    steel = new Surface(),
    cedar = new Surface();

  const warmConcrete: V = [1.03, 1.0, 0.95];
  const warmTop: V = [0.96, 0.94, 0.89];

  // 1. Foreground architectural concrete framing walls (0..21% left, 80..100% right in B1)
  wallSlab(
    concrete,
    [-4.5, -0.1, 10.84],
    [-2.70, 5.75, 15.6],
    warmConcrete,
    warmTop,
    [0.05, 0.45],
    [0.04, 1.02],
  );
  wallSlab(
    concrete,
    [-4.5, 5.75, 10.84],
    [-2.70, 13.8, 15.6],
    warmTop,
    warmTop,
    [0.05, 0.45],
    [1.02, 2.25],
  );
  wallSlab(
    concrete,
    [-3.3, -0.1, 10.18],
    [-2.28, 5.75, 10.84],
    warmConcrete,
    warmTop,
    [0.12, 0.38],
    [0.04, 1.02],
  );
  wallSlab(
    concrete,
    [-3.3, 5.75, 10.18],
    [-2.28, 13.8, 10.84],
    warmTop,
    warmTop,
    [0.12, 0.38],
    [1.02, 2.25],
  );
  beam(steel, [-2.695, -0.1, 10.845], [-2.695, 13.5, 10.845], 0.015, 0.018);

  // Right foreground pier with organic weathered rainwater streaks cascading down the upper wall
  wallSlab(
    concrete,
    [2.58, -0.1, 9.88],
    [5.2, 5.68, 10.58],
    [0.98, 0.96, 0.90],
    [0.90, 0.88, 0.82],
    [0.54, 0.96],
    [0.02, 0.99],
  );
  wallSlab(
    concrete,
    [2.58, 5.68, 9.88],
    [5.2, 13.8, 10.58],
    [0.90, 0.88, 0.82],
    [0.88, 0.86, 0.80],
    [0.54, 0.96],
    [0.02, 0.99],
  );
  wallSlab(
    concrete,
    [4.2, -0.1, 10.55],
    [5.4, 13.8, 15.6],
    warmConcrete,
    warmTop,
    [0.08, 0.42],
    [0.0, 2.2],
  );
  beam(steel, [2.57, -0.1, 10.55], [2.57, 13.5, 10.55], 0.026, 0.052);

  // Overhead portal lintel & right upper gallery soffit
  wallSlab(concrete, [-4.6, 11.4, 9.9], [4.8, 13.8, 11.2], warmConcrete, warmTop, [0.08, 0.44], [0.0, 0.8]);
  beam(concrete, [2.95, 10.15, 10.0], [6.25, 11.15, 0.6], 1.55, 0.82, [0.93, 0.91, 0.86], 0.05);
  beam(steel, [2.59, 9.75, 9.95], [5.55, 10.78, 0.6], 0.09, 0.12);
  beam(concrete, [-3.05, 10.55, 10.0], [-6.45, 11.35, 1.2], 1.35, 0.78, [0.95, 0.93, 0.88], 0.05);

  // 2. Tapered atrium drum (roofY = 11.55m -> rear header at v = 0.275, 1:1 UE5 Ref Fig 2)
  const r0 = 9.55,
    slope = 0.145;
  const radiusAt = (y: number) => r0 - y * slope;
  const at = (a: number, y: number) => polar(a, radiusAt(y), y);
  const roofY = 12.15,
    roofR = radiusAt(roofY);

  const glassCols: [number, number, number][] = [
    [-2.74, 0.72, 0.68],
    [-2.30, 0.68, 0.64],
    [-1.93, 0.66, 0.62],
    [-1.30, 0.62, 0.58],
    [-1.04, 0.58, 0.55],
    [-0.82, 0.72, 0.66],
  ];
  for (const [a, w, h] of glassCols) {
    beam(concrete, at(a, 0), at(a, roofY + 0.3), w, h, [1.0, 0.98, 0.94], 0.05);
    const inward = polar(a, -0.34);
    beam(steel, add(at(a, 0), inward), add(at(a, roofY), inward), 0.072, 0.062);
  }
  beam(concrete, at(-0.71, 0), at(-0.71, roofY + 0.2), 0.58, 0.54, [0.96, 0.94, 0.90], 0.045);
  beam(steel, add(at(-0.775, 0), polar(-0.775, -0.26)), add(at(-0.775, roofY), polar(-0.775, -0.26)), 0.09, 0.08);

  const windowStops = [-2.74, -2.30, -1.93, -1.30, -1.04, -0.82];
  for (let i = 0; i < windowStops.length - 1; i++) {
    const a0 = windowStops[i]!,
      a1 = windowStops[i + 1]!;
    for (let s = 0; s < 3; s++) {
      const p0 = a0 + ((a1 - a0) * s) / 3,
        p1 = a0 + ((a1 - a0) * (s + 1)) / 3;
      beam(concrete, at(p0, 0.14), at(p1, 0.14), 0.50, 0.32, warmConcrete);
      beam(steel, at(p0, 2.85), at(p1, 2.85), 0.11, 0.13);
      beam(concrete, at(p0, roofY), at(p1, roofY), 0.56, 0.54, [1.02, 1.0, 0.96]);
    }
  }

  // Solid warm-beige concrete right wall behind stairs + graceful parabolic recessed arch
  const buildCurvedWall = (aStart: number, aEnd: number, segs: number) => {
    concrete.grid(segs, 4, (i, j) => {
      const t = i / segs,
        vt = j / 4;
      const a = aStart + (aEnd - aStart) * t;
      const y = vt * (roofY + 0.2);
      const r = radiusAt(y) + 0.14;
      const pos = polar(a, r, y);
      const inwardN = unit(add(polar(a, -1, 0), [0, -slope, 0]));
      const tang = polar(a + tau / 4, 1, 0);
      const tint = lerp([0.96, 0.94, 0.89], [0.90, 0.88, 0.83], vt);
      concrete.vertex(pos, inwardN, tang, up, 0.06 + t * 0.38, y / 5.5, tint);
    });
  };
  buildCurvedWall(-0.84, 0.64, 13);
  buildCurvedWall(-3.32, -2.72, 4);

  const archApexA = -0.36;
  beam(steel, polar(archApexA, radiusAt(1.1) + 0.05, 1.1), polar(archApexA, radiusAt(9.6) + 0.05, 9.6), 0.045, 0.055);
  for (let i = 0; i < 12; i++) {
    const t0 = i / 12,
      t1 = (i + 1) / 12;
    const archPt = (t: number, rOff: number): V => {
      const s = t * 2 - 1;
      const a = archApexA + s * 0.32;
      const y = 1.15 + 8.25 * (1 - Math.abs(s) ** 1.6);
      return polar(a, radiusAt(y) + rOff, y);
    };
    beam(concrete, archPt(t0, 0.04), archPt(t1, 0.04), 0.26, 0.20, [0.85, 0.83, 0.78], 0.03);
    beam(steel, archPt(t0, -0.01), archPt(t1, -0.01), 0.045, 0.05);
  }

  // 3. Monumental concrete skylight coffer grid at roofY = 11.55m
  for (const x of [-6.15, -3.25, 3.25, 6.15]) {
    const span = Math.sqrt(Math.max(0.5, (roofR + 0.35) ** 2 - x ** 2));
    beam(
      concrete,
      [x, roofY, -span],
      [x, roofY, Math.min(10.0, span + 2.8)],
      0.72,
      0.78,
      [1.03, 1.01, 0.96],
      0.045,
    );
  }
  for (const z of [-0.45, 4.55]) {
    const span = Math.sqrt(Math.max(0.5, (roofR + 0.35) ** 2 - Math.min(roofR, Math.abs(z)) ** 2));
    beam(concrete, [-span, roofY - 0.02, z], [span, roofY - 0.02, z], 0.68, 0.74, [1.03, 1.01, 0.96], 0.045);
  }

  // 4. Perimeter railing & low concrete curb along the glass window deck.
  for (let i = 0; i < 34; i++) {
    const a = -2.74 + 0.057 * i,
      b = a + 0.057;
    beam(concrete, polar(a, 8.15, 0.09), polar(b, 8.15, 0.09), 0.24, 0.18, warmConcrete);
    if (i % 2 === 0) beam(steel, polar(a, 8.15, 0.18), polar(a, 8.15, 0.98), 0.040, 0.045);
    for (const y of [0.42, 0.70, 0.98]) beam(steel, polar(a, 8.15, y), polar(b, 8.15, y), 0.052, 0.036);
  }

  // 5. Three architectural wood-and-steel benches along the window perimeter.
  for (const a of [-2.38, -1.60, -0.96]) {
    const seat = (x: number, r: number, y: number) => add(polar(a, r, y), polar(a + tau / 4, x));
    for (const x of [-0.86, 0.86]) {
      for (const r of [6.62, 7.08]) beam(steel, seat(x, r, 0), seat(x, r, 0.40), 0.068, 0.072);
      beam(steel, seat(x, 6.52, 0.38), seat(x, 7.15, 0.38), 0.072, 0.064);
      beam(steel, seat(x, 7.08, 0.38), seat(x, 7.20, 0.88), 0.055, 0.055);
    }
    for (let i = 0; i < 6; i++) {
      const r = i < 4 ? 6.56 + i * 0.15 : 7.08 + (i - 4) * 0.045,
        y = i < 4 ? 0.445 : 0.63 + (i - 4) * 0.15;
      beam(
        cedar,
        seat(-1.10, r, y),
        seat(1.10, r, y),
        0.13,
        i < 4 ? 0.058 : 0.11,
        mul(white, 0.82 + hash(i, 2) * 0.18),
        0.009,
      );
    }
  }

  // 6. Wide, low 7-step architectural right-hand stair flight with bright brushed-metal nosings.
  const stairCenterA = -0.18;
  const stairSpan = 0.24;
  for (let i = 0; i < 7; i++) {
    const rStep = 6.95 + i * 0.34,
      yStep = (i + 1) * 0.145;
    const pL = polar(stairCenterA - stairSpan, rStep, yStep / 2),
      pR = polar(stairCenterA + stairSpan, rStep, yStep / 2);
    beam(concrete, pL, pR, 0.38, yStep, [0.92, 0.90, 0.85], 0.02);
    const nL = polar(stairCenterA - stairSpan, rStep - 0.15, yStep + 0.01),
      nR = polar(stairCenterA + stairSpan, rStep - 0.15, yStep + 0.01);
    beam(steel, nL, nR, 0.12, 0.032, [1.35, 1.35, 1.38], 0.008);
  }
  for (const side of [-1, 1]) {
    const aRail = stairCenterA + side * (stairSpan + 0.015);
    const bot = polar(aRail, 6.82, 0.12),
      top = polar(aRail, 9.05, 1.05);
    beam(steel, bot, add(bot, [0, 0.78, 0]), 0.038, 0.038);
    beam(steel, top, add(top, [0, 0.78, 0]), 0.038, 0.038);
    const mid = lerp(bot, top, 0.5);
    beam(steel, mid, add(mid, [0, 0.78, 0]), 0.036, 0.036);
    for (const hOff of [0.42, 0.78]) {
      beam(steel, add(bot, [0, hOff, 0]), add(top, [0, hOff, 0]), 0.042, 0.036);
    }
  }

  return mesh(id, { concrete, steel, cedar });
}

function skyline() {
  const city = new Surface(),
    rand = mulberry32(829);
  // Subtle misty architectural accents visible through the lower window glass (UE5 Ref Fig 2)
  beam(city, polar(-2.53, 185, -80), polar(-2.53, 185, 14.5), 15, 12, [0.48, 0.56, 0.66], 0.6);
  beam(city, polar(-2.50, 180, -45), polar(-2.50, 180, 7.8), 18, 12, [0.44, 0.52, 0.62], 0.5);
  beam(city, polar(-1.42, 240, -85), polar(-1.14, 240, -1.8), 25, 17, [0.54, 0.63, 0.74], 0.8);

  // Soft hazy distant metropolis horizon below the y=2.85m window mullion
  for (const [radius, count, maxScale] of [
    [360, 15, 0.024],
    [640, 18, 0.030],
    [980, 16, 0.034],
  ] as const) {
    for (let i = 0; i < count; i++) {
      const a = -2.76 + (2.02 * (i + 0.3 * rand())) / count;
      const r = radius * (0.9 + 0.2 * rand()),
        w = (0.048 + 0.052 * rand()) * radius;
      const height = radius * (0.005 + maxScale * rand() + 0.018 * rand() ** 4) - 16;
      const tint = mul([0.72, 0.79, 0.88], 0.76 + 0.24 * rand());
      beam(city, polar(a, r, -110), polar(a, r, height), w, w * 0.76, tint, w * 0.08);
    }
  }
  // Distant misty horizon curtain covering ray.y <= 0 so no dark ground-atmosphere line appears
  city.grid(16, 1, (i, j) => {
    const a = -2.86 + (2.22 * i) / 16;
    const y = j ? 4.0 : -130.0;
    const pos = polar(a, 1280, y);
    const n = polar(a, -1, 0);
    const tang = polar(a + tau / 4, 1, 0);
    city.vertex(pos, n, tang, up, i / 16, j, [0.84, 0.90, 0.98]);
  });
  return mesh(id, { city });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: id,
  name: 'Atrium / Lantern and city',
  build() {
    const out: Assets = {};
    surface(out, id, 'concrete', 0.52, (u, v, x, y) => {
      const panelV = v * 2.0,
        panelU = u * 2.0;
      const board = Math.floor(panelV) + 11 * Math.floor(panelU);
      const lineH = fract(panelV),
        lineV = fract(panelU);
      const jointH = smooth(0.010, 0, Math.min(lineH, 1 - lineH));
      const jointV = smooth(0.008, 0, Math.min(lineV, 1 - lineV));
      const joint = Math.max(jointH, jointV * 0.6);

      const tieDist = Math.hypot((v - 0.74) * 1.15, (fract(u * 2.0) - 0.52) * 1.15);
      const hole = smooth(0.024, 0.010, tieDist);

      // Organic, non-periodic clustered rainwater drip streaks on u in [0.52..0.98] (zero sine pinstripes!)
      const weatherZone = smooth(0.49, 0.54, u) * smooth(0.99, 0.95, u);
      const vLocal = fract(v);
      const cluster = value2(u * 22, 1.7, 22, 4);
      const colMed = value2(u * 76 + 0.13, 3.1, 76, 5);
      const colFine = value2(u * 210 + 0.47, 7.3, 210, 7);
      const reach = 0.14 + 0.48 * cluster + 0.18 * colMed;
      const verticalFade = smooth(reach, Math.min(0.98, reach + 0.32), vLocal);

      const drip1 = smooth(0.56, 0.84, value2(u * 138, v * 0.9, 138, 2));
      const drip2 = smooth(0.62, 0.88, value2(u * 310 + 0.31, v * 1.4, 310, 3));
      const drip3 = smooth(0.68, 0.92, colFine * (0.65 + 0.35 * value2(u * 180, v * 2.2, 180, 3)));
      const clusterMask = smooth(0.28, 0.72, cluster);
      const rawDrip = clamp((0.68 * drip1 + 0.72 * drip2 + 0.52 * drip3) * (0.35 + 0.75 * clusterMask));
      const rainStreak = weatherZone * verticalFade * rawDrip;
      const topDamp = weatherZone * smooth(0.74, 0.99, vLocal) * (0.14 + 0.22 * clusterMask);

      const mottle = value2(u * 9, v * 9, 9, 9);
      const grain = value2(u * 48, v * 92, 48, 92);
      const h =
        0.12 * mottle +
        0.07 * grain +
        0.035 * hash(x, y) -
        0.28 * joint -
        0.55 * hole -
        0.12 * rainStreak;
      const base =
        0.46 +
        0.018 * (hash(board, 5) - 0.5) +
        0.046 * (mottle - 0.5) +
        0.035 * h -
        0.285 * rainStreak -
        0.10 * topDamp -
        0.072 * joint -
        0.15 * hole;
      return [
        base * (1.15 - 0.06 * rainStreak),
        base * (1.06 - 0.05 * rainStreak),
        base * (0.86 - 0.02 * rainStreak),
        h,
        0.79 + 0.10 * grain - 0.14 * rainStreak,
      ];
    });
    surface(
      out,
      id,
      'steel',
      0.10,
      (_u, _v, x, y) => {
        const c = 0.22 + 0.035 * hash(y, 43);
        return [c * 1.03, c * 0.99, c * 0.93, hash(x, y), 0.34 + 0.06 * hash(y, 3)];
      },
      undefined,
      0.76,
    );
    out['material/cedar'] = Materials.standard({
      baseColor: [0.42, 0.21, 0.095, 1],
      metallic: 0,
      roughness: 0.42,
    });
    out['material/city'] = Materials.standard({
      baseColor: [0.76, 0.82, 0.90, 1],
      metallic: 0,
      roughness: 0.92,
    });
    out['mesh/hall'] = hall();
    out['mesh/city'] = skyline();
    return ok(out);
  },
});
