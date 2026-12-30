import {
  copyMeshAttribute,
  copyMeshAttributeStorage,
  createBoxGeometry,
  createCylinderGeometry,
  createSphereGeometry,
  createTorusGeometry,
  deriveVertexLayoutProjection,
  interleavedMesh,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
  packVertexAttributes,
  prepareMeshData,
} from '@forgeax/engine-geometry';
import type { MeshAsset, VertexAttributeMap } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { displaceGeometry, projectBoxUvs, recomputeNormals, remapBoxFaceUvs } from '../../foliage';

function expectOutwardWinding(mesh: MeshAsset): void {
  const position = mesh.attributes.position as Float32Array;
  const normal = mesh.attributes.normal as Float32Array;
  const tangent = mesh.attributes.tangent as Float32Array | undefined;
  const indices = mesh.indices;
  expect(position).toBeInstanceOf(Float32Array);
  expect(normal).toBeInstanceOf(Float32Array);
  expect(indices).toBeDefined();
  if (!indices) return;
  for (let v = 0; v < position.length / 3; v++) {
    const nx = normal[v * 3] as number;
    const ny = normal[v * 3 + 1] as number;
    const nz = normal[v * 3 + 2] as number;
    expect(Math.abs(Math.hypot(nx, ny, nz) - 1)).toBeLessThan(1e-4);
    if (tangent) {
      const tx = tangent[v * 4] as number;
      const ty = tangent[v * 4 + 1] as number;
      const tz = tangent[v * 4 + 2] as number;
      expect(Math.abs(Math.hypot(tx, ty, tz) - 1)).toBeLessThan(1e-4);
      expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-3);
      expect(Math.abs(tangent[v * 4 + 3] as number)).toBe(1);
    }
  }
}

describe('recomputeNormals and displaceGeometry', () => {
  it('recomputes smooth and crease-angle normals with tangents and AABB without mutating inputs', () => {
    const box = createBoxGeometry(2, 2, 2, 2, 2, 2).unwrap();
    const origPos = Array.from(box.attributes.position as Float32Array);

    // Smooth mode averages normals across the 90-degree box edges.
    const smoothBox = recomputeNormals(box).unwrap();
    expect(Array.from(box.attributes.position as Float32Array)).toEqual(origPos);
    const sNorm = smoothBox.attributes.normal as Float32Array;
    let diagonalCorners = 0;
    for (let v = 0; v < sNorm.length / 3; v++) {
      const nx = Math.abs(sNorm[v * 3] as number);
      const ny = Math.abs(sNorm[v * 3 + 1] as number);
      const nz = Math.abs(sNorm[v * 3 + 2] as number);
      if (nx > 0.4 && ny > 0.4 && nz > 0.4) diagonalCorners++;
    }
    expect(diagonalCorners).toBeGreaterThan(0);

    // Crease mode (45 deg) keeps 90-degree box edges crisp.
    const crispBox = recomputeNormals(box, { creaseAngleRad: Math.PI / 4 }).unwrap();
    expectOutwardWinding(crispBox);
    const cNorm = crispBox.attributes.normal as Float32Array;
    for (let v = 0; v < cNorm.length / 3; v++) {
      const maxAxis = Math.max(
        Math.abs(cNorm[v * 3] as number),
        Math.abs(cNorm[v * 3 + 1] as number),
        Math.abs(cNorm[v * 3 + 2] as number),
      );
      expect(maxAxis).toBeCloseTo(1, 5);
    }

    // Shared indexed sphere split at creaseAngleRad = 0 produces flat facet normals.
    const sphere = createSphereGeometry(1, 8, 6).unwrap();
    const flatSphere = recomputeNormals(sphere, { creaseAngleRad: 0 }).unwrap();
    expectOutwardWinding(flatSphere);
    expect((flatSphere.attributes.position as Float32Array).length).toBeGreaterThan(
      (sphere.attributes.position as Float32Array).length,
    );

    expect(recomputeNormals(box, { creaseAngleRad: -0.1 }).ok).toBe(false);
    expect(recomputeNormals(box, { creaseAngleRad: 4 }).ok).toBe(false);
  });

  it('displaces indexed and non-indexed meshes via return or in-place callback and updates normals/AABB', () => {
    const inputs = [
      createBoxGeometry(2, 2, 2, 4, 4, 4).unwrap(),
      createSphereGeometry(1, 16, 12).unwrap(),
      createCylinderGeometry(0.4, 0.5, 1.2, 16, 4).unwrap(),
      createTorusGeometry(0.8, 0.25, 12, 20).unwrap(),
    ];

    for (const src of inputs) {
      const before = Array.from(src.attributes.position as Float32Array);
      const out = displaceGeometry(src, (p) => {
        const wave = 0.08 * Math.sin(p[0] * 3 + p[1] * 2);
        return [p[0], p[1] + wave, p[2]];
      }).unwrap();
      expectOutwardWinding(out);
      expect(Array.from(src.attributes.position as Float32Array)).toEqual(before);
    }

    // In-place mutation callback updates AABB cleanly.
    const sphere = createSphereGeometry(1, 16, 12).unwrap();
    const stretched = displaceGeometry(sphere, (p) => {
      p[1] *= 2;
    }).unwrap();
    expectOutwardWinding(stretched);
    const aabb = stretched.aabb as Float32Array;
    expect(aabb[1]).toBeCloseTo(-2, 4);
    expect(aabb[4]).toBeCloseTo(2, 4);

    // Non-finite displacement rejected with pointIndex diagnostic.
    const bad = displaceGeometry(sphere, (p, _n, _uv, i) => (i === 5 ? [NaN, p[1], p[2]] : p));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain('pointIndex=5');
  });
});

