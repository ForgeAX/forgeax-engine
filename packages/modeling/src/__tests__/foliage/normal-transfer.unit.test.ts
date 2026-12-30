import {
  copyMeshAttribute,
  copyMeshAttributeStorage,
  createBoxGeometry,
  createMeshBuilder,
  createPlaneGeometry,
  createSphereGeometry,
  interleavedMesh,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
  packVertexAttributes,
  prepareMeshData,
  withVertexColor,
} from '@forgeax/engine-geometry';
import type { VertexAttributeMap } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  bakeColorRamp,
  type EllipsoidLobe,
  transferLobeFieldNormals,
  transferNormalsFromMesh,
  transferRadialNormals,
  withNormals,
} from '../../foliage';

function assertUnitNormalsAndOrthogonalTangents(
  normals: Float32Array,
  tangents: Float32Array,
): void {
  const count = normals.length / 3;
  expect(tangents.length).toBe(count * 4);
  for (let i = 0; i < count; i++) {
    const nx = normals[i * 3] as number;
    const ny = normals[i * 3 + 1] as number;
    const nz = normals[i * 3 + 2] as number;
    expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);

    const tx = tangents[i * 4] as number;
    const ty = tangents[i * 4 + 1] as number;
    const tz = tangents[i * 4 + 2] as number;
    const tw = tangents[i * 4 + 3] as number;
    expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
    expect(Math.abs(tw)).toBe(1);
    expect(Math.abs(nx * tx + ny * ty + nz * tz)).toBeLessThan(1e-4);
  }
}

