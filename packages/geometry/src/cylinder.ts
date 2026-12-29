// @forgeax/engine-runtime - Procedural Cylinder geometry (M3 / w8).
//
// Mirrors Three.js r184 CylinderGeometry: createCylinderGeometry(radiusTop,
// radiusBottom, height, radialSegments?, heightSegments?, openEnded?) ->
// Result<MeshAsset, AssetError>. `openEnded` omits both caps (a tube or an
// open cone, e.g. a light beam whose far end must not show a hard disc).
// Degenerate parameters (both radii <= 0, height <= 0, radialSegments < 3,
// heightSegments < 1) fail-fast with AssetError('asset-parse-failed').
// Note: one radius may be zero (degenerate end collapses to a cone tip),
// but NOT both — a zero cylinder has no surface area.
//
// Related: requirements §AC-06 / §AC-14; plan-strategy §M3 + D-P5;
//          plan-tasks.json w8 acceptanceCheck.

import { box3 } from '@forgeax/engine-math';
import type { AssetError, MeshAsset, VertexAttributeMap } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { degenerate } from './box';
import { poleGridIndices, writeQuadGrid } from './grid-indices';
import {
  createPrimitiveAttributes,
  finishPrimitiveMesh,
  type PrimitiveAttributes,
  primitiveMeshWithIndices,
  set2,
  set3,
} from './primitive-attributes';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

/** Exact analytical orthonormal vec4 tangents for cylinders/cones when tiny radii fall below UV area epsilon. */
function computeAnalyticalCylinderTangents(
  rs: number,
  hs: number,
  topCap: boolean,
  bottomCap: boolean,
): Float32Array {
  const capCount = Number(topCap) + Number(bottomCap);
  const tangents = new Float32Array(((rs + 1) * (hs + 1) + capCount * (rs + 2)) * 4);
  let vIdx = 0;
  for (let iy = 0; iy <= hs; iy++) {
    for (let ix = 0; ix <= rs; ix++) {
      const theta = (ix / rs) * Math.PI * 2;
      const off = vIdx * 4;
      tangents[off] = Math.cos(theta);
      tangents[off + 1] = 0;
      tangents[off + 2] = -Math.sin(theta);
      tangents[off + 3] = -1;
      vIdx++;
    }
  }
  const writeCapTangents = (direction: 1 | -1) => {
    const w = -direction;
    for (let k = 0; k < rs + 2; k++) {
      const off = vIdx * 4;
      tangents[off] = 1;
      tangents[off + 1] = 0;
      tangents[off + 2] = 0;
      tangents[off + 3] = w;
      vIdx++;
    }
  };
  if (topCap) writeCapTangents(1);
  if (bottomCap) writeCapTangents(-1);
  return tangents;
}

/** Write one cap fan (centre + ring) at `vIdx`/`iIdx`; returns the next cursors. */
function writeCap(
  attributes: PrimitiveAttributes,
  indices: Uint32Array,
  radius: number,
  direction: 1 | -1,
  halfHeight: number,
  rs: number,
  cursor: { vIdx: number; iIdx: number },
): void {
  let { vIdx, iIdx } = cursor;
  const centerIdx = vIdx;
  attributes.position[vIdx * 3 + 1] = direction * halfHeight;
  attributes.normal[vIdx * 3 + 1] = direction;
  set2(attributes.uv, vIdx, 0.5, 0.5);
  vIdx++;
  const ringStart = vIdx;
  for (let ix = 0; ix <= rs; ix++) {
    const theta = (ix / rs) * Math.PI * 2;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    set3(attributes.position, vIdx, radius * sinT, direction * halfHeight, radius * cosT);
    attributes.normal[vIdx * 3 + 1] = direction;
    set2(attributes.uv, vIdx, sinT * 0.5 + 0.5, cosT * 0.5 + 0.5);
    vIdx++;
  }
  const flip = direction < 0 ? 1 : 0;
  for (let ix = 0; ix < rs; ix++) {
    indices[iIdx++] = centerIdx;
    indices[iIdx++] = ringStart + ix + flip;
    indices[iIdx++] = ringStart + ix + 1 - flip;
  }
  cursor.vIdx = vIdx;
  cursor.iIdx = iIdx;
}

