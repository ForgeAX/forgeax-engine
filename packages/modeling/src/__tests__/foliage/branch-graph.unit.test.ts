import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import {
  type BranchSkeletonSpec,
  branchAnchorToMat4,
  branchAnchorToTrs,
  buildBranchSkeletonGeometry,
  generateBranchSkeleton,
} from '../../foliage';

const ROOT_LEVEL = {
  length: 3.0,
  radiusStart: 0.2,
  radiusEnd: 0.08,
  count: 1,
  pitchRange: [0, 0.05] as readonly [number, number],
  gnarl: 0.15,
  segments: 5,
};

const SAMPLE_SPEC: BranchSkeletonSpec = {
  seed: 42,
  origin: [0, 0, 0],
  initialDirection: [0, 1, 0],
  levels: [
    ROOT_LEVEL,
    {
      length: 1.4,
      lengthVariance: 0.2,
      radiusStart: 0.12,
      radiusEnd: 0.03,
      daVinciExponent: 2.5,
      count: 4,
      pitchRange: [0.45, 0.75],
      rollMode: 'phyllotaxis',
      tropism: [0, 0.15, 0],
      gnarl: 0.2,
      startRatio: 0.35,
      endRatio: 0.95,
      segments: 4,
    },
    {
      length: 0.6,
      radiusStart: 0.04,
      radiusEnd: 0.0,
      count: 3,
      pitchRange: [0.4, 0.8],
      rollMode: 'whorl',
      segments: 3,
      anchorsPerBranch: 2,
      anchorStartRatio: 0.5,
    },
  ],
};