describe('remapBoxFaceUvs', () => {
  it('remaps selected box faces to atlas sub-rects and recomputes tangents without mutating input', () => {
    const box = createBoxGeometry(1, 2, 0.4, 2, 3, 1).unwrap();
    const origUv = Array.from(box.attributes.uv as Float32Array);

    const book = remapBoxFaceUvs(box, {
      '+z': [0.0, 0.0, 0.5, 1.0], // front cover
      '-x': [0.5, 0.0, 0.65, 1.0], // book spine
      '-z': [1.0, 0.0, 0.65, 1.0], // horizontally flipped back cover
    }).unwrap();
    expectOutwardWinding(book);
    expect(Array.from(box.attributes.uv as Float32Array)).toEqual(origUv);

    const norm = book.attributes.normal as Float32Array;
    const uv = book.attributes.uv as Float32Array;
    let sawSpine = false;
    let sawTop = false;
    for (let v = 0; v < norm.length / 3; v++) {
      const nx = norm[v * 3] as number;
      const ny = norm[v * 3 + 1] as number;
      const nz = norm[v * 3 + 2] as number;
      const u = uv[v * 2] as number;
      const w = uv[v * 2 + 1] as number;
      if (nz > 0.9) {
        expect(u).toBeGreaterThanOrEqual(-1e-5);
        expect(u).toBeLessThanOrEqual(0.5 + 1e-5);
      } else if (nx < -0.9) {
        sawSpine = true;
        expect(u).toBeGreaterThanOrEqual(0.5 - 1e-5);
        expect(u).toBeLessThanOrEqual(0.65 + 1e-5);
      } else if (ny > 0.9) {
        sawTop = true;
        expect(u).toBeGreaterThanOrEqual(-1e-5);
        expect(u).toBeLessThanOrEqual(1 + 1e-5);
        expect(w).toBeGreaterThanOrEqual(-1e-5);
        expect(w).toBeLessThanOrEqual(1 + 1e-5);
      }
    }
    expect(sawSpine).toBe(true);
    expect(sawTop).toBe(true);

    // Rejects degenerate zero-width/zero-height rects.
    expect(remapBoxFaceUvs(box, { '+x': [0.5, 0, 0.5, 1] }).ok).toBe(false);
    expect(remapBoxFaceUvs(box, { '+y': [0, 0.2, 1, 0.2] }).ok).toBe(false);
  });
});

