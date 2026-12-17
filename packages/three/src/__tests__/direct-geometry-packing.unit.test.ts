import {
  BufferAttribute,
  BufferGeometry,
  DataUtils,
  Float16BufferAttribute,
  InterleavedBuffer,
  InterleavedBufferAttribute,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import {
  type CustomAttrPackSlot,
  packCustomAttrsToFloat32,
  packGeometryVertices,
} from '../direct/direct-geometry-packing.js';

type ReadableAttr = BufferAttribute | InterleavedBufferAttribute;

function readAttr(geometry: BufferGeometry, name: string): ReadableAttr | undefined {
  return geometry.getAttribute(name) as ReadableAttr | undefined;
}

function updateBounds(
  bMin: [number, number, number],
  bMax: [number, number, number],
  px: number,
  py: number,
  pz: number,
): void {
  if (px < bMin[0]) bMin[0] = px;
  if (py < bMin[1]) bMin[1] = py;
  if (pz < bMin[2]) bMin[2] = pz;
  if (px > bMax[0]) bMax[0] = px;
  if (py > bMax[1]) bMax[1] = py;
  if (pz > bMax[2]) bMax[2] = pz;
}

function writeReferenceVertexAux(
  out: Float32Array,
  base: number,
  i: number,
  norm: ReadableAttr | undefined,
  col: ReadableAttr | undefined,
  triCol: ReadableAttr | undefined,
  uv: ReadableAttr | undefined,
  tan: ReadableAttr | undefined,
): void {
  const nSrc = col ?? norm;
  out[base + 3] = nSrc !== undefined ? nSrc.getX(i) : 0;
  out[base + 4] = nSrc !== undefined ? nSrc.getY(i) : 0;
  out[base + 5] = nSrc !== undefined ? nSrc.getZ(i) : 0;
  out[base + 6] = uv !== undefined ? uv.getX(i) : 0;
  out[base + 7] = uv !== undefined ? uv.getY(i) : 0;
  if (tan !== undefined) {
    out[base + 8] = tan.getX(i);
    out[base + 9] = tan.getY(i);
    out[base + 10] = tan.getZ(i);
    out[base + 11] = tan.itemSize >= 4 ? tan.getW(i) : 1;
  } else if (triCol !== undefined) {
    out[base + 8] = triCol.getX(i);
    out[base + 9] = triCol.getY(i);
    out[base + 10] = triCol.getZ(i);
    out[base + 11] = triCol.itemSize >= 4 ? 3 + Math.max(0, Math.min(1, triCol.getW(i))) : 2;
  }
  if (col !== undefined) {
    out[base + 8] = col.itemSize >= 4 ? col.getW(i) : 1;
    out[base + 11] = -1;
  }
}

function writeReferenceVertexSkin(
  out: Float32Array,
  base: number,
  i: number,
  skinIdx: ReadableAttr | undefined,
  skinWgt: ReadableAttr | undefined,
): void {
  if (skinIdx !== undefined) {
    out[base + 12] = skinIdx.getX(i);
    out[base + 13] = skinIdx.getY(i);
    out[base + 14] = skinIdx.getZ(i);
    out[base + 15] = skinIdx.getW(i);
  }
  if (skinWgt !== undefined) {
    out[base + 16] = skinWgt.getX(i);
    out[base + 17] = skinWgt.getY(i);
    out[base + 18] = skinWgt.getZ(i);
    out[base + 19] = skinWgt.getW(i);
  }
}

function packReferenceVertices(
  geometry: BufferGeometry,
  skinned: boolean,
  primitiveTopology: 'triangle-list' | 'line-list' = 'triangle-list',
  uvChannel = 0,
): {
  readonly vertices: Float32Array;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
} {
  const pos = geometry.getAttribute('position') as ReadableAttr;
  const norm = readAttr(geometry, 'normal');
  const colorAttr = readAttr(geometry, 'color');
  const col = primitiveTopology !== 'triangle-list' ? colorAttr : undefined;
  const triCol = primitiveTopology === 'triangle-list' ? colorAttr : undefined;
  const uv = readAttr(geometry, uvChannel > 0 ? `uv${uvChannel}` : 'uv');
  const tan = readAttr(geometry, 'tangent');
  const skinIdx = skinned ? readAttr(geometry, 'skinIndex') : undefined;
  const skinWgt = skinned ? readAttr(geometry, 'skinWeight') : undefined;
  const stride = skinned ? 20 : 12;
  const count = pos.count;
  const out = new Float32Array(count * stride);
  const bMin: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const bMax: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    updateBounds(bMin, bMax, px, py, pz);
    writeReferenceVertexAux(out, base, i, norm, col, triCol, uv, tan);
    if (skinned) {
      writeReferenceVertexSkin(out, base, i, skinIdx, skinWgt);
    }
  }
  return { vertices: out, boundsMin: bMin, boundsMax: bMax };
}