describe('branch-graph skeleton & geometry builder', () => {
  it('generates deterministic skeletons with Da Vinci radius capping and orthonormal anchor frames', () => {
    const a = generateBranchSkeleton(SAMPLE_SPEC).unwrap();
    const b = generateBranchSkeleton(SAMPLE_SPEC).unwrap();
    expect(a).toEqual(b);

    // 1 trunk + 4 primary + 12 secondary = 17 branches.
    expect(a.branches.length).toBe(1 + 4 + 4 * 3);
    // Deepest level emits 2 anchors per branch -> 24 anchors.
    expect(a.anchors.length).toBe(12 * 2);

    // Verify Da Vinci child radius cap against parent radius.
    const byId = new Map(a.branches.map((br) => [br.id, br]));
    for (const branch of a.branches) {
      if (branch.parentId === null) continue;
      const parent = byId.get(branch.parentId);
      expect(parent).toBeDefined();
      expect(branch.radiusStart).toBeLessThanOrEqual((parent?.radiusStart ?? 0) + 1e-6);
      expect(branch.radiusEnd).toBeLessThanOrEqual(branch.radiusStart + 1e-6);
    }

    // Verify every anchor has a right-handed orthonormal frame and normalizedCrownPos in [-1, 1]^3.
    for (const anchor of a.anchors) {
      const [tx, ty, tz] = anchor.tangent;
      const [nx, ny, nz] = anchor.normal;
      const [bx, by, bz] = anchor.binormal;
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
      expect(Math.hypot(bx, by, bz)).toBeCloseTo(1, 5);
      expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-5);
      expect(Math.abs(tx * bx + ty * by + tz * bz)).toBeLessThan(1e-5);
      expect(Math.abs(nx * bx + ny * by + nz * bz)).toBeLessThan(1e-5);
      // Right-handed: cross(tangent, normal) == binormal.
      expect(ty * nz - tz * ny).toBeCloseTo(bx, 5);
      expect(tz * nx - tx * nz).toBeCloseTo(by, 5);
      expect(tx * ny - ty * nx).toBeCloseTo(bz, 5);

      for (let c = 0; c < 3; c++) {
        expect(anchor.normalizedCrownPos[c]).toBeGreaterThanOrEqual(-1);
        expect(anchor.normalizedCrownPos[c]).toBeLessThanOrEqual(1);
      }
    }

    expect(a.bounds.radius).toBeGreaterThan(1);
    expect(a.bounds.max[1]).toBeGreaterThan(a.bounds.min[1]);
  });

  it('produces distinct results for different seeds and respects rollMode random', () => {
    const s1 = generateBranchSkeleton({
      ...SAMPLE_SPEC,
      seed: 7,
      levels: [{ ...ROOT_LEVEL, rollMode: 'random' }],
    }).unwrap();
    const s2 = generateBranchSkeleton({
      ...SAMPLE_SPEC,
      seed: 99,
      levels: [{ ...ROOT_LEVEL, rollMode: 'random' }],
    }).unwrap();
    expect(s1.branches[0]?.points).not.toEqual(s2.branches[0]?.points);
  });

  it('builds one merged sweep MeshAsset with rootFlare and pointed twig tips', () => {
    const skeleton = generateBranchSkeleton(SAMPLE_SPEC).unwrap();
    const mesh = buildBranchSkeletonGeometry(skeleton, {
      radialSegments: (level) => Math.max(4, 8 - level * 2),
      catmullRom: true,
      rootFlare: 1.5,
      uvScale: 0.75,
      capped: true,
    }).unwrap();

    const pos = copyMeshAttribute(mesh, 'position') as Float32Array;
    const norm = copyMeshAttribute(mesh, 'normal') as Float32Array;
    const tan = copyMeshAttribute(mesh, 'tangent') as Float32Array;
    expect(pos.length).toBeGreaterThan(100 * 3);
    expect(norm.length).toBe(pos.length);
    expect(tan.length).toBe((pos.length / 3) * 4);
    expect(mesh.indices?.length).toBeGreaterThan(100 * 3);

    // Flared base extends wider than un-flared trunk radius 0.2.
    const baseMesh = buildBranchSkeletonGeometry(skeleton, { rootFlare: 1 }).unwrap();
    expect(mesh.aabb[3] - mesh.aabb[0]).toBeGreaterThanOrEqual(
      baseMesh.aabb[3] - baseMesh.aabb[0] - 1e-4,
    );
  });

  it('rejects invalid skeleton specs and geometry build options', () => {
    expect(generateBranchSkeleton({ levels: [] }).ok).toBe(false);
    expect(
      generateBranchSkeleton({
        initialDirection: [0, 0, 0],
        levels: [ROOT_LEVEL],
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [{ ...ROOT_LEVEL, length: 0 }],
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [{ ...ROOT_LEVEL, pitchRange: [1, 0.2] }],
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [{ ...ROOT_LEVEL, startRatio: 0.8, endRatio: 0.3 }],
      }).ok,
    ).toBe(false);

    const valid = generateBranchSkeleton(SAMPLE_SPEC).unwrap();
    expect(buildBranchSkeletonGeometry(valid, { radialSegments: 2 }).ok).toBe(false);
    expect(buildBranchSkeletonGeometry(valid, { rootFlare: 0.5 }).ok).toBe(false);
    expect(buildBranchSkeletonGeometry(valid, { uvScale: 0 }).ok).toBe(false);
    expect(
      buildBranchSkeletonGeometry({
        branches: [],
        anchors: [],
        bounds: { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 0 },
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [ROOT_LEVEL, { ...ROOT_LEVEL, rollMode: 'whorl', whorlSize: 0 }],
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [ROOT_LEVEL, { ...ROOT_LEVEL, lengthScaleFn: () => 0 }],
      }).ok,
    ).toBe(false);
  });

  it('supports lengthScaleFn tapering and discrete whorlSize rings in a single skeleton call', () => {
    const skel = generateBranchSkeleton({
      seed: 19,
      levels: [
        {
          length: 4,
          radiusStart: 0.2,
          radiusEnd: 0.04,
          count: 1,
          pitchRange: [0, 0],
          segments: 6,
          emitAnchors: false,
        },
        {
          length: 2,
          lengthScaleFn: (t) => 1.2 - 0.8 * t,
          radiusStart: 0.08,
          radiusEnd: 0.015,
          count: 12,
          pitchRange: [1.2, 1.2],
          rollMode: 'whorl',
          whorlSize: 4,
          startRatio: 0.2,
          endRatio: 0.9,
          segments: 3,
          emitAnchors: true,
        },
      ],
    }).unwrap();

    const children = skel.branches.filter((b) => b.level === 1);
    expect(children).toHaveLength(12);
    const ring0Y = children[0]?.points[0]?.[1] ?? Number.NaN;
    for (let i = 0; i < 4; i++) {
      expect(children[i]?.points[0]?.[1]).toBeCloseTo(ring0Y, 4);
    }
    const ring2Y = children[8]?.points[0]?.[1] ?? Number.NaN;
    expect(ring2Y).toBeGreaterThan(ring0Y + 1.5);
    const branchLen = (pts: readonly (readonly [number, number, number])[]) => {
      let sum = 0;
      for (let i = 1; i < pts.length; i++) {
        const prev = pts[i - 1];
        const curr = pts[i];
        if (!prev || !curr) continue;
        sum += Math.hypot(curr[0] - prev[0], curr[1] - prev[1], curr[2] - prev[2]);
      }
      return sum;
    };
    expect(branchLen(children[0]?.points ?? [])).toBeGreaterThan(
      branchLen(children[8]?.points ?? []) * 1.5,
    );
  });

  it('converts BranchAnchor frames to right-handed column-major mat4 and unit-quaternion TRS', () => {
    const skel = generateBranchSkeleton(SAMPLE_SPEC).unwrap();
    const anchor = skel.anchors[0];
    expect(anchor).toBeDefined();
    if (!anchor) return;
    for (const alignAxis of ['y', 'z'] as const) {
      const m = branchAnchorToMat4(anchor, { scale: [1, 2, 1], alignAxis });
      expect(m).toHaveLength(16);
      expect(m[12]).toBeCloseTo(anchor.position[0], 5);
      expect(m[13]).toBeCloseTo(anchor.position[1], 5);
      expect(m[14]).toBeCloseTo(anchor.position[2], 5);
      const at = (i: number) => m[i] ?? 0;
      const det =
        at(0) * (at(5) * at(10) - at(6) * at(9)) -
        at(4) * (at(1) * at(10) - at(2) * at(9)) +
        at(8) * (at(1) * at(6) - at(2) * at(5));
      expect(det).toBeCloseTo(2, 4);

      const trs = branchAnchorToTrs(anchor, {
        scale: 1.5,
        alignAxis,
        upHint: [0, 1, 0],
        rollRad: 0.35,
      });
      expect(trs.scale).toEqual([1.5, 1.5, 1.5]);
      const qLen = Math.hypot(...trs.rotation);
      expect(qLen).toBeCloseTo(1, 5);

      const mRolled = branchAnchorToMat4(anchor, {
        scale: 1,
        alignAxis,
        upHint: [0, 1, 0],
        rollRad: 0.5,
      });
      const rAt = (i: number) => mRolled[i] ?? 0;
      const rDet =
        rAt(0) * (rAt(5) * rAt(10) - rAt(6) * rAt(9)) -
        rAt(4) * (rAt(1) * rAt(10) - rAt(2) * rAt(9)) +
        rAt(8) * (rAt(1) * rAt(6) - rAt(2) * rAt(5));
      expect(rDet).toBeCloseTo(1, 4);
    }
  });

  it('supports authored rootPath, pitchRangeFn, dichotomous Y-forks, collarFlare, and radialModulation', () => {
    const customRoot: readonly (readonly [number, number, number])[] = [
      [0, 0, 0],
      [0.3, 1.5, 0.1],
      [-0.2, 3.0, 0.2],
      [0.1, 4.5, 0],
    ];
    const skel = generateBranchSkeleton({
      seed: 31,
      rootPath: customRoot,
      levels: [
        {
          length: 4.5,
          radiusStart: 0.24,
          radiusEnd: 0.08,
          count: 1,
          pitchRange: [0, 0],
        },
        {
          length: 1.8,
          radiusStart: 0.12,
          radiusEnd: 0.04,
          count: 2,
          pitchRange: [0.5, 0.5],
          pitchRangeFn: (t) => [0.3 + 0.4 * t, 0.3 + 0.4 * t],
          rollMode: 'dichotomous',
          startRatio: 0.9,
          endRatio: 0.9,
          segments: 3,
        },
        {
          length: 0.9,
          radiusStart: 0.05,
          radiusEnd: 0.01,
          count: 2,
          pitchRange: [0.6, 0.6],
          rollMode: 'dichotomous',
          startRatio: 0.95,
          endRatio: 0.95,
          segments: 2,
          emitAnchors: true,
        },
      ],
    }).unwrap();

    // Level 0 keeps exact authored rootPath control points.
    expect(skel.branches[0]?.points).toEqual(customRoot);

    // Level 1 has 2 dichotomous children spawning at the same point with 180-deg opposite lateral directions.
    const lvl1 = skel.branches.filter((b) => b.level === 1);
    expect(lvl1).toHaveLength(2);
    const b0 = lvl1[0];
    const b1 = lvl1[1];
    expect(b0?.points[0]).toEqual(b1?.points[0]);
    if (b0 && b1) {
      const d0x = (b0.points[1]?.[0] ?? 0) - (b0.points[0]?.[0] ?? 0);
      const d0z = (b0.points[1]?.[2] ?? 0) - (b0.points[0]?.[2] ?? 0);
      const d1x = (b1.points[1]?.[0] ?? 0) - (b1.points[0]?.[0] ?? 0);
      const d1z = (b1.points[1]?.[2] ?? 0) - (b1.points[0]?.[2] ?? 0);
      // Opposite lateral projection -> negative dot product.
      expect(d0x * d1x + d0z * d1z).toBeLessThan(0);
    }

    // Build geometry with collarFlare and fluted radialModulation.
    const mesh = buildBranchSkeletonGeometry(skel, {
      radialSegments: 8,
      collarFlare: 1.45,
      radialModulation: (t, theta, level) =>
        level === 0 ? 1 + 0.15 * Math.cos(theta * 5) * (1 - t) : 1,
    }).unwrap();
    const pos = copyMeshAttribute(mesh, 'position') as Float32Array;
    expect(pos.length).toBeGreaterThan(100 * 3);

    // Validation failures for rootPath, pitchRangeFn, and collarFlare.
    expect(
      generateBranchSkeleton({
        rootPath: [[0, 0, 0]],
        levels: [ROOT_LEVEL],
      }).ok,
    ).toBe(false);
    expect(
      generateBranchSkeleton({
        levels: [ROOT_LEVEL, { ...ROOT_LEVEL, pitchRangeFn: () => [1, 0.2] }],
      }).ok,
    ).toBe(false);
    expect(buildBranchSkeletonGeometry(skel, { collarFlare: 0.8 }).ok).toBe(false);
  });

  it('supports bilateral rollMode, minY floor clamping, per-level tubularSegments, and flatBase', () => {
    // Horizontal creeping parent with bilateral lateral children + strong downward tropism clamped at minY = 0.05.
    const creeping = generateBranchSkeleton({
      seed: 41,
      origin: [0, 0.2, 0],
      initialDirection: [1, 0, 0],
      minY: 0.05,
      levels: [
        {
          length: 2.0,
          radiusStart: 0.06,
          radiusEnd: 0.02,
          count: 1,
          pitchRange: [0, 0],
          segments: 4,
        },
        {
          length: 0.9,
          radiusStart: 0.03,
          radiusEnd: 0.008,
          count: 6,
          pitchRange: [0.8, 0.8],
          rollMode: 'bilateral',
          tropism: [0, -1.5, 0],
          startRatio: 0.2,
          endRatio: 0.9,
          segments: 4,
          emitAnchors: true,
        },
      ],
    }).unwrap();

    // Every generated point respects minY >= 0.05.
    for (const branch of creeping.branches) {
      for (const pt of branch.points) {
        expect(pt[1]).toBeGreaterThanOrEqual(0.05 - 1e-6);
      }
    }

    // Bilateral children alternate strictly +Z and -Z laterally from the +X horizontal stem.
    const lvl1 = creeping.branches.filter((b) => b.level === 1);
    expect(lvl1).toHaveLength(6);
    for (let i = 0; i < lvl1.length; i++) {
      const b = lvl1[i];
      const dz = (b?.points[1]?.[2] ?? 0) - (b?.points[0]?.[2] ?? 0);
      if (i % 2 === 0) expect(dz).toBeGreaterThan(0.05);
      else expect(dz).toBeLessThan(-0.05);
    }

    // Per-level tubularSegments cuts Catmull-Rom triangle inflation dramatically.
    const dense = buildBranchSkeletonGeometry(creeping, { catmullRom: true }).unwrap();
    const lean = buildBranchSkeletonGeometry(creeping, {
      catmullRom: true,
      tubularSegments: (level, controlSegs) => (level === 0 ? controlSegs * 3 : controlSegs),
    }).unwrap();
    expect(lean.indices?.length ?? 0).toBeLessThan((dense.indices?.length ?? 0) * 0.45);

    // flatBase eliminates tilted start-ring vertices dipping below y = 0.
    const tilted = generateBranchSkeleton({
      seed: 5,
      rootPath: [
        [0, 0, 0],
        [0.9, 1.0, 0.2],
        [1.5, 2.2, 0.3],
      ],
      levels: [
        {
          length: 2.5,
          radiusStart: 0.35,
          radiusEnd: 0.12,
          count: 1,
          pitchRange: [0, 0],
        },
      ],
    }).unwrap();
    const rawTilted = buildBranchSkeletonGeometry(tilted, {
      radialSegments: 10,
      rootFlare: 1.4,
    }).unwrap();
    const flatTilted = buildBranchSkeletonGeometry(tilted, {
      radialSegments: 10,
      rootFlare: 1.4,
      flatBase: true,
    }).unwrap();
    const minYOf = (mesh: typeof rawTilted) => {
      const pos = copyMeshAttribute(mesh, 'position') as Float32Array;
      let min = Infinity;
      for (let i = 1; i < pos.length; i += 3) {
        const y = pos[i] ?? 0;
        if (y < min) min = y;
      }
      return min;
    };
    expect(minYOf(rawTilted)).toBeLessThan(-0.1);
    expect(minYOf(flatTilted)).toBeGreaterThanOrEqual(-1e-5);

    // Validation checks for minY and tubularSegments.
    expect(generateBranchSkeleton({ minY: Number.NaN, levels: [ROOT_LEVEL] }).ok).toBe(false);
    expect(buildBranchSkeletonGeometry(tilted, { tubularSegments: 1 }).ok).toBe(false);
  });
});