function bytesOf(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function buildBoxWithExtraAttributes(): {
  readonly mesh: MeshAsset;
  readonly uv2: Float32Array;
  readonly uv3: Float32Array;
  readonly color: Float32Array;
  readonly skinIndex: Uint16Array;
  readonly skinWeight: Uint8Array;
  readonly customWeight: Float32Array;
} {
  const base = createBoxGeometry(1, 1, 1).unwrap();
  const vertexCount = (base.attributes.position as Float32Array).length / 3;
  const uv2 = new Float32Array(vertexCount * 2);
  const uv3 = new Float32Array(vertexCount * 2);
  const color = new Float32Array(vertexCount * 4);
  const skinIndex = new Uint16Array(vertexCount * 4);
  const skinWeight = new Uint8Array(vertexCount * 4);
  const customWeight = new Float32Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    uv2[i * 2] = i === 0 ? -0 : 0.1 + i * 0.03;
    uv2[i * 2 + 1] = 0.9 - i * 0.02;
    uv3[i * 2] = 0.25 + i * 0.01;
    uv3[i * 2 + 1] = 0.75 - i * 0.015;
    color[i * 4] = i / vertexCount;
    color[i * 4 + 1] = 0.5;
    color[i * 4 + 2] = 1 - i / vertexCount;
    color[i * 4 + 3] = 1;
    skinIndex[i * 4] = i % 4;
    skinIndex[i * 4 + 1] = (i + 1) % 4;
    skinWeight[i * 4] = 200;
    skinWeight[i * 4 + 1] = 55;
    customWeight[i * 2] = i * 0.25;
    customWeight[i * 2 + 1] = -0.5 - i * 0.125;
  }
  const attributes = {
    ...base.attributes,
    uv2,
    uv3,
    color,
    skinIndex,
    skinWeight,
    customWeight,
  } as VertexAttributeMap;
  const packed = packInterleavedVertexAttributes(attributes, vertexCount).unwrap();
  return {
    mesh: {
      ...base,
      vertices: packed.vertices,
      attributes,
    },
    uv2,
    uv3,
    color,
    skinIndex,
    skinWeight,
    customWeight,
  };
}

function buildStaticStreamBoxWithUv2(): { readonly mesh: MeshAsset; readonly uv2: Float32Array } {
  const base = createBoxGeometry(1, 1, 1).unwrap();
  const vertexCount = (base.attributes.position as Float32Array).length / 3;
  const uv2 = new Float32Array(vertexCount * 2);
  for (let i = 0; i < uv2.length; i++) uv2[i] = (i + 1) * 0.03125;
  const attributes: VertexAttributeMap = { ...base.attributes, uv2 };
  const packed = packVertexAttributes(attributes, vertexCount, 'static-streams').unwrap();
  expect(packed.projection.streams).toBeDefined();
  return {
    mesh: {
      ...base,
      attributeStorage: 'static-streams',
      vertices: packed.vertices,
      attributes: meshAttributeLayout(packed.projection),
    },
    uv2,
  };
}

