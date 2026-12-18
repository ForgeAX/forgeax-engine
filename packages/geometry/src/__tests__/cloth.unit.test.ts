import { describe, expect, it } from 'vitest';
import { bakeClothSurface, clothAssetContribution, clothNodeFrame } from '../cloth';
import { createMeshBuilder } from '../mesh-builder';

const guid = '019fb265-1819-7000-8000-00000000c107';
const rest = [0, 0, 0, 2, 0, 0, 0, 1, 0];
const faces = [0, 1, 2];
const mesh = createMeshBuilder({
  attributes: {
    position: Float32Array.of(0.5, 0.25, 0, 2, 0, 0, 0, 1, 0),
    normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
    tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    uv: Float32Array.of(0.25, 0.25, 1, 0, 0, 1),
  },
  indices: Uint16Array.of(0, 1, 2),
})
  .build()
  .unwrap();

describe('cloth surface binding', () => {
  it('bakes position, normal endpoint and tangent endpoint in control coordinates', () => {
    const asset = bakeClothSurface(guid, mesh, rest, faces).unwrap();
    expect(asset.bindings.slice(0, 10)).toEqual([0, 0.25, 0.25, 0, 0.25, 0.25, 1, 0.75, 0.25, 0]);
    const pose = [...rest];
    pose[2] = 0.125;
    const frame = clothNodeFrame(asset, pose).unwrap();
    expect(frame[2]).toBe(0.125);
    expect(frame[5]).toBeGreaterThan(0.98);
    expect(Math.hypot(...frame.subarray(3, 6))).toBeCloseTo(1);
    const uniform = clothNodeFrame(asset, pose, 4).unwrap();
    expect(uniform.length).toBe(24);
    for (let v = 0; v < 3; v++) {
      expect(uniform.slice(v * 8, v * 8 + 3)).toEqual(frame.slice(v * 6, v * 6 + 3));
      expect(uniform.slice(v * 8 + 4, v * 8 + 7)).toEqual(frame.slice(v * 6 + 3, v * 6 + 6));
      expect([uniform[v * 8 + 3], uniform[v * 8 + 7]]).toEqual([0, 0]);
    }
    expect(asset.rest).toEqual(rest);
  });
  it('rejects degenerate topology, outside vertices and malformed poses', () => {
    expect(bakeClothSurface(guid, mesh, rest, [1, 1, 2]).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, [0, 0, 0, 0.1, 0, 0, 0, 0.1, 0], faces).ok).toBe(false);
    const asset = bakeClothSurface(guid, mesh, rest, faces).unwrap();
    expect(clothNodeFrame(asset, []).ok).toBe(false);
    expect(
      clothNodeFrame(
        asset,
        rest.map(() => NaN),
      ).ok,
    ).toBe(false);
    expect(
      clothNodeFrame(
        asset,
        rest.map(() => 0),
      ).ok,
    ).toBe(false);
  });
  it('keeps a folded control surface when crease normals cancel', () => {
    const quadRest = [0, 0, 0, 2, 0, 0, 0, 2, 0, 2, 2, 0];
    const quad = createMeshBuilder({
      attributes: {
        position: Float32Array.from(quadRest),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1),
      },
      indices: Uint16Array.of(0, 1, 2, 1, 3, 2),
    })
      .build()
      .unwrap();
    const asset = bakeClothSurface(guid, quad, quadRest, [0, 1, 2, 1, 3, 2]).unwrap();
    const pose = [...quadRest];
    pose[9] = 2;
    pose[10] = -2;
    const frame = clothNodeFrame(asset, pose).unwrap();
    expect(frame[0]).toBe(0);
    expect(frame[8]).toBe(0);
    expect(Math.hypot(frame[3] ?? 0, frame[4] ?? 0, frame[5] ?? 0)).toBeCloseTo(1);
    expect(Math.hypot(frame[9] ?? 0, frame[10] ?? 0, frame[11] ?? 0)).toBeCloseTo(1);
  });
  it('validates and normalizes pinnedNodes, anchors and cloth physics properties', () => {
    const asset = bakeClothSurface(guid, mesh, rest, faces, {
      pinnedNodes: [2, 0, 2],
      anchors: { hoist: [0, 2, 0] },
      physics: {
        stretch: { naturalFrequency: 10, dampingRatio: 0.35 },
        particleMass: 0.03,
        tensionOnly: true,
      },
    }).unwrap();
    expect(asset.pinnedNodes).toEqual([2, 0]);
    expect(asset.anchors).toEqual({ hoist: [0, 2] });
    expect(asset.physics?.stretch?.naturalFrequency).toBe(10);
    expect(bakeClothSurface(guid, mesh, rest, faces, { pinnedNodes: [3] }).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, rest, faces, { anchors: { '': [0] } }).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, rest, faces, { physics: { particleMass: 0 } }).ok).toBe(
      false,
    );
    expect(
      bakeClothSurface(guid, mesh, rest, faces, {
        physics: { stretch: { naturalFrequency: -1, dampingRatio: 0.2 } },
      }).ok,
    ).toBe(false);
  });
  it('bakes a non-planar shell when display vertices sit on the control triangles', () => {
    const shellRest = [0, 0, 0, 1, 0, 0, 0, 1, 0.4, 0, 0, 1];
    const shellFaces = [0, 1, 2, 0, 2, 3];
    const shellMesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(shellRest),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0, 0),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1),
      },
      indices: Uint16Array.of(0, 1, 2, 0, 2, 3),
    })
      .build()
      .unwrap();
    expect(bakeClothSurface(guid, shellMesh, shellRest, shellFaces).ok).toBe(false);
    const asset = bakeClothSurface(guid, shellMesh, shellRest, shellFaces, {
      shell: true,
      edges: [0, 1, 1, 2],
      bendEdges: [0, 2],
      physics: {
        oriented: false,
        surfaceRadius: 0.02,
        contactSkin: 0.025,
        additionalIterations: 4,
      },
    }).unwrap();
    expect(asset.edges).toEqual([0, 1, 1, 2]);
    expect(asset.bendEdges).toEqual([0, 2]);
    expect(asset.physics?.oriented).toBe(false);
    expect(asset.bindings.length).toBe(40);
  });

  it('binds a display vertex to the nearest control triangle and keeps the signed distance', () => {
    const elevated = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0.5, 0.25, 0.04, 2, 0, 0, 0, 1, 0),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0.25, 0.25, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    const asset = bakeClothSurface(guid, elevated, rest, faces, { nearest: true }).unwrap();
    expect(asset.bindings[0]).toBe(0);
    expect(asset.bindings[1]).toBeCloseTo(0.25);
    expect(asset.bindings[2]).toBeCloseTo(0.25);
    expect(asset.bindings[3]).toBeCloseTo(0.04);
    expect(asset.bindings[6]).toBeCloseTo(1.04);
    const far = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0.5, 0.25, 0.4, 2, 0, 0, 0, 1, 0),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0.25, 0.25, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    expect(bakeClothSurface(guid, far, rest, faces, { nearest: true }).ok).toBe(false);
    expect(
      bakeClothSurface(guid, far, rest, faces, { nearest: true, nearestMaxDistance: 0.5 }).ok,
    ).toBe(true);
    expect(
      bakeClothSurface(guid, elevated, rest, faces, { nearest: true, nearestMaxDistance: 0 }).ok,
    ).toBe(false);
  });

  it('binds a fine 32-bit display mesh whose vertices lie on control edges', () => {
    const nu = 65;
    const nv = 33;
    const fine: number[] = [];
    const triangles: number[] = [];
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        fine.push((i / (nu - 1)) * 2, -(j / (nv - 1)) * 1.2, 0);
        if (i < nu - 1 && j < nv - 1) {
          const a = j * nu + i;
          triangles.push(a, a + 1, a + nu + 1, a, a + nu + 1, a + nu);
        }
      }
    const count = nu * nv;
    const display = createMeshBuilder({
      attributes: {
        position: Float32Array.from(fine),
        normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 1 : 0)),
        tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
          k % 4 === 0 || k % 4 === 3 ? 1 : 0,
        ),
        uv: new Float32Array(count * 2),
      },
      indices: Uint32Array.from(triangles),
    })
      .build()
      .unwrap();
    const baked = bakeClothSurface(guid, display, fine, triangles, {
      physics: { preset: 'denim', arealDensity: 0.4 },
    });
    expect(baked.ok).toBe(true);
    expect(baked.unwrap().physics).toEqual({ preset: 'denim', arealDensity: 0.4 });
    expect(
      bakeClothSurface(guid, display, fine, triangles, { physics: { preset: 'wool' as never } }).ok,
    ).toBe(false);
    expect(
      bakeClothSurface(guid, display, fine, triangles, { physics: { arealDensity: 0 } }).ok,
    ).toBe(false);
  });

  it('bakes and validates UE-style multi-influence bindings (up to 5 nearest triangles)', async () => {
    const ctrlRest = [0, 0, 0, 1, 0, 0, 2, 0, 0, 0, 1, 0, 1, 1, 0, 2, 1, 0];
    const ctrlFaces = [0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4];
    const display = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0.95, 0.5, 0.02, 1.05, 0.5, 0.02, 0.5, 0.5, 0.02),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0.45, 0.5, 0.55, 0.5, 0.25, 0.5),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    expect(bakeClothSurface(guid, display, ctrlRest, ctrlFaces, { influences: 5 }).ok).toBe(false);
    expect(
      bakeClothSurface(guid, display, ctrlRest, ctrlFaces, { nearest: true, influences: 6 }).ok,
    ).toBe(false);
    expect(
      bakeClothSurface(guid, display, ctrlRest, ctrlFaces, {
        nearest: true,
        influences: 4,
        influenceRadius: 0,
      }).ok,
    ).toBe(false);
    const baked = bakeClothSurface(guid, display, ctrlRest, ctrlFaces, {
      shell: true,
      nearest: true,
      influences: 4,
    }).unwrap();
    expect(baked.influencesPerVertex).toBe(4);
    expect(baked.bindings.length).toBe(3 * 4 * 10);
    expect(baked.bindingWeights?.length).toBe(3 * 4);
    // Per-vertex weights sum to 1 and remain non-negative.
    for (let v = 0; v < 3; v++) {
      let sum = 0;
      for (let j = 0; j < 4; j++) {
        const w = baked.bindingWeights?.[v * 4 + j] ?? -1;
        expect(w).toBeGreaterThanOrEqual(0);
        sum += w;
      }
      expect(sum).toBeCloseTo(1, 6);
    }
    // Decoder accepts the baked multi-influence asset and rejects tampered weight tables.
    const decode = (payload: unknown) =>
      clothAssetContribution.decoder.decode({
        envelope: { guid, payload } as never,
      } as never);
    expect((await decode(baked)).ok).toBe(true);
    expect((await decode({ ...baked, bindingWeights: undefined })).ok).toBe(false);
    expect((await decode({ ...baked, bindingWeights: baked.bindingWeights?.slice(1) })).ok).toBe(
      false,
    );
    expect((await decode({ ...baked, influencesPerVertex: 6 })).ok).toBe(false);
  });

  it('supports one-switch proxy: true binding with curved shells and optional tuning', () => {
    const ctrlRest = [0, 0, 0, 1, 0, 0.2, 0, 1, 0, 1, 1, 0.2];
    const ctrlFaces = [0, 1, 3, 0, 3, 2];
    const display = createMeshBuilder({
      attributes: {
        position: Float32Array.of(0.5, 0.5, 0.14, 0.25, 0.5, 0.08, 0.75, 0.5, 0.18),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0.5, 0.5, 0.25, 0.5, 0.75, 0.5),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    const autoProxy = bakeClothSurface(guid, display, ctrlRest, ctrlFaces, {
      proxy: true,
    }).unwrap();
    expect(autoProxy.influencesPerVertex).toBe(5);
    expect(autoProxy.bindingWeights?.length).toBe(3 * 5);
    const tuned = bakeClothSurface(guid, display, ctrlRest, ctrlFaces, {
      proxy: { influences: 2, maxDistance: 0.5 },
    }).unwrap();
    expect(tuned.influencesPerVertex).toBe(2);
    expect(tuned.bindingWeights?.length).toBe(3 * 2);
  });
});
