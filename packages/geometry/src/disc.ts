// @forgeax/engine-geometry - Procedural Ring and Circle (disc) geometries.
//
// Both lie in the XY plane with +Z normal, matching createPlaneGeometry and
// Three.js r184 RingGeometry / CircleGeometry conventions.

import type { AssetError, MeshAsset, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { degenerate } from './box';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';

const TWO_PI = Math.PI * 2;

function validateRingParams(
  innerRadius: number,
  outerRadius: number,
  thetaSegments: number,
  phiSegments: number,
  thetaStart: number,
  thetaLength: number,
): Result<{ readonly ts: number; readonly ps: number }, AssetError> {
  if (
    !Number.isFinite(innerRadius) ||
    !Number.isFinite(outerRadius) ||
    innerRadius < 0 ||
    outerRadius <= innerRadius
  ) {
    return err(degenerate(`innerRadius=${innerRadius}, outerRadius=${outerRadius}`));
  }
  const ts = thetaSegments | 0;
  const ps = phiSegments | 0;
  if (!Number.isFinite(thetaSegments) || ts < 3) {
    return err(degenerate(`thetaSegments=${thetaSegments}; minimum 3`));
  }
  if (!Number.isFinite(phiSegments) || ps < 1) {
    return err(degenerate(`phiSegments=${phiSegments}; minimum 1`));
  }
  if (
    !Number.isFinite(thetaStart) ||
    !Number.isFinite(thetaLength) ||
    thetaLength <= 0 ||
    thetaLength > TWO_PI + 1e-6
  ) {
    return err(degenerate(`thetaStart=${thetaStart}, thetaLength=${thetaLength}`));
  }
  return ok({ ts, ps });
}

/**
 * Build a flat annular ring (or partial ring sector) in the XY plane facing `+Z`.
 *
 * @param innerRadius non-negative inner radius (default `0.5`)
 * @param outerRadius outer radius strictly greater than `innerRadius` (default `1`)
 * @param thetaSegments >= 3 angular subdivisions (default `32`)
 * @param phiSegments >= 1 radial subdivisions (default `1`)
 * @param thetaStart starting angle in radians (default `0`)
 * @param thetaLength angular sweep in `(0, 2π]` (default `2π`)
 */
export function createRingGeometry(
  innerRadius: number = 0.5,
  outerRadius: number = 1,
  thetaSegments: number = 32,
  phiSegments: number = 1,
  thetaStart: number = 0,
  thetaLength: number = TWO_PI,
): Result<MeshAsset, AssetError> {
  const valid = validateRingParams(
    innerRadius,
    outerRadius,
    thetaSegments,
    phiSegments,
    thetaStart,
    thetaLength,
  );
  if (!valid.ok) return valid;
  const { ts, ps } = valid.value;

  const clampedLength = Math.min(thetaLength, TWO_PI);
  const fullCircle = Math.abs(clampedLength - TWO_PI) <= 1e-9;
  const stride = ts + 1;
  const vertexCount = (ps + 1) * stride;
  const attributes = createPrimitiveAttributes(vertexCount);
  const indexList: number[] = [];

  let vIdx = 0;
  for (let j = 0; j <= ps; j++) {
    const r = innerRadius + (j / ps) * (outerRadius - innerRadius);
    for (let i = 0; i <= ts; i++) {
      const theta = fullCircle && i === ts ? thetaStart : thetaStart + (i / ts) * clampedLength;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const x = r * cosT;
      const y = r * sinT;
      set3(attributes.position, vIdx, x, y, 0);
      set3(attributes.normal, vIdx, 0, 0, 1);
      // Planar UV mapping matching WebGPU top-left V=0 at +Y.
      set2(attributes.uv, vIdx, (x / outerRadius + 1) * 0.5, (1 - y / outerRadius) * 0.5);
      vIdx++;
    }
  }

  for (let j = 0; j < ps; j++) {
    const skipInnerTri = j === 0 && innerRadius === 0;
    for (let i = 0; i < ts; i++) {
      const a = j * stride + i;
      const b = (j + 1) * stride + i;
      const c = (j + 1) * stride + i + 1;
      const d = j * stride + i + 1;
      indexList.push(a, b, c);
      if (!skipInnerTri) {
        indexList.push(a, c, d);
      }
    }
  }

  return finishPrimitiveMesh(attributes, new Uint32Array(indexList));
}

/**
 * Build a flat circular disc (or pie sector) in the XY plane facing `+Z`.
 *
 * @param radius positive circle radius (default `1`)
 * @param segments >= 3 perimeter subdivisions (default `32`)
 * @param thetaStart starting angle in radians (default `0`)
 * @param thetaLength angular sweep in `(0, 2π]` (default `2π`)
 */
export function createCircleGeometry(
  radius: number = 1,
  segments: number = 32,
  thetaStart: number = 0,
  thetaLength: number = TWO_PI,
): Result<MeshAsset, AssetError> {
  if (!Number.isFinite(radius) || radius <= 0) {
    return err(degenerate(`radius=${radius}`));
  }
  const segs = segments | 0;
  if (!Number.isFinite(segments) || segs < 3) {
    return err(degenerate(`segments=${segments}; minimum 3`));
  }
  if (
    !Number.isFinite(thetaStart) ||
    !Number.isFinite(thetaLength) ||
    thetaLength <= 0 ||
    thetaLength > TWO_PI + 1e-6
  ) {
    return err(degenerate(`thetaStart=${thetaStart}, thetaLength=${thetaLength}`));
  }

  const clampedLength = Math.min(thetaLength, TWO_PI);
  const fullCircle = Math.abs(clampedLength - TWO_PI) <= 1e-9;
  const attributes = createPrimitiveAttributes(segs + 2);
  const indices = new Uint32Array(segs * 3);

  set3(attributes.position, 0, 0, 0, 0);
  set3(attributes.normal, 0, 0, 0, 1);
  set2(attributes.uv, 0, 0.5, 0.5);

  for (let i = 0; i <= segs; i++) {
    const theta = fullCircle && i === segs ? thetaStart : thetaStart + (i / segs) * clampedLength;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    set3(attributes.position, i + 1, radius * cosT, radius * sinT, 0);
    set3(attributes.normal, i + 1, 0, 0, 1);
    set2(attributes.uv, i + 1, (cosT + 1) * 0.5, (1 - sinT) * 0.5);
  }

  let idx = 0;
  for (let i = 0; i < segs; i++) {
    indices[idx++] = 0;
    indices[idx++] = i + 1;
    indices[idx++] = i + 2;
  }

  return finishPrimitiveMesh(attributes, indices);
}
