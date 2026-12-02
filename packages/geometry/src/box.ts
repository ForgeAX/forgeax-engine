// @forgeax/engine-runtime - Procedural Box geometry (M3 / w8).
//
// Mirrors Three.js r184 BoxGeometry signature: createBoxGeometry(width, height,
// depth, widthSegments?, heightSegments?, depthSegments?) -> Result<MeshAsset, AssetError>.
// Degenerate parameters (any dim <= 0 or segment < 1) fail-fast with
// AssetError({ code: 'asset-parse-failed' }) — charter proposition 4 explicit
// failure red line (requirements §9 geometry double-semantics for
// 'asset-parse-failed').
//
// Factories fill canonical position, normal and UV arrays. The shared primitive
// finalizer adds tangents, packs runtime vertices and computes local bounds.
//
// Related: requirements §AC-06 / §AC-14 / §AC-15;
//          plan-strategy §M3 + D-P5 (6 procedural geometries lowercase keys);
//          plan-tasks.json w8 acceptanceCheck;
//          research Finding 4 (Three.js r184 BufferGeometry mental migration).

import { AssetError, err, type MeshAsset, type Result } from '@forgeax/engine-types';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';

/**
 * Floats per vertex accepted by the public interleaved input adapter
 * (position(3) + normal(3) + uv(2)). The
 * `meshFromInterleaved` helper expands this into the runtime 12-float
 * (position + normal + uv + tangent) layout consumed by the standard
 * pipeline (feat-20260518 M4 D-10).
 */
export const FACTORY_FLOATS_PER_VERTEX = 8;

/**
 * Floats per vertex emitted by the factories' final MeshAsset
 * `vertices` Float32Array buffer: position(3) + normal(3) + uv(2) +
 * tangent(4) = 12. Procedural meshes feed both the standard and unlit
 * pipelines (D-10); BUILTIN_CUBE / TRIANGLE keep their 6-floats inline
 * shape (D-2 lock).
 */
export const PROCEDURAL_FLOATS_PER_VERTEX = 12;

function interleavedInputError(field: string, value: number, reason: string) {
  return err<AssetError>(
    new AssetError({
      code: 'asset-parse-failed',
      expected: `valid interleaved triangle topology: ${reason}`,
      detail: { field, value, reason },
    }),
  );
}

/**
 * Shared helper: build MeshAsset POD from the factory-emitted 8-floats
 * interleaved buffer (position + normal + uv) plus index list. Computes
 * per-vertex tangent (vec4) via `computeTangentVec4` (M4 / D-2 path A) and
 * expands the buffer to the runtime 12-floats stride (position + normal +
 * uv + tangent). All six procedural factories funnel through this helper
 * so the tangent SSOT lives in `geometry/tangent.ts` (D-7).
 */
export function meshFromInterleaved(
  vertices: Float32Array,
  indices: Uint16Array | Uint32Array,
): Result<MeshAsset, AssetError> {
  if (vertices.length % FACTORY_FLOATS_PER_VERTEX !== 0) {
    return interleavedInputError(
      'vertices',
      vertices.length,
      `vertices.length must be divisible by the interleaved stride of ${FACTORY_FLOATS_PER_VERTEX}`,
    );
  }
  const vertexCount = vertices.length / FACTORY_FLOATS_PER_VERTEX;
  if (indices.length % 3 !== 0) {
    return interleavedInputError(
      'indices',
      indices.length,
      'indices.length must be divisible by the triangle size of 3',
    );
  }
  for (let indexPosition = 0; indexPosition < indices.length; indexPosition++) {
    const index = indices[indexPosition];
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= vertexCount) {
      return interleavedInputError(
        'indices',
        index ?? -1,
        `indices[${indexPosition}] must be an integer in [0, ${vertexCount})`,
      );
    }
  }
  // Slice positions / normals / uvs out of the 8-floats interleaved
  // buffer for the tangent computation. The helper requires them in
  // tight-packed Float32Array form per attribute.
  const attrs = createPrimitiveAttributes(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const base = i * FACTORY_FLOATS_PER_VERTEX;
    set3(
      attrs.position,
      i,
      vertices[base] as number,
      vertices[base + 1] as number,
      vertices[base + 2] as number,
    );
    set3(
      attrs.normal,
      i,
      vertices[base + 3] as number,
      vertices[base + 4] as number,
      vertices[base + 5] as number,
    );
    set2(attrs.uv, i, vertices[base + 6] as number, vertices[base + 7] as number);
  }
  return finishPrimitiveMesh(attrs, indices);
}

