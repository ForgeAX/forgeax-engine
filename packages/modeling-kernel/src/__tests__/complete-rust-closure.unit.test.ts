import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  createRustTriangleBvh,
  initModelingKernelWasmSync,
  liveRustMeshCount,
  liveRustTriangleBvhCount,
  modelingKernelWasmUrl,
  RUST_IDENTITY_AFFINE,
  type RustEditMesh,
  rustFxemDirectedHausdorff,
  rustMeshEncodeFxem,
  rustMeshFaceThickness,
  rustMeshRemeshJob,
  rustMeshUvOverlapPairs,
  rustMeshVoxelJob,
  rustMotionOccupyPoses,
  rustMotionOverlapSorted,
  rustUvPackMesh,
  rustUvPackMeshes,
  rustUvPlanMesh,
  rustUvStraightenMesh,
  rustUvUnwrapMesh,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

function liveFaces(mesh: RustEditMesh): number[] {
  const v = mesh.views();
  const out: number[] = [];
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & 0x80000000) !== 0) out.push(f);
  }
  return out;
}

describe('complete Rust/WASM closure (Route 1A, 1B, and Route 2)', () => {
  it('deletes a corner channel completely via RustEditMesh.deleteChannel', () => {
    const before = liveRustMeshCount();
    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [1, 1, 1] }).unwrap();
      const v = mesh.views();
      const h = v.fHalf[0] as number;
      mesh.setCorner('uv1', h, [0.25, 0.75]);
      expect(mesh.channelViews('uv1')).toBeDefined();
      const beforeStamp = mesh.counts().shapeStamp;
      mesh.deleteChannel('uv1');
      expect(mesh.channelViews('uv1')).toBeUndefined();
      expect(mesh.counts().shapeStamp).toBeGreaterThan(beforeStamp);
    } finally {
      mesh.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('runs UV subset unwrap, channel uv1 straighten/pack, writeOnlyIndex packMeshes, and uv.plan in Rust', () => {
    const before = liveRustMeshCount();
    const a = createRustEditMesh().unwrap();
    const b = createRustEditMesh().unwrap();
    try {
      a.box({ size: [2, 1, 1] }).unwrap();
      b.box({ size: [1, 1, 1], center: [4, 0, 0] }).unwrap();

      // 1. uv.plan on a closed box opens seams and produces valid uv0
      const planned = rustUvPlanMesh(a, { hardAngle: 75, maxStretch: 1.6 }).unwrap();
      expect(planned.ok).toBe(true);
      if (planned.ok) {
        expect(planned.value.planned).toBe(6);
        expect(planned.value.seams).toBeGreaterThan(0);
        expect(planned.value.islands).toBeGreaterThan(0);
      }
      expect(a.channelViews('uv0')).toBeDefined();

      // 2. subset unwrap writes only to uv1 on the selected faces
      const subset = [0, 1];
      const unwrapped = rustUvUnwrapMesh(a, {
        method: 'lscm',
        pins: 'boundary',
        tolerance: 1e-5,
        channelId: 1,
        faces: subset,
      }).unwrap();
      expect(unwrapped.ok).toBe(true);
      const uv1 = a.channelViews('uv1');
      expect(uv1).toBeDefined();

      // 3. subset straighten on uv1
      const straightened = rustUvStraightenMesh(a, {
        maxAngle: 30,
        maxStretch: 1.6,
        channelId: 1,
        faces: subset,
      }).unwrap();
      expect(straightened.ok).toBe(true);

      // 4. pack on channel uv1 for subset faces
      const packed = rustUvPackMesh(a, {
        resolution: 512,
        padding: 2,
        rotate: false,
        normalize: true,
        channelId: 1,
        faces: subset,
      }).unwrap();
      expect(packed.ok).toBe(true);

      // 5. multi-mesh pack with writeOnlyIndex=0 leaves peer b's uv0 untouched
      const bPlan = rustUvPlanMesh(b, { hardAngle: 75 }).unwrap();
      expect(bPlan.ok).toBe(true);
      const bUvBefore = b.channelViews('uv0')?.values.slice();
      const multi = rustUvPackMeshes([a, b], {
        resolution: 512,
        padding: 2,
        rotate: false,
        normalize: true,
        writeOnlyIndex: 0,
      }).unwrap();
      expect(multi.ok).toBe(true);
      const bUvAfter = b.channelViews('uv0')?.values;
      expect(bUvAfter).toEqual(bUvBefore);
    } finally {
      a.dispose();
      b.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('handles arena holes in voxel surface/sdf jobs and isotropic remesh jobs', () => {
    const before = liveRustMeshCount();
    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [1, 1, 1] }).unwrap();
      mesh.box({ size: [1, 1, 1], center: [3, 0, 0] }).unwrap();
      // Delete faces 0..2 to create arena holes (faceHighWater > faceCount)
      mesh.removeFace(0);
      mesh.removeFace(1);
      expect(mesh.views().faceHighWater).toBeGreaterThan(mesh.counts().faceCount);

      const sdf = rustMeshVoxelJob(mesh, {
        operation: 'sdf',
        voxelSize: 0.25,
        band: 3,
        sign: 'winding',
      }).unwrap();
      expect(sdf.ok).toBe(true);

      const fill = rustMeshVoxelJob(mesh, {
        operation: 'fill-holes',
        voxelSize: 0.25,
        band: 3,
        sign: 'winding',
        radius: 0.35,
      }).unwrap();
      expect(fill.ok).toBe(true);
      if (fill.ok && fill.value.kind === 'mesh') {
        try {
          const validProv = Array.from(fill.value.faceProvenance).filter((id) => id >= 0);
          expect(validProv.length).toBeGreaterThan(0);
        } finally {
          fill.value.output.dispose();
        }
      }

      const remesh = rustMeshRemeshJob(mesh, {
        operation: 'isotropic',
        targetEdgeLength: 0.4,
        iterations: 1,
        faces: liveFaces(mesh),
      }).unwrap();
      expect(remesh.ok).toBe(true);
      if (remesh.ok) remesh.value.output.dispose();
    } finally {
      mesh.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('computes exact face thickness and exact UV overlap pairs directly on RustEditMesh', () => {
    const before = liveRustMeshCount();
    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [2, 0.5, 2] }).unwrap();
      const thick = rustMeshFaceThickness(mesh, 1.0, 1e-12).unwrap();
      expect(thick.size).toBeGreaterThanOrEqual(2);
      for (const dist of thick.values()) {
        expect(dist).toBeGreaterThan(0.49);
        expect(dist).toBeLessThanOrEqual(1.0);
      }

      // Assign overlapping identical [0,1]^2 UVs to two faces -> exact overlap detected
      const v = mesh.views();
      const coords: [number, number][] = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ];
      for (const f of [0, 1]) {
        let h = v.fHalf[f] as number;
        for (let k = 0; k < 4; k++) {
          mesh.setCorner('uv0', h, coords[k] as [number, number]);
          h = v.hNext[h] as number;
        }
      }
      const pairs = rustMeshUvOverlapPairs(mesh, [0, 1], 0).unwrap();
      expect(pairs).toEqual([[0, 1]]);
    } finally {
      mesh.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('runs TriangleBvh group-excluded raycast, batch visibility, surfaceNearestBatch, and maxNearestDist', () => {
    const beforeBvh = liveRustTriangleBvhCount().unwrap();
    const positions = new Float64Array([
      // Tri 0 (group 10): z = 0
      -1, -1, 0, 1, -1, 0, 0, 1, 0,
      // Tri 1 (group 20): z = 2 (occluder above tri 0)
      -1, -1, 2, 1, -1, 2, 0, 1, 2,
    ]);
    const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
    const bvh = createRustTriangleBvh(positions, indices).unwrap();
    try {
      bvh.setGroups([10, 20]).unwrap();

      // Excluding group 10 hits group 20 at z = 2
      const hit = bvh.raycastExclude([0, 0, -1], [0, 0, 1], 10, 10, -1, { anyHit: true }).unwrap();
      expect(hit).toBeDefined();
      expect(hit?.triIndex).toBe(1);
      expect(hit?.t).toBeCloseTo(3, 6);

      // Batch visibility: eye at (0,0,5) is blocked by tri 1 (group 20); eye at (0,0,-5) is visible if normal points -z
      const vis = bvh
        .visibilityBatch(
          [
            [0, 0, 5],
            [0, 0, -5],
          ],
          [
            { point: [0, 0, 0], normal: [0, 0, 1], excludeA: 10 },
            { point: [0, 0, 0], normal: [0, 0, -1], excludeA: 10 },
          ],
          0.15,
          { recordSeen: true },
        )
        .unwrap();
      expect(vis.exposures).toEqual(new Uint32Array([1, 0, 1, 1]));
      expect(vis.seenViews).toEqual(new Uint8Array([0, 1]));

      // Surface nearest batch + maxNearestDist
      const nearest = bvh
        .surfaceNearestBatch([
          [0, 0, -0.5],
          [0, 0, 3.5],
        ])
        .unwrap();
      expect(nearest[0]?.group).toBe(10);
      expect(nearest[0]?.distance).toBeCloseTo(0.5, 6);
      expect(nearest[1]?.group).toBe(20);
      expect(nearest[1]?.distance).toBeCloseTo(1.5, 6);

      const worst = bvh
        .maxNearestDist([
          [0, 0, -0.5],
          [0, 0, 3.5],
        ])
        .unwrap();
      expect(worst).toBeCloseTo(1.5, 6);
    } finally {
      bvh.dispose();
    }
    expect(liveRustTriangleBvhCount().unwrap()).toBe(beforeBvh);
  });

  it('computes motion-space pose occupancy, sorted overlap, and FXEM directed Hausdorff in Rust', () => {
    const before = liveRustMeshCount();
    const a = createRustEditMesh().unwrap();
    const b = createRustEditMesh().unwrap();
    try {
      a.box({ size: [1, 1, 1] }).unwrap();
      b.box({ size: [1, 1, 1], center: [0.5, 0, 0] }).unwrap();

      // Directed Hausdorff between unit box and box shifted by +0.5 in X -> 0.5
      const fxemA = rustMeshEncodeFxem(a).unwrap();
      const fxemB = rustMeshEncodeFxem(b).unwrap();
      const hd = rustFxemDirectedHausdorff(fxemA, fxemB, 2e7).unwrap();
      expect(hd.ab).toBeCloseTo(0.5, 6);
      expect(hd.ba).toBeCloseTo(0.5, 6);
      expect(hd.sampledAb).toBe(false);
      expect(hd.sampledBa).toBe(false);

      // Motion-space occupy + sorted overlap using real FXSD bytes from voxel SDF job
      const sdfRes = rustMeshVoxelJob(a, {
        operation: 'sdf',
        voxelSize: 0.25,
        band: 4,
        sign: 'winding',
      }).unwrap();
      expect(sdfRes.ok).toBe(true);
      if (!sdfRes.ok || sdfRes.value.kind !== 'sdf') throw new Error('missing sdf grid');
      const voxel = 0.5;
      const reach = voxel * (Math.sqrt(3) / 2 + Math.sqrt(3) / 4 + 0.125);
      const shiftX = [1, 0, 0, 0.5, 0, 1, 0, 0, 0, 0, 1, 0];
      const occA = rustMotionOccupyPoses(
        sdfRes.value.sdfBytes,
        [-0.5, -0.5, -0.5],
        [0.5, 0.5, 0.5],
        voxel,
        reach,
        true,
        [RUST_IDENTITY_AFFINE],
      ).unwrap();
      const occB = rustMotionOccupyPoses(
        sdfRes.value.sdfBytes,
        [-0.5, -0.5, -0.5],
        [0.5, 0.5, 0.5],
        voxel,
        reach,
        true,
        [shiftX],
      ).unwrap();
      expect(occA.ok && occB.ok).toBe(true);
      if (occA.ok && occB.ok) {
        expect(occA.keys.length).toBeGreaterThan(0);
        const ov = rustMotionOverlapSorted(occA.keys, occB.keys, voxel, true).unwrap();
        expect(ov.count).toBeGreaterThan(0);
        expect(ov.volume).toBeCloseTo(ov.count * voxel ** 3, 9);
        expect(ov.bounds).not.toBeNull();
        expect(ov.centroid).not.toBeNull();
        expect(ov.keys?.length).toBe(ov.count);
      }
    } finally {
      a.dispose();
      b.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });
});
