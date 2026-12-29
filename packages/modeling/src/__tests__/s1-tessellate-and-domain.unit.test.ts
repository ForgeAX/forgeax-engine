import { describe, expect, it } from 'vitest';
import { model } from '../edit/index';
import { add, cross, dot, length, normalize, scale, sub, type Tuple3 } from '../geom';
import { lookupSurfaceDomain, type NurbsSurface } from '../surface/index';

function lilyBasis(nRaw: Tuple3): readonly [Tuple3, Tuple3, Tuple3] {
  const up: Tuple3 = [0, 1, 0];
  const z = normalize(nRaw);
  const ref: Tuple3 = Math.abs(dot(z, up)) > 0.999 ? [0, 0, 1] : up;
  const x = normalize(cross(ref, z));
  return [x, cross(z, x), z];
}

function lilyPoint(
  origin: Tuple3,
  B: readonly [Tuple3, Tuple3, Tuple3],
  x: number,
  y: number,
  z: number,
): Tuple3 {
  return [
    origin[0] + B[0][0] * x + B[1][0] * y + B[2][0] * z,
    origin[1] + B[0][1] * x + B[1][1] * y + B[2][1] * z,
    origin[2] + B[0][2] * x + B[1][2] * y + B[2][2] * z,
  ];
}

/** Exact tiger-lily tepal surface (blossom 0 / tepal 0) in meters matching the design reference. */
export function evaluateLilyTepal(u: number, t: number, bloomPercent: number): Tuple3 {
  const open = bloomPercent / 100;
  const origin: Tuple3 = [5, 460, -13];
  const B = lilyBasis([-0.12, 0.52, 1]);
  const L = 94;
  const phase = 0.52;
  const j = 0;
  const id = 0;
  const a = phase;
  const factor = L * (1 + 0.035 * Math.sin(j * 7 + id));
  const reach = 0.43 + 0.58 * open;
  const wide = 0.238 * factor;
  const r = 2 * u - 1;
  const span = wide * Math.max(0, Math.sin(Math.PI * t)) ** 0.765 * (1 - 0.123 * t);
  const dist = factor * (reach * (0.68 * t + 0.21 * (1 - Math.cos(t * Math.PI))) + 0.016 * t);
  const lateral = span * r + factor * 0.048 * Math.sin(Math.PI * t) * Math.sin(phase + j);
  const forward =
    factor *
      ((1.11 - 0.26 * open) * t -
        (0.738 * open + 0.085) * t ** 2.88 +
        0.024 * Math.sin(t * Math.PI * 2 + j)) +
    span *
      (0.22 * Math.abs(r) + 0.075 * Math.sin(t * 18 + j) * r * r + 0.14 * Math.sin(2 * t + j) * r);
  const p = lilyPoint(
    origin,
    B,
    Math.cos(a) * (dist + 1.5) - Math.sin(a) * lateral,
    Math.sin(a) * (dist + 1.5) + Math.cos(a) * lateral,
    forward,
  );
  return scale(add(p, [0, -L * 0.17 * open * t ** 3.1, 0]), 0.001);
}

function lilyPoleNormal(_u: number, v: number, bloomPercent: number): Tuple3 | undefined {
  if (v > 1e-6 && v < 1 - 1e-6) return undefined;
  const tv = Math.min(1 - 1e-4, Math.max(1e-4, v));
  const du = sub(
    evaluateLilyTepal(0.5 + 1e-4, tv, bloomPercent),
    evaluateLilyTepal(0.5 - 1e-4, tv, bloomPercent),
  );
  const dv =
    v <= 0.5
      ? sub(
          evaluateLilyTepal(0.5, tv + 1e-4, bloomPercent),
          evaluateLilyTepal(0.5, tv, bloomPercent),
        )
      : sub(
          evaluateLilyTepal(0.5, tv, bloomPercent),
          evaluateLilyTepal(0.5, tv - 1e-4, bloomPercent),
        );
  return normalize(cross(du, dv));
}

function distMM(a: Tuple3, b: Tuple3): number {
  return 1000 * length(sub(a, b));
}

