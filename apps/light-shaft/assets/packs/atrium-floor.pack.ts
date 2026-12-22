import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from '../shared/asset-refs.ts';
import { add, cross, dot, mesh, mul, polar, sub, Surface, unit, up, type V, white } from '../shared/mesh.ts';
import { fbm3, fract, hash, mulberry32, ridged3, smooth, tau, value2 } from '../shared/prng.ts';
import { surface, type Assets } from '../shared/surfaces.ts';

const id = PACKAGE_IDS.atriumFloor;

function scatter(flowers: boolean): number[] {
  const rand = mulberry32(flowers ? 614 : 621),
    transforms: number[] = [];
  for (let i = 0; i < (flowers ? 44 : 156); i++) {
    const a = rand() * tau,
      r = flowers ? 0.48 + 2.12 * rand() : 3.45 + 3.8 * rand() ** 1.65;
    const scale = flowers ? 0.76 + rand() * 0.68 : 0.60 + rand() * 0.56,
      yaw = rand() * tau;
    const c = Math.cos(yaw) * scale,
      s = Math.sin(yaw) * scale;
    const y = flowers ? 0.15 - 0.03 * Math.max(0, r - 1.2) : 0.003;
    transforms.push(c, 0, -s, 0, 0, scale, 0, 0, s, 0, c, 0, r * Math.cos(a), y, r * Math.sin(a), 1);
  }
  return transforms;
}

function bakeInstances(proto: Surface, transforms: readonly number[]): Surface {
  const out = new Surface();
  const vertCount = proto.position.length / 3;
  const idxCount = proto.indices.length;
  for (let inst = 0; inst < transforms.length; inst += 16) {
    const c0: V = [transforms[inst]!, transforms[inst + 1]!, transforms[inst + 2]!];
    const c1: V = [transforms[inst + 4]!, transforms[inst + 5]!, transforms[inst + 6]!];
    const c2: V = [transforms[inst + 8]!, transforms[inst + 9]!, transforms[inst + 10]!];
    const tx = transforms[inst + 12]!;
    const ty = transforms[inst + 13]!;
    const tz = transforms[inst + 14]!;

    const n0 = cross(c1, c2);
    const n1 = cross(c2, c0);
    const n2 = cross(c0, c1);
    const det = dot(c0, n0);
    const sign = det < 0 ? -1 : 1;
    const base = out.position.length / 3;

    for (let v = 0; v < vertCount; v++) {
      const p3 = v * 3,
        p4 = v * 4,
        p2 = v * 2;
      const px = proto.position[p3]!,
        py = proto.position[p3 + 1]!,
        pz = proto.position[p3 + 2]!;
      out.position.push(
        c0[0] * px + c1[0] * py + c2[0] * pz + tx,
        c0[1] * px + c1[1] * py + c2[1] * pz + ty,
        c0[2] * px + c1[2] * py + c2[2] * pz + tz,
      );

      const nx = proto.normal[p3]!,
        ny = proto.normal[p3 + 1]!,
        nz = proto.normal[p3 + 2]!;
      const rawN: V = [
        sign * (n0[0] * nx + n1[0] * ny + n2[0] * nz),
        sign * (n0[1] * nx + n1[1] * ny + n2[1] * nz),
        sign * (n0[2] * nx + n1[2] * ny + n2[2] * nz),
      ];
      const norm = dot(rawN, rawN) > 1e-20 ? unit(rawN) : up;
      out.normal.push(norm[0], norm[1], norm[2]);

      const t0 = proto.tangent[p4]!,
        t1 = proto.tangent[p4 + 1]!,
        t2 = proto.tangent[p4 + 2]!,
        tw = proto.tangent[p4 + 3]!;
      const rawT: V = [
        c0[0] * t0 + c1[0] * t1 + c2[0] * t2,
        c0[1] * t0 + c1[1] * t1 + c2[1] * t2,
        c0[2] * t0 + c1[2] * t1 + c2[2] * t2,
      ];
      let orthoT = sub(rawT, mul(norm, dot(norm, rawT)));
      if (dot(orthoT, orthoT) < 1e-20) {
        orthoT = cross(norm, Math.abs(norm[1]) < 0.9 ? up : [1, 0, 0]);
      }
      const tang = unit(orthoT);
      out.tangent.push(tang[0], tang[1], tang[2], sign * tw);

      out.color.push(
        proto.color[p4]!,
        proto.color[p4 + 1]!,
        proto.color[p4 + 2]!,
        proto.color[p4 + 3]!,
      );
      out.uv.push(proto.uv[p2]!, proto.uv[p2 + 1]!);
    }

    if (det >= 0) {
      for (let k = 0; k < idxCount; k++) {
        out.indices.push(base + proto.indices[k]!);
      }
    } else {
      for (let k = 0; k < idxCount; k += 3) {
        out.indices.push(
          base + proto.indices[k]!,
          base + proto.indices[k + 2]!,
          base + proto.indices[k + 1]!,
        );
      }
    }
  }
  return out;
}

