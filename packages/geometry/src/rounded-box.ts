// @forgeax/engine-geometry - Procedural Rounded Box geometry.
//
// Generates a watertight box with circularly rounded edges and spherical
// corners, smooth analytical normals across all bevels/corners, monotonic
// distortion-free face UVs, and canonical vec4 tangents.

import type { AssetError, MeshAsset, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { createBoxGeometry, degenerate } from './box';
import {
  createPrimitiveAttributes,
  finishPrimitiveMesh,
  type PrimitiveAttributes,
  set2,
  set3,
} from './primitive-attributes';

interface AxisSample {
  readonly center: number;
  readonly cube: number;
}

type RoundedBoxFaceSpec = readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2, 1 | -1, 1 | -1, 1 | -1];

interface RoundedBoxScratch {
  readonly center: number[];
  readonly cube: number[];
  readonly pos: number[];
}

function validateRoundedBoxParams(
  width: number,
  height: number,
  depth: number,
  radius: number,
  segments: number,
): Result<number, AssetError> {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(depth) ||
    width <= 0 ||
    height <= 0 ||
    depth <= 0
  ) {
    return err(degenerate(`width=${width}, height=${height}, depth=${depth}`));
  }
  if (!Number.isFinite(radius) || radius < 0) {
    return err(degenerate(`radius=${radius}`));
  }
  const segs = segments | 0;
  if (!Number.isFinite(segments) || segs < 1 || segs > 64) {
    return err(degenerate(`segments=${segments}; expected integer in 1..64`));
  }
  return ok(segs);
}

function writeRoundedBoxFace(
  attributes: PrimitiveAttributes,
  indices: Uint32Array,
  vStart: number,
  iStart: number,
  spec: RoundedBoxFaceSpec,
  axisSamples: readonly [AxisSample[], AxisSample[], AxisSample[]],
  sizes: readonly [number, number, number],
  halfInner: readonly [number, number, number],
  r: number,
  scratch: RoundedBoxScratch,
): { readonly vIdx: number; readonly iIdx: number } {
  const [uAxis, vAxis, wAxis, uSign, vSign, wSign] = spec;
  const { center, cube, pos } = scratch;
  const uSamples = axisSamples[uAxis];
  const vSamples = axisSamples[vAxis];
  const uCount = uSamples.length;
  const vCount = vSamples.length;
  const uSize = sizes[uAxis];
  const vSize = sizes[vAxis];
  center[wAxis] = halfInner[wAxis] * wSign;
  cube[wAxis] = wSign;

  let vIdx = vStart;
  for (let j = 0; j < vCount; j++) {
    const vs = vSamples[j] as AxisSample;
    center[vAxis] = vs.center * vSign;
    cube[vAxis] = vs.cube * vSign;
    for (let i = 0; i < uCount; i++) {
      const us = uSamples[i] as AxisSample;
      center[uAxis] = us.center * uSign;
      cube[uAxis] = us.cube * uSign;

      const cx = cube[0] as number;
      const cy = cube[1] as number;
      const cz = cube[2] as number;
      const invLen = 1 / Math.hypot(cx, cy, cz);
      const nx = cx * invLen;
      const ny = cy * invLen;
      const nz = cz * invLen;

      pos[0] = (center[0] as number) + r * nx;
      pos[1] = (center[1] as number) + r * ny;
      pos[2] = (center[2] as number) + r * nz;

      set3(attributes.position, vIdx, pos[0], pos[1], pos[2]);
      set3(attributes.normal, vIdx, nx, ny, nz);
      // Planar face projection in [0, 1]^2 matching createBoxGeometry UV orientation.
      const uCoord = ((pos[uAxis] as number) * uSign + uSize * 0.5) / uSize;
      const vCoord = ((pos[vAxis] as number) * vSign + vSize * 0.5) / vSize;
      set2(attributes.uv, vIdx, uCoord, vCoord);
      vIdx++;
    }
  }

  const isCyclic = (vAxis - uAxis + 3) % 3 === 1 && (wAxis - vAxis + 3) % 3 === 1;
  const ccwOutward = (isCyclic ? 1 : -1) * uSign * vSign * wSign > 0;
  const uSegs = uCount - 1;
  const vSegs = vCount - 1;
  let iIdx = iStart;
  for (let j = 0; j < vSegs; j++) {
    for (let i = 0; i < uSegs; i++) {
      const a = vStart + j * uCount + i;
      const b = a + 1;
      const c = a + uCount;
      const d = c + 1;
      indices[iIdx++] = a;
      indices[iIdx++] = ccwOutward ? b : d;
      indices[iIdx++] = ccwOutward ? d : b;
      indices[iIdx++] = a;
      indices[iIdx++] = ccwOutward ? d : c;
      indices[iIdx++] = ccwOutward ? c : d;
    }
  }
  return { vIdx, iIdx };
}