describe('direct-geometry-packing typed fast path parity', () => {
  it('matches Three.js BufferAttribute getters bit-for-bit across quantized, tangent, color, uvChannel, and line-list geometries', () => {
    const count = 2055; // Spans multiple L1 chunks (1024) + tail
    const posArr = new Float32Array(count * 3);
    const normI8 = new Int8Array(count * 3);
    const uvU16 = new Uint16Array(count * 2);
    const uv1F32 = new Float32Array(count * 2);
    const colU8 = new Uint8Array(count * 4);
    const tanF32 = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      posArr[i * 3] = Math.sin(i * 0.13) * 100;
      posArr[i * 3 + 1] = Math.cos(i * 0.07) * 50;
      posArr[i * 3 + 2] = (i - 1000) * 0.25;
      // Include -128 edge case to verify signed normalized clamp to -1
      normI8[i * 3] = i === 0 ? -128 : ((i * 19) % 255) - 127;
      normI8[i * 3 + 1] = ((i * 31) % 255) - 127;
      normI8[i * 3 + 2] = ((i * 47) % 255) - 127;
      uvU16[i * 2] = (i * 257) & 0xffff;
      uvU16[i * 2 + 1] = (65535 - i * 17) & 0xffff;
      uv1F32[i * 2] = i * 0.001;
      uv1F32[i * 2 + 1] = 1 - i * 0.001;
      colU8[i * 4] = i & 0xff;
      colU8[i * 4 + 1] = (i * 3) & 0xff;
      colU8[i * 4 + 2] = (i * 7) & 0xff;
      colU8[i * 4 + 3] = (255 - (i & 0xff)) & 0xff;
      tanF32[i * 4] = 1;
      tanF32[i * 4 + 1] = 0;
      tanF32[i * 4 + 2] = 0;
      tanF32[i * 4 + 3] = i % 2 === 0 ? 1 : -1;
    }

    // 1. Triangle-list with quantized Int8 normal, Uint16 UV, and normalized Uint8 RGBA color
    const geoColor = new BufferGeometry();
    geoColor.setAttribute('position', new BufferAttribute(posArr, 3));
    geoColor.setAttribute('normal', new BufferAttribute(normI8, 3, true));
    geoColor.setAttribute('uv', new BufferAttribute(uvU16, 2, true));
    geoColor.setAttribute('uv1', new BufferAttribute(uv1F32, 2));
    geoColor.setAttribute('color', new BufferAttribute(colU8, 4, true));
    const packedColor = packGeometryVertices(geoColor, false, 'triangle-list');
    const refColor = packReferenceVertices(geoColor, false, 'triangle-list');
    expect(packedColor.vertices).toEqual(refColor.vertices);
    expect(packedColor.boundsMin).toEqual(refColor.boundsMin);
    expect(packedColor.boundsMax).toEqual(refColor.boundsMax);

    // 1b. Non-zero uvChannel (uv1)
    const packedUv1 = packGeometryVertices(geoColor, false, 'triangle-list', undefined, 1);
    const refUv1 = packReferenceVertices(geoColor, false, 'triangle-list', 1);
    expect(packedUv1.vertices).toEqual(refUv1.vertices);

    // 2. Triangle-list with Float32 tangent (itemSize 4) + missing normal (must write 0,0,0)
    const geoTan = new BufferGeometry();
    geoTan.setAttribute('position', new BufferAttribute(posArr, 3));
    geoTan.setAttribute('tangent', new BufferAttribute(tanF32, 4));
    const packedTan = packGeometryVertices(geoTan, false, 'triangle-list');
    const refTan = packReferenceVertices(geoTan, false, 'triangle-list');
    expect(packedTan.vertices).toEqual(refTan.vertices);

    // 3. Line-list with normalized Uint8 RGBA vertex color (verifies alpha in slot 8 and -1 in slot 11)
    const geoLine = new BufferGeometry();
    geoLine.setAttribute('position', new BufferAttribute(posArr, 3));
    geoLine.setAttribute('color', new BufferAttribute(colU8, 4, true));
    const packedLine = packGeometryVertices(geoLine, false, 'line-list');
    const refLine = packReferenceVertices(geoLine, false, 'line-list');
    expect(packedLine.vertices).toEqual(refLine.vertices);
  });

  it('matches Three.js getters for InterleavedBufferAttribute and skinned meshes', () => {
    const count = 1300;
    const interleavedArr = new Float32Array(count * 8);
    const skinIdxU16 = new Uint16Array(count * 4);
    const skinWgtU8 = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const o = i * 8;
      interleavedArr[o] = i * 0.1;
      interleavedArr[o + 1] = -i * 0.2;
      interleavedArr[o + 2] = i * 0.05;
      interleavedArr[o + 3] = 0;
      interleavedArr[o + 4] = 1;
      interleavedArr[o + 5] = 0;
      interleavedArr[o + 6] = (i % 64) / 64;
      interleavedArr[o + 7] = 1 - (i % 32) / 32;
      skinIdxU16[i * 4] = i % 32;
      skinIdxU16[i * 4 + 1] = (i + 1) % 32;
      skinIdxU16[i * 4 + 2] = 0;
      skinIdxU16[i * 4 + 3] = 0;
      skinWgtU8[i * 4] = 192;
      skinWgtU8[i * 4 + 1] = 63;
      skinWgtU8[i * 4 + 2] = 0;
      skinWgtU8[i * 4 + 3] = 0;
    }
    const ib = new InterleavedBuffer(interleavedArr, 8);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new InterleavedBufferAttribute(ib, 3, 0));
    geo.setAttribute('normal', new InterleavedBufferAttribute(ib, 3, 3));
    geo.setAttribute('uv', new InterleavedBufferAttribute(ib, 2, 6));
    geo.setAttribute('skinIndex', new BufferAttribute(skinIdxU16, 4));
    geo.setAttribute('skinWeight', new BufferAttribute(skinWgtU8, 4, true));

    const packed = packGeometryVertices(geo, true, 'triangle-list');
    const ref = packReferenceVertices(geo, true, 'triangle-list');
    expect(packed.vertices).toEqual(ref.vertices);
    expect(packed.boundsMin).toEqual(ref.boundsMin);
    expect(packed.boundsMax).toEqual(ref.boundsMax);
  });

  it('packs custom attributes via typed fast path and preserves Float16BufferAttribute fallback', () => {
    const geo = new BufferGeometry();
    geo.setAttribute('aF32', new BufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3));
    geo.setAttribute('aU8Norm', new BufferAttribute(new Uint8Array([0, 255, 128, 64]), 2, true));
    geo.setAttribute(
      'aF16',
      new Float16BufferAttribute(
        new Uint16Array([
          DataUtils.toHalfFloat(1.5),
          DataUtils.toHalfFloat(-2.25),
          DataUtils.toHalfFloat(0.5),
          DataUtils.toHalfFloat(3.0),
        ]),
        2,
      ),
    );
    const slots: CustomAttrPackSlot[] = [{ name: 'aF32' }, { name: 'aU8Norm' }, { name: 'aF16' }];
    const { data, floatCount } = packCustomAttrsToFloat32(geo, slots);
    expect(floatCount).toBe(2 * 3 * 4);
    expect(Array.from(data.slice(0, 4))).toEqual([1, 2, 3, 0]);
    expect(data[4]).toBeCloseTo(0, 6);
    expect(data[5]).toBeCloseTo(1, 6);
    expect(data[6]).toBe(0);
    expect(data[7]).toBe(0);
    expect(data[8]).toBeCloseTo(1.5, 3);
    expect(data[9]).toBeCloseTo(-2.25, 3);
    expect(Array.from(data.slice(12, 16))).toEqual([4, 5, 6, 0]);
    expect(data[16]).toBeCloseTo(128 / 255, 6);
    expect(data[17]).toBeCloseTo(64 / 255, 6);
    expect(data[20]).toBeCloseTo(0.5, 3);
    expect(data[21]).toBeCloseTo(3.0, 3);
  });

  it('packs dense Float32 tangent4/tangent3 and Float16BufferAttribute vertices bit-for-bit identically to getters', () => {
    const count = 64;
    const pos = new Float32Array(count * 3);
    const norm = new Float32Array(count * 3);
    const uv = new Float32Array(count * 2);
    const tan4 = new Float32Array(count * 4);
    const uvF16 = new Uint16Array(count * 2);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = i * 0.25 - 4;
      pos[i * 3 + 1] = Math.sin(i * 0.3);
      pos[i * 3 + 2] = Math.cos(i * 0.2);
      norm[i * 3] = 0;
      norm[i * 3 + 1] = 1;
      norm[i * 3 + 2] = 0;
      uv[i * 2] = i / count;
      uv[i * 2 + 1] = 1 - i / count;
      tan4[i * 4] = 1;
      tan4[i * 4 + 1] = 0;
      tan4[i * 4 + 2] = 0;
      tan4[i * 4 + 3] = i % 2 === 0 ? 1 : -1;
      uvF16[i * 2] = DataUtils.toHalfFloat(i * 0.05 - 1.5);
      uvF16[i * 2 + 1] = DataUtils.toHalfFloat(i * 0.025);
    }

    const denseTanGeo = new BufferGeometry();
    denseTanGeo.setAttribute('position', new BufferAttribute(pos, 3));
    denseTanGeo.setAttribute('normal', new BufferAttribute(norm, 3));
    denseTanGeo.setAttribute('uv', new BufferAttribute(uv, 2));
    denseTanGeo.setAttribute('tangent', new BufferAttribute(tan4, 4));
    const densePacked = packGeometryVertices(denseTanGeo, false, 'triangle-list');
    const denseRef = packReferenceVertices(denseTanGeo, false, 'triangle-list');
    expect(densePacked.vertices).toEqual(denseRef.vertices);
    expect(densePacked.boundsMin).toEqual(denseRef.boundsMin);
    expect(densePacked.boundsMax).toEqual(denseRef.boundsMax);

    const f16Geo = new BufferGeometry();
    f16Geo.setAttribute('position', new BufferAttribute(pos, 3));
    f16Geo.setAttribute('normal', new BufferAttribute(norm, 3));
    f16Geo.setAttribute('uv', new Float16BufferAttribute(uvF16, 2));
    const f16Packed = packGeometryVertices(f16Geo, false, 'triangle-list');
    const f16Ref = packReferenceVertices(f16Geo, false, 'triangle-list');
    expect(f16Packed.vertices).toEqual(f16Ref.vertices);
  });
});