function deck() {
  const wood = new Surface();
  for (let i = -38; i < 38; i++) {
    const x = i / 4,
      z = Math.sqrt(Math.max(0.04, 9.68 ** 2 - (x + 0.125) ** 2));
    const end = Math.abs(x) < 5.5 ? 14.8 : z;
    let prev = -z;
    while (prev < end) {
      const next = Math.min(end, prev + (prev === -z ? 0.8 + 2.1 * hash(i, 7) : 3.4));
      const tint = mul(white, 0.80 + 0.20 * hash(i, Math.floor(prev)));

      wood.grid(3, 1, (j, k) => {
        const px = x + [0, 0.004, 0.246, 0.25][j]!,
          pz = k ? prev : next;
        wood.vertex(
          [px, j === 0 || j === 3 ? -0.0025 : 0, pz],
          up,
          [1, 0, 0],
          [0, 0, -1],
          (px - x) * 0.5 + i / 8,
          (next - pz) / Math.max(0.2, next - prev),
          tint,
        );
      });
      prev = next;
    }
  }
  return mesh(id, { wood });
}

function planter() {
  const rim = new Surface(),
    turf = new Surface();
  // Low flush bolted metallic architectural ring matching UE5 Ref Fig 2.
  const profile = [
    [2.80, 0.02],
    [2.80, 0.095],
    [2.84, 0.115],
    [3.34, 0.115],
    [3.38, 0.095],
    [3.38, 0.012],
    [3.42, 0.0],
    [3.42, -0.02],
  ];
  const segs = 112;
  for (let i = 1; i < profile.length; i++) {
    const [r0, y0] = profile[i - 1]!,
      [r1, y1] = profile[i]!;
    rim.grid(segs, 1, (j, k) => {
      const a = (j * tau) / segs,
        t = polar(a + tau / 4, 1),
        b = polar(a, r1 - r0, y1 - y0);
      rim.vertex(
        polar(a, k ? r1 : r0, k ? y1 : y0),
        cross(t, b),
        t,
        b,
        j / 5,
        i === 3 ? k : 0.25 + 0.05 * k,
      );
    });
  }

  // Left & right flanking curved recessed floor trim inlays seen on the wood deck in UE5 Ref Fig 2!
  for (const [cx, cz, rIn, rOut, a0, a1] of [
    [7.45, 3.65, 2.55, 2.84, 1.95, 4.05],
    [-7.45, 3.65, 2.55, 2.84, -0.90, 1.15],
  ] as const) {
    const arcSegs = 32;
    rim.grid(arcSegs, 1, (j, k) => {
      const a = a0 + ((a1 - a0) * j) / arcSegs;
      const r = k ? rOut : rIn;
      const p: V = [cx + r * Math.cos(a), 0.005, cz + r * Math.sin(a)];
      const tang: V = [-Math.sin(a), 0, Math.cos(a)];
      const rad: V = [Math.cos(a), 0, Math.sin(a)];
      rim.vertex(p, up, tang, rad, j / 4, k ? 0.85 : 0.15, [0.72, 0.70, 0.68]);
    });
  }

  turf.grid(84, 18, (i, j) => {
    const r = 0.005 + (2.84 * j) / 18,
      a = (tau * i) / 84;
    const p = polar(a, r, 0.145 - 0.05 * (r / 2.84) ** 2 + (0.014 * Math.sin(7 * a) * r) / 3);
    turf.vertex(p, polar(a, 0.04 * r, 1), [1, 0, 0], [0, 0, -1], p[0] / 1.8, -p[2] / 1.8);
  });
  return mesh(id, { rim, turf });
}