/**
 * Sample positions along one box axis: a negative corner quarter-arc, an
 * optional flat center span (omitted when `halfInner <= 1e-7`), and a positive
 * corner quarter-arc. Using `tan(theta)` in `[0, PI/4]` gives uniform angular
 * spacing along circular edges and bit-identical positions/normals along all
 * cube-face seams.
 */
function buildAxisSamples(halfInner: number, segments: number): AxisSample[] {
  const samples: AxisSample[] = [];
  if (halfInner <= 1e-7) {
    for (let k = 0; k <= segments; k++) {
      const theta = ((segments - k) / segments) * (Math.PI / 4);
      samples.push({ center: 0, cube: -Math.tan(theta) });
    }
    for (let k = 1; k <= segments; k++) {
      const theta = (k / segments) * (Math.PI / 4);
      samples.push({ center: 0, cube: Math.tan(theta) });
    }
    return samples;
  }
  for (let k = 0; k <= segments; k++) {
    const theta = ((segments - k) / segments) * (Math.PI / 4);
    samples.push({ center: -halfInner, cube: -Math.tan(theta) });
  }
  for (let k = 0; k <= segments; k++) {
    const theta = (k / segments) * (Math.PI / 4);
    samples.push({ center: halfInner, cube: Math.tan(theta) });
  }
  return samples;
}

/**
 * Build a procedural rounded box geometry with smooth beveled edges and
 * spherical corners.
 *
 * @param width positive X-axis extent (default `1`)
 * @param height positive Y-axis extent (default `1`)
 * @param depth positive Z-axis extent (default `1`)
 * @param radius non-negative bevel radius, clamped to `min(width, height, depth) / 2` (default `0.1`)
 * @param segments >= 1 subdivisions per corner quarter-arc (default `4`)
 */
export function createRoundedBoxGeometry(
  width: number = 1,
  height: number = 1,
  depth: number = 1,
  radius: number = 0.1,
  segments: number = 4,
): Result<MeshAsset, AssetError> {
  const valid = validateRoundedBoxParams(width, height, depth, radius, segments);
  if (!valid.ok) return valid;
  const segs = valid.value;
  if (radius === 0) {
    return createBoxGeometry(width, height, depth);
  }

  const sizes: readonly [number, number, number] = [width, height, depth];
  const r = Math.min(radius, Math.min(width, height, depth) * 0.5);
  const halfInner: readonly [number, number, number] = [
    width * 0.5 - r,
    height * 0.5 - r,
    depth * 0.5 - r,
  ];
  const axisSamples: readonly [AxisSample[], AxisSample[], AxisSample[]] = [
    buildAxisSamples(halfInner[0], segs),
    buildAxisSamples(halfInner[1], segs),
    buildAxisSamples(halfInner[2], segs),
  ];

  // [uAxis, vAxis, wAxis, uSign, vSign, wSign]
  const faceSpecs: readonly RoundedBoxFaceSpec[] = [
    [2, 1, 0, -1, 1, 1], // +X
    [2, 1, 0, 1, 1, -1], // -X
    [0, 2, 1, 1, 1, 1], // +Y
    [0, 2, 1, 1, -1, -1], // -Y
    [0, 1, 2, 1, 1, 1], // +Z
    [0, 1, 2, -1, 1, -1], // -Z
  ];

  let vertexCount = 0;
  let indexCount = 0;
  for (const [uAxis, vAxis] of faceSpecs) {
    const uCount = axisSamples[uAxis].length;
    const vCount = axisSamples[vAxis].length;
    vertexCount += uCount * vCount;
    indexCount += (uCount - 1) * (vCount - 1) * 6;
  }

  const attributes = createPrimitiveAttributes(vertexCount);
  const indices = new Uint32Array(indexCount);
  const scratch: RoundedBoxScratch = { center: [0, 0, 0], cube: [0, 0, 0], pos: [0, 0, 0] };
  let vIdx = 0;
  let iIdx = 0;

  for (const spec of faceSpecs) {
    const next = writeRoundedBoxFace(
      attributes,
      indices,
      vIdx,
      iIdx,
      spec,
      axisSamples,
      sizes,
      halfInner,
      r,
      scratch,
    );
    vIdx = next.vIdx;
    iIdx = next.iIdx;
  }

  return finishPrimitiveMesh(attributes, indices);
}