describe('normal-transfer & spatial gradient color', () => {
  describe('withNormals', () => {
    it('normalizes explicit normals, recomputes orthogonal tangents, and preserves storage mode', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const origNormals = copyMeshAttribute(box, 'normal');
      expect(origNormals).toBeDefined();
      const vertexCount = (origNormals as Float32Array).length / 3;

      const custom = new Float32Array(vertexCount * 3);
      for (let i = 0; i < vertexCount; i++) {
        custom[i * 3] = 0;
        custom[i * 3 + 1] = 3;
        custom[i * 3 + 2] = 4;
      }

      const updated = withNormals(box, custom).unwrap();
      const newNormals = copyMeshAttribute(updated, 'normal') as Float32Array;
      const newTangents = copyMeshAttribute(updated, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(newNormals, newTangents);
      for (let i = 0; i < vertexCount; i++) {
        expect(newNormals[i * 3]).toBeCloseTo(0, 5);
        expect(newNormals[i * 3 + 1]).toBeCloseTo(0.6, 5);
        expect(newNormals[i * 3 + 2]).toBeCloseTo(0.8, 5);
      }
      // Original mesh is untouched.
      expect(copyMeshAttribute(box, 'normal')).toEqual(origNormals);

      // Interleaved storage round-trip.
      const packedBox = interleavedMesh(box);
      const packedUpdated = withNormals(packedBox, custom).unwrap();
      expect(packedUpdated.attributeStorage).toBe('interleaved');
      expect(copyMeshAttribute(packedUpdated, 'normal')).toEqual(newNormals);

      // Extra channels (uv2, color, quantized skinWeight) survive both separate and interleaved round-trips.
      const uv2 = new Float32Array(vertexCount * 2);
      const color = new Float32Array(vertexCount * 4);
      const skinIndex = new Uint16Array(vertexCount * 4);
      const skinWeight = new Uint8Array(vertexCount * 4);
      for (let i = 0; i < vertexCount; i++) {
        uv2[i * 2] = i === 0 ? -0 : 0.05 + i * 0.02;
        uv2[i * 2 + 1] = 0.95 - i * 0.01;
        color[i * 4] = 0.25;
        color[i * 4 + 1] = 0.5;
        color[i * 4 + 2] = 0.75;
        color[i * 4 + 3] = 1;
        skinIndex[i * 4] = i % 3;
        skinWeight[i * 4] = 255;
      }
      const extraAttrs: VertexAttributeMap = {
        ...box.attributes,
        uv2,
        color,
        skinIndex,
        skinWeight,
      };
      const packedExtras = packInterleavedVertexAttributes(extraAttrs, vertexCount).unwrap();
      const separateWithExtras = {
        ...box,
        vertices: packedExtras.vertices,
        attributes: extraAttrs,
      };
      const separateOut = withNormals(separateWithExtras, custom).unwrap();
      expect(separateOut.attributeStorage).toBeUndefined();
      expect(separateOut.attributes.uv2).toEqual(uv2);
      expect(Object.is((separateOut.attributes.uv2 as Float32Array)[0], -0)).toBe(true);
      expect(separateOut.attributes.skinWeight).toEqual(skinWeight);
      expect(prepareMeshData(separateOut, 'with-normals-separate-extras').ok).toBe(true);

      const interleavedOut = withNormals(interleavedMesh(separateWithExtras), custom).unwrap();
      expect(interleavedOut.attributeStorage).toBe('interleaved');
      expect(
        Object.values(interleavedOut.attributes).every(
          (value) => (value as ArrayBufferView).byteLength === 0,
        ),
      ).toBe(true);
      expect(copyMeshAttribute(interleavedOut, 'uv2')).toEqual(uv2);
      expect(copyMeshAttributeStorage(interleavedOut, 'skinWeight')).toEqual(skinWeight);
      expect(prepareMeshData(interleavedOut, 'with-normals-interleaved-extras').ok).toBe(true);

      // Static-streams storage round-trip preserves attributeStorage and uv2.
      const streamAttrs: VertexAttributeMap = { ...box.attributes, uv2 };
      const streamPacked = packVertexAttributes(
        streamAttrs,
        vertexCount,
        'static-streams',
      ).unwrap();
      const streamBox = {
        ...box,
        attributeStorage: 'static-streams' as const,
        vertices: streamPacked.vertices,
        attributes: meshAttributeLayout(streamPacked.projection),
      };
      const streamOut = withNormals(streamBox, custom).unwrap();
      expect(streamOut.attributeStorage).toBe('static-streams');
      expect(copyMeshAttribute(streamOut, 'uv2')).toEqual(uv2);
      expect(copyMeshAttribute(streamOut, 'normal')).toEqual(newNormals);
      expect(prepareMeshData(streamOut, 'with-normals-static-streams').ok).toBe(true);
    });

    it('rejects wrong length, zero-length, and non-finite normals', () => {
      const plane = createPlaneGeometry(1, 1, 1, 1).unwrap();
      expect(withNormals(plane, [0, 1, 0]).ok).toBe(false);
      expect(withNormals(plane, new Float32Array(12)).ok).toBe(false);
      const bad = new Float32Array(12).fill(1);
      bad[4] = Number.NaN;
      expect(withNormals(plane, bad).ok).toBe(false);
    });
  });

  describe('transferRadialNormals', () => {
    it('transfers spherical, hemispherical, and ellipsoid normals with orthogonal tangents', () => {
      const box = createBoxGeometry(2, 2, 2).unwrap();
      const sph = transferRadialNormals(box, { mode: 'spherical' }).unwrap();
      const sphPos = copyMeshAttribute(sph, 'position') as Float32Array;
      const sphNorm = copyMeshAttribute(sph, 'normal') as Float32Array;
      const sphTan = copyMeshAttribute(sph, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(sphNorm, sphTan);

      for (let i = 0; i < sphPos.length / 3; i++) {
        const px = sphPos[i * 3] as number;
        const py = sphPos[i * 3 + 1] as number;
        const pz = sphPos[i * 3 + 2] as number;
        const len = Math.hypot(px, py, pz);
        expect(sphNorm[i * 3]).toBeCloseTo(px / len, 5);
        expect(sphNorm[i * 3 + 1]).toBeCloseTo(py / len, 5);
        expect(sphNorm[i * 3 + 2]).toBeCloseTo(pz / len, 5);
      }

      const hemi = transferRadialNormals(box, { mode: 'hemispherical' }).unwrap();
      const hemiNorm = copyMeshAttribute(hemi, 'normal') as Float32Array;
      for (let i = 0; i < hemiNorm.length / 3; i++) {
        expect(hemiNorm[i * 3 + 1]).toBeGreaterThanOrEqual(-1e-6);
      }

      const ell = transferRadialNormals(box, {
        mode: 'ellipsoid',
        radii: [2, 1, 2],
      }).unwrap();
      const ellNorm = copyMeshAttribute(ell, 'normal') as Float32Array;
      const ellTan = copyMeshAttribute(ell, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(ellNorm, ellTan);
      // On (1, 1, 1) with radii (2, 1, 2), raw ellipsoid normal is (0.25, 1, 0.25) -> |ny| > |nx|.
      expect(Math.abs(ellNorm[1] as number)).toBeGreaterThan(Math.abs(ellNorm[0] as number));
    });

    it('supports blend and upwardBias continuously from 0 to 1', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const origNorm = copyMeshAttribute(box, 'normal') as Float32Array;

      const kept = transferRadialNormals(box, { blend: 0, upwardBias: 0 }).unwrap();
      const keptNorm = copyMeshAttribute(kept, 'normal') as Float32Array;
      for (let i = 0; i < origNorm.length; i++) {
        expect(keptNorm[i]).toBeCloseTo(origNorm[i] as number, 5);
      }

      const upOnly = transferRadialNormals(box, { blend: 1, upwardBias: 1 }).unwrap();
      const upNorm = copyMeshAttribute(upOnly, 'normal') as Float32Array;
      for (let i = 0; i < upNorm.length / 3; i++) {
        expect(upNorm[i * 3]).toBeCloseTo(0, 5);
        expect(upNorm[i * 3 + 1]).toBeCloseTo(1, 5);
        expect(upNorm[i * 3 + 2]).toBeCloseTo(0, 5);
      }
    });

    it('validates invalid options', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      expect(transferRadialNormals(box, { blend: -0.1 }).ok).toBe(false);
      expect(transferRadialNormals(box, { blend: 1.5 }).ok).toBe(false);
      expect(transferRadialNormals(box, { upwardBias: Number.NaN }).ok).toBe(false);
      expect(transferRadialNormals(box, { center: [0, Number.POSITIVE_INFINITY, 0] }).ok).toBe(
        false,
      );
      expect(transferRadialNormals(box, { mode: 'ellipsoid', radii: [1, 0, 1] }).ok).toBe(false);
    });
  });

  describe('transferNormalsFromMesh', () => {
    it('transfers nearest-vertex normals from small and dense (>64 vertex) proxy meshes', () => {
      const target = createBoxGeometry(1, 1, 1).unwrap();
      // Dense proxy sphere (> 64 vertices) exercises the spatial hash grid path.
      const denseSphere = createSphereGeometry(0.9, 16, 12).unwrap();
      const transferred = transferNormalsFromMesh(target, denseSphere).unwrap();
      const pos = copyMeshAttribute(transferred, 'position') as Float32Array;
      const norm = copyMeshAttribute(transferred, 'normal') as Float32Array;
      const tan = copyMeshAttribute(transferred, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(norm, tan);

      // Every transferred normal on the cube corners should point generally outward like the sphere.
      for (let i = 0; i < pos.length / 3; i++) {
        const dotOut =
          (pos[i * 3] as number) * (norm[i * 3] as number) +
          (pos[i * 3 + 1] as number) * (norm[i * 3 + 1] as number) +
          (pos[i * 3 + 2] as number) * (norm[i * 3 + 2] as number);
        expect(dotOut).toBeGreaterThan(0.5);
      }

      // Small proxy plane (<= 64 vertices) exercises linear scan path and transfers exact +Z normal.
      const smallPlane = createPlaneGeometry(2, 2, 1, 1).unwrap();
      const fromPlane = transferNormalsFromMesh(target, smallPlane).unwrap();
      const fromPlaneNorm = copyMeshAttribute(fromPlane, 'normal') as Float32Array;
      for (let i = 0; i < fromPlaneNorm.length / 3; i++) {
        expect(fromPlaneNorm[i * 3]).toBeCloseTo(0, 5);
        expect(fromPlaneNorm[i * 3 + 1]).toBeCloseTo(0, 5);
        expect(fromPlaneNorm[i * 3 + 2]).toBeCloseTo(1, 5);
      }

      // Preserves target attributeStorage and extra uv2/color channels on transfer.
      const targetCount = (target.attributes.position as Float32Array).length / 3;
      const uv2 = new Float32Array(targetCount * 2);
      const color = new Float32Array(targetCount * 4);
      for (let i = 0; i < targetCount; i++) {
        uv2[i * 2] = 0.1 + i * 0.01;
        uv2[i * 2 + 1] = 0.8 - i * 0.01;
        color[i * 4] = 0.4;
        color[i * 4 + 1] = 0.6;
        color[i * 4 + 2] = 0.8;
        color[i * 4 + 3] = 1;
      }
      const extraTargetAttrs: VertexAttributeMap = { ...target.attributes, uv2, color };
      const packedTarget = packInterleavedVertexAttributes(extraTargetAttrs, targetCount).unwrap();
      const interleavedTarget = interleavedMesh({
        ...target,
        vertices: packedTarget.vertices,
        attributes: extraTargetAttrs,
      });
      const transferredPacked = transferNormalsFromMesh(interleavedTarget, smallPlane).unwrap();
      expect(transferredPacked.attributeStorage).toBe('interleaved');
      expect(
        Object.values(transferredPacked.attributes).every(
          (value) => (value as ArrayBufferView).byteLength === 0,
        ),
      ).toBe(true);
      expect(copyMeshAttribute(transferredPacked, 'uv2')).toEqual(uv2);
      expect(copyMeshAttribute(transferredPacked, 'color')).toEqual(color);
      expect(prepareMeshData(transferredPacked, 'transfer-interleaved-extras').ok).toBe(true);

      const streamAttrs: VertexAttributeMap = { ...target.attributes, uv2 };
      const streamPacked = packVertexAttributes(
        streamAttrs,
        targetCount,
        'static-streams',
      ).unwrap();
      const streamTarget = {
        ...target,
        attributeStorage: 'static-streams' as const,
        vertices: streamPacked.vertices,
        attributes: meshAttributeLayout(streamPacked.projection),
      };
      const transferredStream = transferNormalsFromMesh(streamTarget, smallPlane).unwrap();
      expect(transferredStream.attributeStorage).toBe('static-streams');
      expect(copyMeshAttribute(transferredStream, 'uv2')).toEqual(uv2);
      expect(prepareMeshData(transferredStream, 'transfer-stream-extras').ok).toBe(true);
    });

    it('rejects source mesh without normals or invalid blend/upwardBias', () => {
      const target = createBoxGeometry(1, 1, 1).unwrap();
      const source = createSphereGeometry(1, 8, 6).unwrap();
      expect(transferNormalsFromMesh(target, source, { blend: 2 }).ok).toBe(false);
      expect(transferNormalsFromMesh(target, source, { upwardBias: -1 }).ok).toBe(false);

      const builder = createMeshBuilder();
      builder
        .appendVertices({
          position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
          uv: new Float32Array([0, 0, 1, 0, 0, 1]),
        })
        .unwrap();
      builder.appendIndices([0, 1, 2]).unwrap();
      const noNormalMesh = {
        ...builder.build().unwrap(),
        attributes: {
          position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        },
        attributeStorage: undefined,
      };
      expect(transferNormalsFromMesh(target, noNormalMesh).ok).toBe(false);
    });
  });

  describe('transferLobeFieldNormals', () => {
    it('computes exact smooth-min ellipsoid SDF outward normals and orthogonal tangents', () => {
      const box = createBoxGeometry(2, 2, 2).unwrap();
      const singleSphereLobe: readonly EllipsoidLobe[] = [{ center: [0, 0, 0], radii: [1, 1, 1] }];
      const singleRes = transferLobeFieldNormals(box, singleSphereLobe, {
        smoothness: 0.25,
      }).unwrap();
      const singlePos = copyMeshAttribute(singleRes, 'position') as Float32Array;
      const singleNorm = copyMeshAttribute(singleRes, 'normal') as Float32Array;
      const singleTan = copyMeshAttribute(singleRes, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(singleNorm, singleTan);

      for (let i = 0; i < singlePos.length / 3; i++) {
        const px = singlePos[i * 3] as number;
        const py = singlePos[i * 3 + 1] as number;
        const pz = singlePos[i * 3 + 2] as number;
        const len = Math.hypot(px, py, pz);
        expect(singleNorm[i * 3]).toBeCloseTo(px / len, 5);
        expect(singleNorm[i * 3 + 1]).toBeCloseTo(py / len, 5);
        expect(singleNorm[i * 3 + 2]).toBeCloseTo(pz / len, 5);
      }

      // Two overlapping horizontal lobes: at the shared midpoint (0, 1, 0), gradient points cleanly +Y.
      const twoLobes: readonly EllipsoidLobe[] = [
        { center: [-1, 0, 0], radii: [1.5, 1.2, 1.2], weight: 1 },
        { center: [1, 0, 0], radii: [1.5, 1.2, 1.2], weight: 1 },
      ];
      const builder = createMeshBuilder();
      builder
        .appendVertices({
          position: new Float32Array([0, 1, 0, -2.5, 0, 0, 2.5, 0, 0]),
          uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
        })
        .unwrap();
      builder.appendIndices([0, 1, 2]).unwrap();
      const probeMesh = builder.build().unwrap();
      const lobeMesh = transferLobeFieldNormals(probeMesh, twoLobes, { smoothness: 0.4 }).unwrap();
      const lobeNorm = copyMeshAttribute(lobeMesh, 'normal') as Float32Array;
      const lobeTan = copyMeshAttribute(lobeMesh, 'tangent') as Float32Array;
      assertUnitNormalsAndOrthogonalTangents(lobeNorm, lobeTan);
      // Vertex 0 at (0, 1, 0): symmetric -> nx = 0, ny = 1, nz = 0.
      expect(lobeNorm[0]).toBeCloseTo(0, 5);
      expect(lobeNorm[1]).toBeCloseTo(1, 5);
      expect(lobeNorm[2]).toBeCloseTo(0, 5);
      // Vertex 1 at (-2.5, 0, 0): outward -X.
      expect(lobeNorm[3]).toBeCloseTo(-1, 5);
      // Vertex 2 at (2.5, 0, 0): outward +X.
      expect(lobeNorm[6]).toBeCloseTo(1, 5);

      // Blend = 0 preserves original normals; upwardBias = 1 aligns to +Y.
      const upOnly = transferLobeFieldNormals(box, twoLobes, { upwardBias: 1 }).unwrap();
      const upNorm = copyMeshAttribute(upOnly, 'normal') as Float32Array;
      for (let i = 0; i < upNorm.length / 3; i++) {
        expect(upNorm[i * 3 + 1]).toBeCloseTo(1, 5);
      }
    });

    it('rejects empty lobes, invalid radii/weight, and negative smoothness', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      expect(transferLobeFieldNormals(box, []).ok).toBe(false);
      expect(transferLobeFieldNormals(box, [{ center: [0, 0, 0], radii: [1, 0, 1] }]).ok).toBe(
        false,
      );
      expect(
        transferLobeFieldNormals(box, [{ center: [0, 0, 0], radii: [1, 1, 1], weight: 0 }]).ok,
      ).toBe(false);
      expect(
        transferLobeFieldNormals(box, [{ center: [0, 0, 0], radii: [1, 1, 1] }], {
          smoothness: -0.1,
        }).ok,
      ).toBe(false);
    });
  });

  describe('bakeColorRamp', () => {
    it('evaluates unsorted multi-stop ramps with directional axis, noise, exponent, and multiplyExisting', () => {
      const box = createBoxGeometry(2, 2, 2).unwrap();
      const ramped = bakeColorRamp(box, {
        stops: [
          { t: 1, color: [1, 1, 1, 1] },
          { t: 0, color: [0, 0, 0, 0.2] },
          { t: 0.5, color: [0.5, 0.25, 0.75, 0.6] },
        ],
        verticalWeight: 0,
        radialWeight: 0,
        axis: [1, 0, 0],
        axisWeight: 1,
      }).unwrap();
      const pos = copyMeshAttribute(ramped, 'position') as Float32Array;
      const col = copyMeshAttribute(ramped, 'color') as Float32Array;
      for (let i = 0; i < pos.length / 3; i++) {
        const x = pos[i * 3] as number;
        if (x < -0.5) {
          expect(col[i * 4]).toBeCloseTo(0, 5);
          expect(col[i * 4 + 3]).toBeCloseTo(0.2, 5);
        } else if (x > 0.5) {
          expect(col[i * 4]).toBeCloseTo(1, 5);
          expect(col[i * 4 + 3]).toBeCloseTo(1, 5);
        }
      }

      // Deterministic noise perturbation + colorFn + multiplyExisting.
      const baseTinted = withVertexColor(box, [0.5, 0.5, 0.5, 1]).unwrap();
      const fnA = bakeColorRamp(baseTinted, {
        noiseAmplitude: 0.2,
        noiseFreq: 3,
        seed: 17,
        multiplyExisting: true,
        colorFn: (s) => [s.t, s.verticalT, s.radialT, 1],
      }).unwrap();
      const fnB = bakeColorRamp(baseTinted, {
        noiseAmplitude: 0.2,
        noiseFreq: 3,
        seed: 17,
        multiplyExisting: true,
        colorFn: (s) => [s.t, s.verticalT, s.radialT, 1],
      }).unwrap();
      const colA = copyMeshAttribute(fnA, 'color') as Float32Array;
      const colB = copyMeshAttribute(fnB, 'color') as Float32Array;
      expect(colA).toEqual(colB);
      for (let i = 0; i < colA.length / 4; i++) {
        expect(colA[i * 4]).toBeLessThanOrEqual(0.5 + 1e-5);
      }
    });

    it('rejects missing stops/colorFn, insufficient stops, and invalid axis/scalars', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      expect(bakeColorRamp(box, {}).ok).toBe(false);
      expect(bakeColorRamp(box, { stops: [{ t: 0, color: [1, 1, 1] }] }).ok).toBe(false);
      expect(
        bakeColorRamp(box, {
          stops: [
            { t: 0, color: [0, 0, 0] },
            { t: 1, color: [1, 1, 1] },
          ],
          axisWeight: 1,
        }).ok,
      ).toBe(false);
      expect(
        bakeColorRamp(box, {
          stops: [
            { t: 0, color: [0, 0, 0] },
            { t: 1, color: [1, 1, 1] },
          ],
          noiseFreq: 0,
        }).ok,
      ).toBe(false);
    });

    it('preserves static-streams storage and extra uv2 channel', () => {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const count = (box.attributes.position as Float32Array).length / 3;
      const uv2 = new Float32Array(count * 2);
      for (let i = 0; i < uv2.length; i++) uv2[i] = i * 0.0625;
      const packed = packVertexAttributes(
        { ...box.attributes, uv2 },
        count,
        'static-streams',
      ).unwrap();
      const streamBox = {
        ...box,
        attributeStorage: 'static-streams' as const,
        vertices: packed.vertices,
        attributes: meshAttributeLayout(packed.projection),
      };
      const baked = bakeColorRamp(streamBox, {
        stops: [
          { t: 0, color: [0.2, 0.3, 0.4] },
          { t: 1, color: [0.8, 0.7, 0.6] },
        ],
      }).unwrap();
      expect(baked.attributeStorage).toBe('static-streams');
      expect(
        Object.values(baked.attributes).every(
          (value) => (value as ArrayBufferView).byteLength === 0,
        ),
      ).toBe(true);
      expect(Array.from(copyMeshAttribute(baked, 'uv2') as Float32Array)).toEqual(Array.from(uv2));
      expect((copyMeshAttribute(baked, 'color') as Float32Array).length).toBe(count * 4);
      expect(prepareMeshData(baked, 'baked-static-streams').ok).toBe(true);
    });
  });
});