function lookupByTextureUv(
  pos: Float32Array,
  uv: Float32Array,
  indices: Uint32Array,
  tu: number,
  tv: number,
): Tuple3 {
  let bestOutside = Infinity;
  let bestPoint: Tuple3 = [0, 0, 0];
  for (let t = 0; t < indices.length / 3; t++) {
    const i0 = indices[t * 3] as number;
    const i1 = indices[t * 3 + 1] as number;
    const i2 = indices[t * 3 + 2] as number;
    const u0 = uv[i0 * 2] as number;
    const v0 = uv[i0 * 2 + 1] as number;
    const u1 = uv[i1 * 2] as number;
    const v1 = uv[i1 * 2 + 1] as number;
    const u2 = uv[i2 * 2] as number;
    const v2 = uv[i2 * 2 + 1] as number;
    const det = (v1 - v2) * (u0 - u2) + (u2 - u1) * (v0 - v2);
    if (Math.abs(det) <= 1e-14) continue;
    const w0 = ((v1 - v2) * (tu - u2) + (u2 - u1) * (tv - v2)) / det;
    const w1 = ((v2 - v0) * (tu - u2) + (u0 - u2) * (tv - v2)) / det;
    const w2 = 1 - w0 - w1;
    const outside = Math.max(0, -w0, -w1, -w2);
    if (outside < bestOutside) {
      bestOutside = outside;
      bestPoint = [
        (pos[i0 * 3] as number) * w0 + (pos[i1 * 3] as number) * w1 + (pos[i2 * 3] as number) * w2,
        (pos[i0 * 3 + 1] as number) * w0 +
          (pos[i1 * 3 + 1] as number) * w1 +
          (pos[i2 * 3 + 1] as number) * w2,
        (pos[i0 * 3 + 2] as number) * w0 +
          (pos[i1 * 3 + 2] as number) * w1 +
          (pos[i2 * 3 + 2] as number) * w2,
      ];
    }
  }
  return bestPoint;
}