export function createCylinderGeometry(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number = 16,
  heightSegments: number = 1,
  openEnded: boolean = false,
): Result<MeshAsset, AssetError> {
  if (
    !Number.isFinite(radiusTop) ||
    !Number.isFinite(radiusBottom) ||
    !Number.isFinite(height) ||
    radiusTop < 0 ||
    radiusBottom < 0 ||
    height <= 0
  )
    return err(
      degenerate(`radiusTop=${radiusTop}, radiusBottom=${radiusBottom}, height=${height}`),
    );
  if (radiusTop === 0 && radiusBottom === 0)
    return err(degenerate('radiusTop=0 and radiusBottom=0; at least one must be > 0'));
  const rs = radialSegments | 0;
  const hs = heightSegments | 0;
  if (rs < 3) return err(degenerate(`radialSegments=${rs}; minimum 3`));
  if (hs < 1) return err(degenerate(`heightSegments=${hs}; minimum 1`));

  const halfHeight = height / 2;
  const topCap = !openEnded && radiusTop > 0;
  const bottomCap = !openEnded && radiusBottom > 0;
  const capCount = Number(topCap) + Number(bottomCap);
  const attributes = createPrimitiveAttributes((rs + 1) * (hs + 1) + capCount * (rs + 2));
  const indices = new Uint32Array(rs * hs * 6 + capCount * rs * 3);

  let vIdx = 0;
  const slope = (radiusBottom - radiusTop) / height;
  for (let iy = 0; iy <= hs; iy++) {
    const v = iy / hs;
    const y = halfHeight - v * height;
    const radius = v * (radiusBottom - radiusTop) + radiusTop;
    for (let ix = 0; ix <= rs; ix++) {
      const u = ix / rs;
      const theta = u * Math.PI * 2;
      const sinT = Math.sin(theta);
      const cosT = Math.cos(theta);
      const nlen = Math.hypot(sinT, slope, cosT) || 1;
      set3(attributes.position, vIdx, radius * sinT, y, radius * cosT);
      set3(attributes.normal, vIdx, sinT / nlen, slope / nlen, cosT / nlen);
      set2(attributes.uv, vIdx, u, v);
      vIdx++;
    }
  }

  const iIdx = writeQuadGrid(indices, rs, hs);
  const cursor = { vIdx, iIdx };
  if (topCap) writeCap(attributes, indices, radiusTop, 1, halfHeight, rs, cursor);
  if (bottomCap) writeCap(attributes, indices, radiusBottom, -1, halfHeight, rs, cursor);

  const finished = finishPrimitiveMesh(attributes, indices);
  if (finished.ok) return finished;

  // Near-zero radii or thin heights can put every triangle below the UV tangent area threshold;
  // fall back to exact analytical orthonormal cylinder/cone tangents instead of failing.
  const vertexCount = attributes.position.length / 3;
  const fullAttrs: VertexAttributeMap = {
    position: attributes.position,
    normal: attributes.normal,
    uv: attributes.uv,
    tangent: computeAnalyticalCylinderTangents(rs, hs, topCap, bottomCap),
  };
  const packed = packInterleavedVertexAttributes(fullAttrs, vertexCount);
  if (!packed.ok) return packed;
  return ok(
    primitiveMeshWithIndices(
      packed.value.vertices,
      fullAttrs,
      vertexCount,
      indices,
      box3.fromPositions(box3.create(), attributes.position),
    ),
  );
}

/** A cone has one cylindrical side with a zero top radius. */
export function createConeGeometry(
  radius: number,
  height: number,
  radialSegments: number = 16,
  heightSegments: number = 1,
  openEnded: boolean = false,
): Result<MeshAsset, AssetError> {
  if (!Number.isFinite(radius) || radius <= 0) return err(degenerate(`radius=${radius}`));
  if (!Number.isFinite(height) || height <= 0) return err(degenerate(`height=${height}`));
  return createCylinderGeometry(0, radius, height, radialSegments, heightSegments, openEnded);
}

