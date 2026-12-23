// @forgeax/engine-runtime - Procedural Sphere geometry (M3 / w8).
//
// Mirrors Three.js r184 SphereGeometry signature:
// createSphereGeometry(radius, widthSegments?, heightSegments?) ->
// Result<MeshAsset, AssetError>. Degenerate parameters (radius <= 0, widthSegments
// < 3, heightSegments < 2) fail-fast with AssetError('asset-parse-failed').
//
// Related: requirements §AC-06 / §AC-14; plan-strategy §M3 + D-P5;
//          plan-tasks.json w8 acceptanceCheck.

import type { AssetError, MeshAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { degenerate } from './box';
import {
  createPrimitiveAttributes,
  finishPrimitiveMesh,
  type PrimitiveAttributes,
  set2,
  set3,
} from './primitive-attributes';

const TWO_PI = Math.PI * 2;

function validateSphereParams(
  radius: number,
  widthSegments: number,
  heightSegments: number,
  phiStart: number,
  phiLength: number,
  thetaStart: number,
  thetaLength: number,
): Result<{ readonly ws: number; readonly hs: number }, AssetError> {
  if (!Number.isFinite(radius) || radius <= 0) return err(degenerate(`radius=${radius}`));
  const ws = widthSegments | 0;
  const hs = heightSegments | 0;
  if (ws < 3) return err(degenerate(`widthSegments=${ws}; minimum 3`));
  if (hs < 2) return err(degenerate(`heightSegments=${hs}; minimum 2`));
  if (
    !Number.isFinite(phiStart) ||
    !Number.isFinite(phiLength) ||
    phiLength <= 0 ||
    phiLength > TWO_PI + 1e-6
  ) {
    return err(degenerate(`phiStart=${phiStart}, phiLength=${phiLength}`));
  }
  if (
    !Number.isFinite(thetaStart) ||
    !Number.isFinite(thetaLength) ||
    thetaStart < 0 ||
    thetaStart >= Math.PI ||
    thetaLength <= 0 ||
    thetaStart + thetaLength > Math.PI + 1e-6
  ) {
    return err(degenerate(`thetaStart=${thetaStart}, thetaLength=${thetaLength}`));
  }
  return ok({ ws, hs });
}

function writeSphereVertices(
  attributes: PrimitiveAttributes,
  radius: number,
  ws: number,
  hs: number,
  phiStart: number,
  clampedPhiLength: number,
  thetaStart: number,
  clampedThetaLength: number,
  fullPhi: boolean,
  hasNorthPole: boolean,
  hasSouthPole: boolean,
): void {
  let vIdx = 0;
  for (let iy = 0; iy <= hs; iy++) {
    const v = iy / hs;
    const polar = thetaStart + v * clampedThetaLength;
    const atNorth = iy === 0 && hasNorthPole;
    const atSouth = iy === hs && hasSouthPole;
    const sinPolar = atNorth || atSouth ? 0 : Math.sin(polar);
    const cosPolar = atNorth ? 1 : atSouth ? -1 : Math.cos(polar);
    for (let ix = 0; ix <= ws; ix++) {
      const u = ix / ws;
      const azim = fullPhi && ix === ws ? 0 : phiStart + u * clampedPhiLength;
      const x = -radius * Math.cos(azim) * sinPolar;
      const y = radius * cosPolar;
      const z = radius * Math.sin(azim) * sinPolar;
      set3(attributes.position, vIdx, x, y, z);
      set3(attributes.normal, vIdx, x / radius, y / radius, z / radius);
      set2(attributes.uv, vIdx, u, v);
      vIdx++;
    }
  }
}

function buildSphereIndices(
  ws: number,
  hs: number,
  hasNorthPole: boolean,
  hasSouthPole: boolean,
): Uint32Array {
  const stride = ws + 1;
  const indexList: number[] = [];
  for (let iy = 0; iy < hs; iy++) {
    for (let ix = 0; ix < ws; ix++) {
      const a = iy * stride + ix + 1;
      const b = a - 1;
      const c = (iy + 1) * stride + ix;
      const d = c + 1;
      if (iy !== 0 || !hasNorthPole) {
        indexList.push(a, b, d);
      }
      if (iy !== hs - 1 || !hasSouthPole) {
        indexList.push(b, c, d);
      }
    }
  }
  return new Uint32Array(indexList);
}

export function createSphereGeometry(
  radius: number,
  widthSegments: number = 16,
  heightSegments: number = 12,
  phiStart: number = 0,
  phiLength: number = TWO_PI,
  thetaStart: number = 0,
  thetaLength: number = Math.PI,
): Result<MeshAsset, AssetError> {
  const valid = validateSphereParams(
    radius,
    widthSegments,
    heightSegments,
    phiStart,
    phiLength,
    thetaStart,
    thetaLength,
  );
  if (!valid.ok) return valid;
  const { ws, hs } = valid.value;

  const clampedPhiLength = Math.min(phiLength, TWO_PI);
  const clampedThetaEnd = Math.min(thetaStart + thetaLength, Math.PI);
  const clampedThetaLength = clampedThetaEnd - thetaStart;
  const fullPhi = phiStart === 0 && Math.abs(clampedPhiLength - TWO_PI) <= 1e-9;
  const hasNorthPole = thetaStart <= 1e-7;
  const hasSouthPole = clampedThetaEnd >= Math.PI - 1e-7;

  const attributes = createPrimitiveAttributes((ws + 1) * (hs + 1));
  writeSphereVertices(
    attributes,
    radius,
    ws,
    hs,
    phiStart,
    clampedPhiLength,
    thetaStart,
    clampedThetaLength,
    fullPhi,
    hasNorthPole,
    hasSouthPole,
  );

  return finishPrimitiveMesh(attributes, buildSphereIndices(ws, hs, hasNorthPole, hasSouthPole));
}