function stones() {
  const stone = new Surface();
  // Pale weathered limestone boulders positioned cleanly around the grassy mound (1:1 UE5 Ref Fig 2).
  const cols = 34,
    rows = 20;
  for (const [cx, cy, cz, w, h, d] of [
    [-0.12, 0.17, 1.92, 1.04, 0.31, 0.56],
    [1.62, 0.16, 1.06, 0.96, 0.27, 0.54],
    [-1.72, 0.15, 0.62, 0.58, 0.22, 0.44],
    [0.82, 0.18, -1.16, 0.82, 0.31, 0.54],
  ]) {
    const point = (a: number, b: number) => {
      const [x, y, z] = polar(a, Math.sin(b), Math.cos(b));
      const warp =
        1 + 0.21 * fbm3(x * 1.7 + cx, y * 2, z * 2, 3) + 0.042 * ridged3(x * 4, y * 7, z * 4, 2);
      return [
        cx + w * (warp * x + 0.12 * y),
        cy + h * (warp * y - 0.08 * x),
        cz + d * (warp * z + 0.08 * x),
      ] as V;
    };
    const base = stone.position.length / 3;
    stone.grid(cols, rows, (i, j) => {
      const a = (tau * i) / cols,
        b = 0.012 + j * (2.42 / rows);
      const p = point(a, b);
      const du = sub(point(a + 0.006, b), point(a - 0.006, b)),
        dv = sub(point(a, b + 0.006), point(a, b - 0.006));
      const f = fbm3(...mul(p, 4.5)),
        moss = smooth(0.36, 0.70, f - p[1] * 0.32);
      const v = 0.34 + 0.035 * Math.sin(p[1] * 48 + p[0] * 9 + f * 7) + 0.09 * f;
      stone.vertex(p, cross(du, dv), du, dv, i / cols, j / rows, [
        v * (1.03 - 0.20 * moss),
        v * (1.00 + 0.05 * moss),
        v * (0.92 - 0.24 * moss),
      ]);
    });
    const tip = stone.position.length / 3;
    stone.vertex(point(0, 0), up, [1, 0, 0], [0, 0, -1], 0.5, 0);
    for (let i = 0; i < cols; i++) stone.indices.push(tip, base + i + 1, base + i);
  }
  return mesh(id, { stone });
}

function litter() {
  const proto = new Surface();
  proto.grid(3, 5, (i, j) => {
    const t = j / 5,
      u = (i / 3) * 2 - 1,
      w = 0.001 + 0.036 * Math.sin(t * Math.PI) * (1 + 0.15 * Math.cos(6 * tau * t));
    proto.vertex(
      [u * w, 0.003 + 0.007 * u * u + 0.012 * t ** 4, -0.135 * t],
      [-0.28 * u, 1, t ** 3 * 0.24],
      [1, 0, 0],
      [0, 0, -1],
      i / 3,
      t,
      i === 1 ? [0.22, 0.26, 0.07] : [0.16 + t * 0.18, 0.20 + 0.10 * t, 0.05],
    );
  });
  return mesh(id, { petals: bakeInstances(proto, scatter(false)) });
}