/** Build a procedural capsule geometry aligned with Bevy Capsule3d / Three.js CapsuleGeometry. */
export function createCapsuleGeometry(
  radius: number,
  length: number,
  capSegments: number = 4,
  radialSegments: number = 8,
): Result<MeshAsset, AssetError> {
  if (radius <= 0) return err(degenerate(`radius=${radius}`));
  if (length < 0) return err(degenerate(`length=${length}`));
  const cs = capSegments | 0;
  const rs = radialSegments | 0;
  if (cs < 1) return err(degenerate(`capSegments=${cs}; minimum 1`));
  if (rs < 3) return err(degenerate(`radialSegments=${rs}; minimum 3`));

  const halfLength = length / 2;
  const latRows = 2 * (cs + 1);
  const attributes = createPrimitiveAttributes(latRows * (rs + 1));

  let vIdx = 0;
  for (let row = 0; row < latRows; row++) {
    const topHemi = row <= cs;
    const a = ((topHemi ? row : row - (cs + 1)) / cs) * (Math.PI / 2);
    const ringR = radius * (topHemi ? Math.sin(a) : Math.cos(a));
    const centerY = topHemi ? halfLength : -halfLength;
    const y = centerY + radius * (topHemi ? Math.cos(a) : -Math.sin(a));
    const v = row / (latRows - 1);
    for (let ix = 0; ix <= rs; ix++) {
      const u = ix / rs;
      const theta = u * Math.PI * 2;
      const x = ringR * Math.sin(theta);
      const z = ringR * Math.cos(theta);
      const ny = y - centerY;
      const nlen = Math.hypot(x, ny, z) || 1;
      set3(attributes.position, vIdx, x, y, z);
      set3(attributes.normal, vIdx, x / nlen, ny / nlen, z / nlen);
      set2(attributes.uv, vIdx, u, v);
      vIdx++;
    }
  }

  return finishPrimitiveMesh(attributes, poleGridIndices(rs, latRows));
}

export function createTorusGeometry(
  radius: number,
  tube: number,
  radialSegments: number = 8,
  tubularSegments: number = 24,
  arc: number = Math.PI * 2,
): Result<MeshAsset, AssetError> {
  if (radius <= 0) return err(degenerate(`radius=${radius}`));
  if (tube <= 0) return err(degenerate(`tube=${tube}`));
  const rs = radialSegments | 0;
  const ts = tubularSegments | 0;
  if (rs < 3) return err(degenerate(`radialSegments=${rs}; minimum 3`));
  if (ts < 3) return err(degenerate(`tubularSegments=${ts}; minimum 3`));
  if (!Number.isFinite(arc) || arc <= 0 || arc > Math.PI * 2 + 1e-6)
    return err(degenerate(`arc=${arc}; must be in (0, 2*PI]`));

  const clampedArc = Math.min(arc, Math.PI * 2);
  const attributes = createPrimitiveAttributes((rs + 1) * (ts + 1));
  const indices = new Uint32Array(rs * ts * 6);

  let vIdx = 0;
  for (let j = 0; j <= rs; j++) {
    const v = (j / rs) * Math.PI * 2;
    const cosV = Math.cos(v);
    const sinV = Math.sin(v);
    for (let i = 0; i <= ts; i++) {
      const u = (i / ts) * clampedArc;
      const cosU = Math.cos(u);
      const sinU = Math.sin(u);
      const x = (radius + tube * cosV) * cosU;
      const y = (radius + tube * cosV) * sinU;
      const z = tube * sinV;
      const nx = x - radius * cosU;
      const ny = y - radius * sinU;
      const nlen = Math.hypot(nx, ny, z) || 1;
      set3(attributes.position, vIdx, x, y, z);
      set3(attributes.normal, vIdx, nx / nlen, ny / nlen, z / nlen);
      set2(attributes.uv, vIdx, i / ts, j / rs);
      vIdx++;
    }
  }

  writeQuadGrid(indices, ts, rs, true);
  return finishPrimitiveMesh(attributes, indices);
}