describe('S1 1.2 model().tessellate, petal attachment & independent surface domain', () => {
  it('supports analytic derivatives, central/one-sided finite differences, explicit pole normals, foldover rejection, and color/thickness/mask attachments', () => {
    const domeFn = (u: number, v: number): Tuple3 => {
      const x = 2 * u - 1;
      const y = 2 * v - 1;
      return [x, y, 0.25 * (1 - x * x - y * y)];
    };
    const fdModel = model();
    expect(fdModel.tessellate(domeFn, { across: 8, along: 8 }).status).toBe('ok');
    const fdOut = fdModel.toMesh().unwrap();
    fdModel.dispose();

    const anModel = model();
    expect(
      anModel.tessellate(
        (u, v) => {
          const x = 2 * u - 1;
          const y = 2 * v - 1;
          return {
            point: [x, y, 0.25 * (1 - x * x - y * y)],
            du: [2, 0, -x],
            dv: [0, 2, -y],
          };
        },
        { across: 8, along: 8 },
      ).status,
    ).toBe('ok');
    const anOut = anModel.toMesh().unwrap();
    anModel.dispose();
    expect(fdOut.report.triangles).toBe(anOut.report.triangles);

    // Pole without explicit normal fails structurally; with poleNormal succeeds
    const polarDisk = (u: number, v: number): Tuple3 => {
      const phi = 2 * Math.PI * u;
      return [v * Math.cos(phi), v * Math.sin(phi), 0.2 * (1 - v * v)];
    };
    const badPole = model();
    const badRep = badPole.tessellate(polarDisk, { across: 12, along: 6 });
    expect(badRep.status).toBe('failed');
    expect(badRep.error?.code).toBe('model-degenerate');
    expect(badRep.error?.detail).toMatchObject({ reason: 'surface-pole-or-degenerate' });
    badPole.dispose();

    const goodPole = model();
    const goodRep = goodPole.tessellate(polarDisk, {
      across: 12,
      along: 6,
      poleNormal: (_u, v) => (v <= 1e-9 ? [0, 0, -1] : undefined),
      flip: true,
    });
    expect(goodRep.status).toBe('ok');
    goodPole.dispose();

    // Foldover surface fails structurally
    const folded = model();
    const foldRep = folded.tessellate((u, v) => [Math.abs(2 * u - 1), v, 0], {
      across: 3,
      along: 3,
      poleNormal: () => [0, 0, 1],
    });
    expect(foldRep.status).toBe('failed');
    expect(foldRep.error?.code).toBe('model-degenerate');
    folded.dispose();

    // Curved thin shell (`thickness`), `color`, and `mask` attachments
    const shell = model();
    const shellRep = shell.tessellate(
      (u, v) => [u * 0.2, v * 0.3, 0.04 * Math.sin(Math.PI * u) * Math.sin(Math.PI * v)],
      {
        across: 8,
        along: 10,
        thickness: 0.004,
        color: (u, v) => [u, v, 0.5, 1],
        mask: (u, v) => !(u > 0.75 && v > 0.8),
        label: 'shell',
        material: 'ceramic',
      },
    );
    expect(shellRep.status).toBe('ok');
    const shellMesh = shell.toMesh().unwrap();
    expect(shellMesh.mesh.attributes.color).toBeInstanceOf(Float32Array);
    expect(shell.validate().closed).toBe(true);
    shell.dispose();
  });

  it('verifies tiger-lily petal & curved thin-shell attachment at (0.68, 0.73) across bloom 25% -> 100% (49.02 mm), subdivisions and texture UV flip', () => {
    const anchorU = 0.68;
    const anchorV = 0.73;

    const p25 = evaluateLilyTepal(anchorU, anchorV, 25);
    const p100 = evaluateLilyTepal(anchorU, anchorV, 100);
    const bloomTravelMM = distMM(p25, p100);
    expect(bloomTravelMM).toBeCloseTo(49.02, 1);

    // 10 x 17 tepal at 100% bloom with horizontally flipped texture UV `[1 - u, v]`
    const m10x17 = model();
    expect(
      m10x17.tessellate((u, v) => evaluateLilyTepal(u, v, 100), {
        across: 10,
        along: 17,
        poleNormal: (u, v) => lilyPoleNormal(u, v, 100),
        uv: (u, v) => [1 - u, v],
        tag: 'tepal',
      }).status,
    ).toBe('ok');
    const out10x17 = m10x17.toMesh().unwrap();
    m10x17.dispose();

    const pos = out10x17.mesh.attributes.position as Float32Array;
    const uv = out10x17.mesh.attributes.uv as Float32Array;
    const indices = out10x17.mesh.indices as Uint32Array;

    let nearestVertexMM = Infinity;
    for (let k = 0; k < pos.length / 3; k++) {
      const vp: Tuple3 = [pos[k * 3] as number, pos[k * 3 + 1] as number, pos[k * 3 + 2] as number];
      nearestVertexMM = Math.min(nearestVertexMM, distMM(vp, p100));
    }
    expect(nearestVertexMM).toBeCloseTo(3.145, 2);

    // Tracked surface-domain barycentric lookup stays ~0.177 mm despite texture UV flip!
    const tracked = lookupSurfaceDomain(out10x17.mesh, out10x17.sidecar, anchorU, anchorV).unwrap();
    const domainErrorMM = distMM(tracked.point, p100);
    expect(domainErrorMM).toBeLessThan(0.25);

    // Counterexample: looking up (0.68, 0.73) in flipped texture UV0 drifts across the petal (~11.961 mm)!
    const wrongUvPoint = lookupByTextureUv(pos, uv, indices, anchorU, anchorV);
    const wrongUvErrorMM = distMM(wrongUvPoint, p100);
    expect(wrongUvErrorMM).toBeCloseTo(11.87, 1);

    // Finer 24 x 38 curved thin shell reduces domain error further while preserving outer skin attachment
    const mFineShell = model();
    expect(
      mFineShell.tessellate((u, v) => evaluateLilyTepal(u, v, 100), {
        across: 24,
        along: 38,
        thickness: 0.0008,
        poleNormal: (u, v) => lilyPoleNormal(u, v, 100),
        uv: (u, v) => [1 - u, v],
        tag: 'tepal_shell',
      }).status,
    ).toBe('ok');
    const outFineShell = mFineShell.toMesh().unwrap();
    mFineShell.dispose();

    const shellTracked = lookupSurfaceDomain(
      outFineShell.mesh,
      outFineShell.sidecar,
      anchorU,
      anchorV,
      { role: 'front' },
    ).unwrap();
    expect(distMM(shellTracked.point, p100)).toBeLessThan(0.05);
  });

  it('merges curved NURBS panels across all 4 lightmap UV orders without carrier-mismatch or UV overwrite', () => {
    const curvedPanel = (x0: number): NurbsSurface => ({
      degreeU: 2,
      degreeV: 1,
      points: [
        [
          [x0, 0, 0],
          [x0, 1, 0],
        ],
        [
          [x0 + 0.5, 0, 0.18],
          [x0 + 0.5, 1, 0.18],
        ],
        [
          [x0 + 1.0, 0, 0],
          [x0 + 1.0, 1, 0],
        ],
      ],
      knotsU: [0, 0, 0, 1, 1, 1],
      knotsV: [0, 0, 1, 1],
    });

    const makePart = (x0: number, name: string, withLightmap: boolean) => {
      const m = model();
      expect(
        m.surface({ patches: [{ surface: curvedPanel(x0), name }], chord: 0.005 }).status,
      ).toBe('ok');
      expect(m.uv.project({ mode: 'planar', axis: 'z', scale: 1 }).status).toBe('ok');
      if (withLightmap) {
        expect(m.uv.lightmap({ resolution: 256 }).status).toBe('ok');
      }
      return m;
    };

    for (const [firstLm, secondLm] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const a = makePart(0, 'left_panel', firstLm);
      const b = makePart(1.2, 'right_panel', secondLm);
      const bUv1Before = secondLm
        ? Array.from(
            (b.store.channelViews('uv1') as { readonly values: Float32Array }).values.subarray(
              0,
              16,
            ),
          )
        : undefined;
      const aUv1Before = firstLm
        ? Array.from(
            (a.store.channelViews('uv1') as { readonly values: Float32Array }).values.subarray(
              0,
              16,
            ),
          )
        : undefined;

      expect(a.append(b).status).toBe('ok');
      if (aUv1Before !== undefined) {
        expect(
          Array.from(
            (a.store.channelViews('uv1') as { readonly values: Float32Array }).values.subarray(
              0,
              16,
            ),
          ),
        ).toEqual(aUv1Before);
      }
      if (bUv1Before !== undefined) {
        const halfOffset = (a.store.views().halfHighWater - b.store.views().halfHighWater) * 2;
        expect(
          Array.from(
            (a.store.channelViews('uv1') as { readonly values: Float32Array }).values.subarray(
              halfOffset,
              halfOffset + 16,
            ),
          ),
        ).toEqual(bUv1Before);
      }

      const exported = a.toMesh({ normals: { mode: 'surface' } });
      expect(exported.ok).toBe(true);
      if (exported.ok) {
        const [exactCount, totalCount] = exported.value.report.exactNormals ?? [0, 0];
        expect(totalCount).toBeGreaterThan(0);
        expect(exactCount).toBe(totalCount);

        const pos = exported.value.mesh.attributes.position as Float32Array;
        const nrm = exported.value.mesh.attributes.normal as Float32Array;
        for (let i = 0; i < pos.length / 3; i++) {
          const x = pos[i * 3] as number;
          const localX = x < 1.1 ? x : x - 1.2;
          const slope = 0.36 * (1 - 2 * localX);
          const analyticN = normalize([-slope, 0, 1]);
          const meshN: Tuple3 = [
            nrm[i * 3] as number,
            nrm[i * 3 + 1] as number,
            nrm[i * 3 + 2] as number,
          ];
          expect(Math.abs(dot(analyticN, meshN))).toBeGreaterThan(0.9999);
        }
      }
      a.dispose();
      b.dispose();
    }
  });
  it('R1-05: recovers 100/100 seam & interior domain attachments across regular and welded-annulus UV layouts, flipped orientation, plain meshes, and appended multi-patch models', () => {
    const cylFn = (u: number, v: number): Tuple3 => [
      0.1 * Math.cos(2 * Math.PI * u),
      0.1 * Math.sin(2 * Math.PI * u),
      0.2 * v,
    ];
    const annulusUv = (u: number, v: number): readonly [number, number] => [
      0.5 + (0.1 + 0.3 * v) * Math.cos(2 * Math.PI * (u % 1)),
      0.5 + (0.1 + 0.3 * v) * Math.sin(2 * Math.PI * (u % 1)),
    ];

    const gpuVertCounts: Record<string, number> = {};
    for (const [layout, uvMap, flip] of [
      ['regular', undefined, false],
      ['annulus', annulusUv, false],
      ['annulus_flipped', annulusUv, true],
    ] as const) {
      const m = model();
      expect(
        m.tessellate(cylFn, {
          across: 32,
          along: 4,
          closedU: true,
          flip,
          ...(uvMap === undefined ? {} : { uv: uvMap }),
        }).status,
      ).toBe('ok');
      const { mesh, sidecar, report } = m.toMesh({ normals: { mode: 'weighted' } }).unwrap();
      m.dispose();

      gpuVertCounts[layout] = report.gpuVertices;
      expect(Object.keys(mesh.attributes).sort()).toEqual(['normal', 'position', 'tangent', 'uv']);
      expect(sidecar.cornerDomain).toBeInstanceOf(Float32Array);
      expect(sidecar.cornerDomain?.length).toBe((mesh.indices?.length ?? 0) * 3);

      for (let k = 0; k < 100; k++) {
        const u = (k + 0.5) / 100;
        const hit = lookupSurfaceDomain(mesh, sidecar, u, 0.42).unwrap();
        expect(distMM(hit.point, cylFn(u, 0.42))).toBeLessThanOrEqual(0.5);
        const radial = normalize([hit.point[0], hit.point[1], 0]);
        const expectedN = flip ? scale(radial, -1) : radial;
        expect(dot(hit.normal, expectedN)).toBeGreaterThan(0.995);
      }
    }
    // Annulus UV keeps seam render vertices welded (160 vs 165 on regular split seam)
    expect(gpuVertCounts.regular).toBe(165);
    expect(gpuVertCounts.annulus).toBe(160);

    // Non-domain ordinary box mesh carries no domain sidecar and fails cleanly
    const plainBox = model();
    plainBox.box({ size: [0.1, 0.1, 0.1] });
    plainBox.uv.project({ mode: 'box', scale: 1 });
    const plainOut = plainBox.toMesh().unwrap();
    plainBox.dispose();
    expect(plainOut.sidecar.vertexDomain).toBeUndefined();
    expect(plainOut.sidecar.cornerDomain).toBeUndefined();
    const plainLookup = lookupSurfaceDomain(plainOut.mesh, plainOut.sidecar, 0.5, 0.5);
    expect(plainLookup.ok).toBe(false);
    if (!plainLookup.ok)
      expect(plainLookup.error.detail).toMatchObject({ reason: 'missing-vertex-domain' });

    // Appending two welded-annulus cylinders remaps patchId (0 and 1) and preserves 100% seam hits on both
    const leftCyl = model();
    const rightCyl = model();
    expect(
      leftCyl.tessellate(cylFn, { across: 32, along: 4, closedU: true, uv: annulusUv }).status,
    ).toBe('ok');
    expect(
      rightCyl.tessellate(cylFn, { across: 32, along: 4, closedU: true, uv: annulusUv }).status,
    ).toBe('ok');
    expect(leftCyl.append(rightCyl, { translate: [0.5, 0, 0] }).status).toBe('ok');
    const merged = leftCyl.toMesh({ normals: { mode: 'weighted' } }).unwrap();
    leftCyl.dispose();
    rightCyl.dispose();

    for (const u of [0.005, 0.5, 0.995]) {
      const amb = lookupSurfaceDomain(merged.mesh, merged.sidecar, u, 0.42);
      expect(amb.ok).toBe(false);
      if (!amb.ok) expect(amb.error.detail).toMatchObject({ reason: 'ambiguous-domain-target' });

      const p0 = lookupSurfaceDomain(merged.mesh, merged.sidecar, u, 0.42, { patchId: 0 }).unwrap();
      const p1 = lookupSurfaceDomain(merged.mesh, merged.sidecar, u, 0.42, { patchId: 1 }).unwrap();
      expect(distMM(p0.point, cylFn(u, 0.42))).toBeLessThanOrEqual(0.5);
      expect(distMM(p1.point, add(cylFn(u, 0.42), [0.5, 0, 0]))).toBeLessThanOrEqual(0.5);
    }
  });

  it('R1-06: rejects unknown roles, non-finite coordinates, and ambiguous multi-face/multi-patch domain queries while allowing shared-edge single-surface hits', () => {
    const shellModel = model();
    expect(
      shellModel.tessellate((u, v) => [u, v, 0], { across: 2, along: 2, thickness: 0.02 }).status,
    ).toBe('ok');
    const shellOut = shellModel.toMesh().unwrap();
    shellModel.dispose();

    const front = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.31, 0.62, {
      role: 'front',
    }).unwrap();
    expect(distMM(front.point, [0.31, 0.62, 0])).toBeLessThan(1e-3);
    expect(dot(front.normal, [0, 0, 1])).toBeGreaterThan(0.999);

    const back = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.31, 0.62, {
      role: 'back',
    }).unwrap();
    expect(distMM(back.point, [0.31, 0.62, -0.02])).toBeLessThan(1e-3);
    expect(dot(back.normal, [0, 0, -1])).toBeGreaterThan(0.999);

    // Shared grid vertex (0.5, 0.5) on a single disambiguated role succeeds cleanly
    const sharedGridVert = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.5, 0.5, {
      role: 'front',
    }).unwrap();
    expect(distMM(sharedGridVert.point, [0.5, 0.5, 0])).toBeLessThan(1e-3);

    // Typo role ('frnot') or empty role ('') fails explicitly
    for (const badRole of ['frnot', '']) {
      const bad = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.31, 0.62, {
        role: badRole,
      });
      expect(bad.ok).toBe(false);
      if (!bad.ok) {
        expect(bad.error.code).toBe('model-invalid-argument');
        expect(bad.error.detail).toMatchObject({ reason: 'unknown-role', role: badRole });
      }
    }

    // Omitting role on a double-sided shell returns structured ambiguity with both candidates
    const shellAmb = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.31, 0.62);
    expect(shellAmb.ok).toBe(false);
    if (!shellAmb.ok)
      expect(shellAmb.error.detail).toMatchObject({
        reason: 'ambiguous-domain-target',
        candidateCount: 2,
      });

    // Non-finite coordinates and negative patchId fail explicitly
    for (const [bu, bv] of [
      [Number.NaN, 0.62],
      [0.31, Number.POSITIVE_INFINITY],
    ] as const) {
      const nanRes = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, bu, bv, {
        role: 'front',
      });
      expect(nanRes.ok).toBe(false);
      if (!nanRes.ok) {
        expect(nanRes.error.code).toBe('model-invalid-argument');
        expect(nanRes.error.detail).toMatchObject({ reason: 'invalid-domain-coordinates' });
      }
    }

    const negPatch = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 0.31, 0.62, {
      patchId: -1,
      role: 'front',
    });
    expect(negPatch.ok).toBe(false);
    if (!negPatch.ok) expect(negPatch.error.detail).toMatchObject({ reason: 'invalid-patch-id' });

    const outOfBounds = lookupSurfaceDomain(shellOut.mesh, shellOut.sidecar, 1.5, 0.62, {
      role: 'front',
    });
    expect(outOfBounds.ok).toBe(false);
    if (!outOfBounds.ok)
      expect(outOfBounds.error.detail).toMatchObject({ reason: 'domain-point-not-found' });

    // Multi-patch plate order independence ([0, 1] vs [1, 0])
    for (const order of [
      [0, 1],
      [1, 0],
    ] as const) {
      const plates = model();
      for (const z of order) {
        expect(
          plates.tessellate((u, v) => [u, v, z], { across: 2, along: 2, label: `plate_${z}` })
            .status,
        ).toBe('ok');
      }
      const platesOut = plates.toMesh().unwrap();
      plates.dispose();

      const unspec = lookupSurfaceDomain(platesOut.mesh, platesOut.sidecar, 0.31, 0.62);
      expect(unspec.ok).toBe(false);
      if (!unspec.ok)
        expect(unspec.error.detail).toMatchObject({
          reason: 'ambiguous-domain-target',
          candidateCount: 2,
        });

      const hit0 = lookupSurfaceDomain(platesOut.mesh, platesOut.sidecar, 0.31, 0.62, {
        patchId: 0,
      }).unwrap();
      const hit1 = lookupSurfaceDomain(platesOut.mesh, platesOut.sidecar, 0.31, 0.62, {
        patchId: 1,
      }).unwrap();
      expect(distMM(hit0.point, [0.31, 0.62, order[0]])).toBeLessThan(1e-3);
      expect(distMM(hit1.point, [0.31, 0.62, order[1]])).toBeLessThan(1e-3);
    }
  });
});