describe('attributeStorage and lossless channel preservation', () => {
  it('preserves interleaved layout without duplicating attributes in recomputeNormals and displaceGeometry', () => {
    const base = createBoxGeometry(1, 1, 1).unwrap();
    const packedBox = interleavedMesh(base);
    const vertexCount = 24;
    const stride = deriveVertexLayoutProjection(packedBox.attributes).arrayStride / 4;
    expect(packedBox.attributeStorage).toBe('interleaved');
    expect(packedBox.vertices.length).toBe(vertexCount * stride);

    for (const out of [
      recomputeNormals(packedBox).unwrap(),
      displaceGeometry(packedBox, (p) => [p[0], p[1] + 0.05, p[2]]).unwrap(),
    ]) {
      expect(out.attributeStorage).toBe('interleaved');
      expect(out.vertices.length).toBe(vertexCount * stride);
      expect(
        Object.values(out.attributes).every((value) => (value as ArrayBufferView).byteLength === 0),
      ).toBe(true);
      expect(prepareMeshData(out, 'interleaved-recompute').ok).toBe(true);
    }

    // Crease-splitting on an interleaved shared sphere must also keep interleaved layout and uv2.
    const sphere = createSphereGeometry(1, 8, 6).unwrap();
    const sCount = (sphere.attributes.position as Float32Array).length / 3;
    const sUv2 = new Float32Array(sCount * 2);
    for (let i = 0; i < sCount; i++) {
      sUv2[i * 2] = (i % 7) * 0.1;
      sUv2[i * 2 + 1] = Math.floor(i / 7) * 0.1;
    }
    const sAttrs: VertexAttributeMap = { ...sphere.attributes, uv2: sUv2 };
    const sPacked = packInterleavedVertexAttributes(sAttrs, sCount).unwrap();
    const interleavedSphere = interleavedMesh({
      ...sphere,
      vertices: sPacked.vertices,
      attributes: sAttrs,
    });
    const flatSphere = recomputeNormals(interleavedSphere, { creaseAngleRad: 0 }).unwrap();
    const flatStride = deriveVertexLayoutProjection(flatSphere.attributes).arrayStride / 4;
    const flatCount = flatSphere.submeshes[0]?.vertexCount ?? 0;
    expect(flatCount).toBeGreaterThan(sCount);
    expect(flatSphere.attributeStorage).toBe('interleaved');
    expect(flatSphere.vertices.length).toBe(flatCount * flatStride);
    expect(flatSphere.attributes.uv2).toBeDefined();
    expect((flatSphere.attributes.uv2 as Float32Array).byteLength).toBe(0);
    expect(
      Object.values(flatSphere.attributes).every(
        (value) => (value as ArrayBufferView).byteLength === 0,
      ),
    ).toBe(true);
    expect(prepareMeshData(flatSphere, 'interleaved-split-sphere').ok).toBe(true);
    const outPos = copyMeshAttribute(flatSphere, 'position') as Float32Array;
    const outUv = copyMeshAttribute(flatSphere, 'uv') as Float32Array;
    const outUv2 = copyMeshAttribute(flatSphere, 'uv2') as Float32Array;
    const srcPos = sphere.attributes.position as Float32Array;
    const srcUv = sphere.attributes.uv as Float32Array;
    for (let v = 0; v < flatCount; v++) {
      let matched = -1;
      for (let ov = 0; ov < sCount; ov++) {
        if (
          outPos[v * 3] === srcPos[ov * 3] &&
          outPos[v * 3 + 1] === srcPos[ov * 3 + 1] &&
          outPos[v * 3 + 2] === srcPos[ov * 3 + 2] &&
          outUv[v * 2] === srcUv[ov * 2] &&
          outUv[v * 2 + 1] === srcUv[ov * 2 + 1]
        ) {
          matched = ov;
          break;
        }
      }
      expect(matched).toBeGreaterThanOrEqual(0);
      expect(outUv2[v * 2]).toBe(sUv2[matched * 2]);
      expect(outUv2[v * 2 + 1]).toBe(sUv2[matched * 2 + 1]);
    }
  });

  it('forwards uv2, uv3, color, skin, and custom attributes byte-for-byte in separate mode', () => {
    const fixture = buildBoxWithExtraAttributes();
    const out = recomputeNormals(fixture.mesh).unwrap();
    expect(out.attributeStorage).toBeUndefined();
    expect(bytesOf(out.attributes.uv2 as Float32Array)).toEqual(bytesOf(fixture.uv2));
    expect(Object.is((out.attributes.uv2 as Float32Array)[0], -0)).toBe(true);
    expect(bytesOf(out.attributes.uv3 as Float32Array)).toEqual(bytesOf(fixture.uv3));
    expect(bytesOf(out.attributes.color as Float32Array)).toEqual(bytesOf(fixture.color));
    expect(bytesOf(out.attributes.skinIndex as Uint16Array)).toEqual(bytesOf(fixture.skinIndex));
    expect(bytesOf(out.attributes.skinWeight as Uint8Array)).toEqual(bytesOf(fixture.skinWeight));
    expect(
      bytesOf((out.attributes as Record<string, Float32Array>).customWeight as Float32Array),
    ).toEqual(bytesOf(fixture.customWeight));
    expect(prepareMeshData(out, 'separate-extras').ok).toBe(true);

    // Split path on separate box with creaseAngleRad = 0 also preserves custom + uv2 + skin bytes.
    const splitOut = recomputeNormals(fixture.mesh, { creaseAngleRad: 0 }).unwrap();
    expect(splitOut.attributeStorage).toBeUndefined();
    expect(splitOut.attributes.uv2).toBeDefined();
    expect(splitOut.attributes.uv3).toBeDefined();
    expect(splitOut.attributes.skinWeight).toBeInstanceOf(Uint8Array);
    expect((splitOut.attributes as Record<string, Float32Array>).customWeight).toBeInstanceOf(
      Float32Array,
    );
    expect(prepareMeshData(splitOut, 'separate-split-extras').ok).toBe(true);
    // Verify negative zero in uv2 survived byte-for-byte on vertex 0's split copy.
    const sPos = splitOut.attributes.position as Float32Array;
    const sUv2 = splitOut.attributes.uv2 as Float32Array;
    const srcPos = fixture.mesh.attributes.position as Float32Array;
    let foundNegZero = false;
    for (let v = 0; v < sPos.length / 3; v++) {
      if (
        sPos[v * 3] === srcPos[0] &&
        sPos[v * 3 + 1] === srcPos[1] &&
        sPos[v * 3 + 2] === srcPos[2] &&
        Object.is(sUv2[v * 2], -0)
      ) {
        foundNegZero = true;
      }
    }
    expect(foundNegZero).toBe(true);

    // Interleaved round-trip of canonical extras (including quantized Uint8 skinWeight).
    const canonicalAttrs: VertexAttributeMap = {
      position: fixture.mesh.attributes.position,
      normal: fixture.mesh.attributes.normal,
      uv: fixture.mesh.attributes.uv,
      tangent: fixture.mesh.attributes.tangent,
      uv2: fixture.uv2,
      uv3: fixture.uv3,
      color: fixture.color,
      skinIndex: fixture.skinIndex,
      skinWeight: fixture.skinWeight,
    };
    const cPacked = packInterleavedVertexAttributes(canonicalAttrs, 24).unwrap();
    const interleavedExtras = interleavedMesh({
      ...fixture.mesh,
      vertices: cPacked.vertices,
      attributes: canonicalAttrs,
    });
    const outInterleaved = recomputeNormals(interleavedExtras).unwrap();
    expect(outInterleaved.attributeStorage).toBe('interleaved');
    expect(bytesOf(copyMeshAttribute(outInterleaved, 'uv2') as Float32Array)).toEqual(
      bytesOf(fixture.uv2),
    );
    expect(bytesOf(copyMeshAttribute(outInterleaved, 'uv3') as Float32Array)).toEqual(
      bytesOf(fixture.uv3),
    );
    expect(bytesOf(copyMeshAttributeStorage(outInterleaved, 'skinWeight') as Uint8Array)).toEqual(
      bytesOf(fixture.skinWeight),
    );
    expect(prepareMeshData(outInterleaved, 'interleaved-extras').ok).toBe(true);
  });

  it('preserves static-streams storage and extra channels in recomputeNormals, displaceGeometry, and remapBoxFaceUvs', () => {
    const streamFixture = buildStaticStreamBoxWithUv2();
    const faceRects = { '+z': [0, 0, 0.5, 1] as const };

    for (const out of [
      recomputeNormals(streamFixture.mesh).unwrap(),
      displaceGeometry(streamFixture.mesh, (p) => [p[0], p[1] + 0.02, p[2]]).unwrap(),
      remapBoxFaceUvs(streamFixture.mesh, faceRects).unwrap(),
    ]) {
      expect(out.attributeStorage).toBe('static-streams');
      expect(
        Object.values(out.attributes).every((value) => (value as ArrayBufferView).byteLength === 0),
      ).toBe(true);
      expect(bytesOf(copyMeshAttribute(out, 'uv2') as Float32Array)).toEqual(
        bytesOf(streamFixture.uv2),
      );
      expect(prepareMeshData(out, 'static-streams-op').ok).toBe(true);
    }

    // Separate and interleaved remapBoxFaceUvs preserve all extra channels too.
    const extraFixture = buildBoxWithExtraAttributes();
    const remappedSep = remapBoxFaceUvs(extraFixture.mesh, faceRects).unwrap();
    expect(remappedSep.attributeStorage).toBeUndefined();
    expect(bytesOf(remappedSep.attributes.uv2 as Float32Array)).toEqual(bytesOf(extraFixture.uv2));
    expect(bytesOf(remappedSep.attributes.uv3 as Float32Array)).toEqual(bytesOf(extraFixture.uv3));
    expect(bytesOf(remappedSep.attributes.skinWeight as Uint8Array)).toEqual(
      bytesOf(extraFixture.skinWeight),
    );
    expect(
      bytesOf(
        (remappedSep.attributes as Record<string, Float32Array>).customWeight as Float32Array,
      ),
    ).toEqual(bytesOf(extraFixture.customWeight));
    expect(prepareMeshData(remappedSep, 'remap-separate-extras').ok).toBe(true);

    const interleavedBox = interleavedMesh(createBoxGeometry(1, 1, 1).unwrap());
    const remappedPacked = remapBoxFaceUvs(interleavedBox, faceRects).unwrap();
    expect(remappedPacked.attributeStorage).toBe('interleaved');
    expect(
      Object.values(remappedPacked.attributes).every(
        (value) => (value as ArrayBufferView).byteLength === 0,
      ),
    ).toBe(true);
    expect(prepareMeshData(remappedPacked, 'remap-interleaved').ok).toBe(true);
  });
});