/** Shared helper: AssetError for degenerate geometry parameters. */
export function degenerate(detail: string): AssetError {
  return new AssetError({
    code: 'asset-parse-failed',
    expected: `all dimensions > 0; segments >= 1 (${detail})`,
  });
}

/**
 * Build a procedural box geometry aligned with Three.js r184 BoxGeometry.
 *
 * @param width positive X-axis extent
 * @param height positive Y-axis extent
 * @param depth positive Z-axis extent
 * @param widthSegments >= 1 subdivisions along X
 * @param heightSegments >= 1 subdivisions along Y
 * @param depthSegments >= 1 subdivisions along Z
 * @returns `Result<MeshAsset, AssetError>` with attributes populated
 */
export function createBoxGeometry(
  width: number,
  height: number,
  depth: number,
  widthSegments: number = 1,
  heightSegments: number = 1,
  depthSegments: number = 1,
): Result<MeshAsset, AssetError> {
  if (width <= 0 || height <= 0 || depth <= 0) {
    return err(degenerate(`width=${width}, height=${height}, depth=${depth}`));
  }
  const ws = widthSegments | 0;
  const hs = heightSegments | 0;
  const ds = depthSegments | 0;
  if (ws < 1 || hs < 1 || ds < 1) {
    return err(degenerate(`widthSegments=${ws}, heightSegments=${hs}, depthSegments=${ds}`));
  }

  // [uAxis, vAxis, wAxis, uSign, vSign, wSign]
  const faceSpecs: readonly (readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2, 1 | -1, 1 | -1, 1 | -1])[] =
    [
      [2, 1, 0, -1, 1, 1], // +X
      [2, 1, 0, 1, 1, -1], // -X
      [0, 2, 1, 1, 1, 1], // +Y
      [0, 2, 1, 1, -1, -1], // -Y
      [0, 1, 2, 1, 1, 1], // +Z
      [0, 1, 2, -1, 1, -1], // -Z
    ];
  const segs: readonly [number, number, number] = [ws, hs, ds];
  const sizes: readonly [number, number, number] = [width, height, depth];

  let vertexCount = 0;
  let indexCount = 0;
  for (const [uAxis, vAxis] of faceSpecs) {
    const uSegs = segs[uAxis];
    const vSegs = segs[vAxis];
    vertexCount += (uSegs + 1) * (vSegs + 1);
    indexCount += uSegs * vSegs * 6;
  }

  const attributes = createPrimitiveAttributes(vertexCount);
  const indices = new Uint32Array(indexCount);
  let vIdx = 0;
  let iIdx = 0;

  for (const [uAxis, vAxis, wAxis, uSign, vSign, wSign] of faceSpecs) {
    const vStart = vIdx;
    const uSegs = segs[uAxis];
    const vSegs = segs[vAxis];
    const uSize = sizes[uAxis];
    const vSize = sizes[vAxis];
    const halfW = sizes[wAxis] * 0.5 * wSign;
    for (let j = 0; j <= vSegs; j++) {
      const vCoord = ((j / vSegs) * vSize - vSize * 0.5) * vSign;
      const vFrac = j / vSegs;
      for (let i = 0; i <= uSegs; i++) {
        const pOff = vIdx * 3;
        attributes.position[pOff + uAxis] = ((i / uSegs) * uSize - uSize * 0.5) * uSign;
        attributes.position[pOff + vAxis] = vCoord;
        attributes.position[pOff + wAxis] = halfW;
        attributes.normal[pOff + wAxis] = wSign;
        attributes.uv[vIdx * 2] = i / uSegs;
        // UV.v uses the WebGPU top-left convention (V=0 = image top).
        attributes.uv[vIdx * 2 + 1] = vFrac;
        vIdx++;
      }
    }
    const isCyclic = (vAxis - uAxis + 3) % 3 === 1 && (wAxis - vAxis + 3) % 3 === 1;
    const ccwOutward = (isCyclic ? 1 : -1) * uSign * vSign * wSign > 0;
    const rowStride = uSegs + 1;
    for (let j = 0; j < vSegs; j++) {
      for (let i = 0; i < uSegs; i++) {
        const a = vStart + j * rowStride + i;
        const b = a + 1;
        const c = a + rowStride;
        const d = c + 1;
        indices[iIdx++] = a;
        indices[iIdx++] = ccwOutward ? b : d;
        indices[iIdx++] = ccwOutward ? d : b;
        indices[iIdx++] = a;
        indices[iIdx++] = ccwOutward ? d : c;
        indices[iIdx++] = ccwOutward ? c : d;
      }
    }
  }

  return finishPrimitiveMesh(attributes, indices);
}