function garden() {
  const rand = mulberry32(638),
    proto = new Surface();
  for (let i = 0; i < 6; i++) {
    const aBlade = (i * tau) / 6 + rand() * 0.4;
    const tipB = polar(aBlade, 0.08 + rand() * 0.08, 0.20 + rand() * 0.14);
    const sideB = polar(aBlade + tau / 4, 0.018);
    proto.quad(
      mul(sideB, -1),
      sideB,
      add(tipB, mul(sideB, 0.25)),
      add(tipB, mul(sideB, -0.25)),
      [0.14, 0.30, 0.055],
    );
  }
  for (let i = 0; i < 4; i++) {
    const p = polar(i * 2.3 + 0.4, 0.04 + rand() * 0.13, 0.18 + rand() * 0.14);
    proto.tube([mul(p, 0.25), mul(p, 0.65), p], [0.003, 0.002, 0.0012], 5, [0.10, 0.24, 0.04]);
    for (let j = 0; j < 6; j++) {
      const a = (j * tau) / 6;
      proto.grid(1, 2, (u, v) => {
        const t = v / 2,
          side = polar(a + tau / 4, 1);
        const tip = polar(a, 0.036 * t, 0.012 * t * t);
        const q = add(add(p, tip), mul(side, (u - 0.5) * (0.004 + 0.018 * Math.sin((t * tau) / 2))));
        proto.vertex(
          q,
          polar(a, -0.35 * t, 1),
          side,
          polar(a, 1),
          u,
          t,
          v < 1 ? [0.96, 0.70, 0.10] : [0.98, 0.95, 0.78],
        );
      });
    }
  }
  return mesh(id, { petals: bakeInstances(proto, scatter(true)) });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: id,
  name: 'Atrium / Hardwood and planted island',
  build() {
    const out: Assets = {};
    // Rich warm amber-teak / reddish-mahogany hardwood planks matching UE 5.7 Ref Fig 2.
    surface(out, id, 'wood', 0.52, (u, v, x, y) => {
      const b = Math.floor(u * 8),
        s = fract(u * 8),
        end = Math.min(v, 1 - v);
      const edge = smooth(0, 0.024, Math.min(s, 1 - s)) * smooth(0, 0.005, end);
      const wave = value2(18 * u, v * 3, 18, 3),
        lines = value2(163 * u + wave * 4, v * 6, 163, 6);
      const grain = Math.sin(148 * tau * u + 10 * wave + 4 * lines) * 0.5 + 0.5;
      const c = (0.255 + 0.075 * hash(b, 3) + 0.044 * lines + 0.042 * grain) * (0.48 + 0.52 * edge);
      return [
        c * 1.12,
        c * 0.42,
        c * 0.175,
        0.32 * edge + 0.03 * grain + 0.012 * hash(x, y),
        0.27 + 0.08 * lines + 0.04 * hash(x, y),
      ];
    });
    // Bolted brushed-steel architectural planter ring & floor trim inlays.
    surface(
      out,
      id,
      'rim',
      0.50,
      (u, v, x, y) => {
        const seam = smooth(0.014, 0, Math.min(u, 1 - u));
        const bolt = Math.hypot((fract(u * 2) - 0.5) * 1.4, (v - 0.5) * 2.2);
        const stud = smooth(0.15, 0.08, bolt),
          h = 0.04 * hash(y, 3) + 0.32 * stud - 0.36 * seam;
        const c = 0.48 + 0.04 * hash(x, y) + h * 0.38;
        return [c, c * 0.99, c * 0.96, h, 0.27];
      },
      undefined,
      0.82,
    );
    // Sun-dappled lush meadow grass inside the planter ring.
    surface(out, id, 'turf', 0.78, (u, v, x, y) => {
      const patch = value2(7 * u, 7 * v, 7, 7);
      const h = 0.45 * value2(24 * u, 24 * v, 24, 24) + 0.55 * hash(x, y);
      return [
        0.075 + 0.078 * h + 0.03 * patch,
        0.145 + 0.130 * h + 0.03 * patch,
        0.028 + 0.032 * h,
        h,
        0.86,
      ];
    });
    out['material/stone'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      roughness: 0.80,
      metallic: 0,
    });
    out['material/petals'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      roughness: 0.70,
      metallic: 0,
      renderState: { cullMode: 'none' },
    });
    out['mesh/floor'] = deck();
    out['mesh/planter'] = planter();
    out['mesh/stones'] = stones();
    out['mesh/leaf'] = litter();
    out['mesh/flowers'] = garden();
    return ok(out);
  },
});