describe('projectBoxUvs (F08)', () => {
  it('supports dual-axis scale units, offset, alignAxis, origin, and tangent recomputation', () => {
    const beam = createBoxGeometry(6, 1, 2).unwrap();
    const out = projectBoxUvs(beam, {
      scale: [2, 3],
      scaleUnit: 'metersPerUv',
      offset: [0.25, -0.5],
      alignAxis: 'longest',
      origin: 'aabb-min',
    }).unwrap();
    expectOutwardWinding(out);
    const pos = out.attributes.position as Float32Array;
    const norm = out.attributes.normal as Float32Array;
    const uv = out.attributes.uv as Float32Array;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < pos.length / 3; i++) {
      if ((norm[i * 3 + 2] as number) > 0.9) {
        const u = uv[i * 2] as number;
        const v = uv[i * 2 + 1] as number;
        minU = Math.min(minU, u);
        maxU = Math.max(maxU, u);
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
      }
    }
    // Longest axis is X (6m); on +Z face u = -y (1m / 2 = 0.5), v = +x (6m / 3 = 2.0).
    expect(minU).toBeCloseTo(0.25, 5);
    expect(maxU).toBeCloseTo(0.75, 5);
    expect(minV).toBeCloseTo(-0.5, 5);
    expect(maxV).toBeCloseTo(1.5, 5);

    const inv = projectBoxUvs(beam, {
      scale: [2, 3],
      scaleUnit: 'uvPerMeter',
      alignAxis: 'x',
      origin: 'origin',
    }).unwrap();
    const invUv = inv.attributes.uv as Float32Array;
    const invNorm = inv.attributes.normal as Float32Array;
    let invMinV = Infinity;
    let invMaxV = -Infinity;
    for (let i = 0; i < invNorm.length / 3; i++) {
      if ((invNorm[i * 3 + 2] as number) > 0.9) {
        invMinV = Math.min(invMinV, invUv[i * 2 + 1] as number);
        invMaxV = Math.max(invMaxV, invUv[i * 2 + 1] as number);
      }
    }
    expect(invMinV).toBeCloseTo(-9, 5);
    expect(invMaxV).toBeCloseTo(9, 5);
  });

  it('splits vertices along cube-face seams and preserves extra channels and static-streams', () => {
    const sphere = createSphereGeometry(1, 16, 10).unwrap();
    const projected = projectBoxUvs(sphere, { scale: 1, origin: 'aabb-min' }).unwrap();
    expect((projected.attributes.position as Float32Array).length).toBeGreaterThan(
      (sphere.attributes.position as Float32Array).length,
    );
    expectOutwardWinding(projected);
    expect(prepareMeshData(projected, 'projected-sphere').ok).toBe(true);

    const streamFixture = buildStaticStreamBoxWithUv2();
    const streamOut = projectBoxUvs(streamFixture.mesh, {
      scale: [0.5, 2],
      scaleUnit: 'uvPerMeter',
      alignAxis: 'z',
      origin: [0.1, 0.2, 0.3],
    }).unwrap();
    expect(streamOut.attributeStorage).toBe('static-streams');
    expect(
      Object.values(streamOut.attributes).every(
        (value) => (value as ArrayBufferView).byteLength === 0,
      ),
    ).toBe(true);
    expect(bytesOf(copyMeshAttribute(streamOut, 'uv2') as Float32Array)).toEqual(
      bytesOf(streamFixture.uv2),
    );
    expect(prepareMeshData(streamOut, 'projected-static-streams').ok).toBe(true);

    const extraFixture = buildBoxWithExtraAttributes();
    const uv1Out = projectBoxUvs(extraFixture.mesh, {
      scale: 2,
      channel: 'uv1',
    }).unwrap();
    expect(bytesOf(uv1Out.attributes.uv2 as Float32Array)).toEqual(bytesOf(extraFixture.uv2));
    expect(bytesOf(uv1Out.attributes.skinWeight as Uint8Array)).toEqual(
      bytesOf(extraFixture.skinWeight),
    );
    expect(uv1Out.attributes.uv1).toBeDefined();
    expect(bytesOf(uv1Out.attributes.tangent as Float32Array)).toEqual(
      bytesOf(extraFixture.mesh.attributes.tangent as Float32Array),
    );
  });

  it('rejects invalid scale, scaleUnit, offset, alignAxis, origin, and channel', () => {
    const box = createBoxGeometry(1, 1, 1).unwrap();
    expect(projectBoxUvs(box, { scale: 0 }).ok).toBe(false);
    expect(projectBoxUvs(box, { scale: [1, -1] }).ok).toBe(false);
    expect(projectBoxUvs(box, { scaleUnit: 'bad' as 'metersPerUv' }).ok).toBe(false);
    expect(projectBoxUvs(box, { offset: [Number.NaN, 0] }).ok).toBe(false);
    expect(projectBoxUvs(box, { alignAxis: 'w' as 'x' }).ok).toBe(false);
    expect(projectBoxUvs(box, { origin: [0, Number.POSITIVE_INFINITY, 0] }).ok).toBe(false);
    expect(projectBoxUvs(box, { channel: 'uv2' as 'uv' }).ok).toBe(false);
  });
});
