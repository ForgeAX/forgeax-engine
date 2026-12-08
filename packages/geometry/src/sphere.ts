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
import { err, type Result } from '@forgeax/engine-types';
import { degenerate } from './box';
import { poleGridIndices } from './grid-indices';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';

export function createSphereGeometry(
  radius: number,
  widthSegments: number = 16,
  heightSegments: number = 12,
): Result<MeshAsset, AssetError> {
  if (radius <= 0) return err(degenerate(`radius=${radius}`));
  const ws = widthSegments | 0;
  const hs = heightSegments | 0;
  if (ws < 3) return err(degenerate(`widthSegments=${ws}; minimum 3`));
  if (hs < 2) return err(degenerate(`heightSegments=${hs}; minimum 2`));

  const attributes = createPrimitiveAttributes((ws + 1) * (hs + 1));

  let vIdx = 0;
  for (let iy = 0; iy <= hs; iy++) {
    const v = iy / hs;
    const phi = v * Math.PI;
    const sinPhi = iy === 0 || iy === hs ? 0 : Math.sin(phi);
    for (let ix = 0; ix <= ws; ix++) {
      const u = ix / ws;
      const theta = ix === ws ? 0 : u * Math.PI * 2;
      const x = -radius * Math.cos(theta) * sinPhi;
      const y = radius * Math.cos(phi);
      const z = radius * Math.sin(theta) * sinPhi;
      set3(attributes.position, vIdx, x, y, z);
      set3(attributes.normal, vIdx, x / radius, y / radius, z / radius);
      set2(attributes.uv, vIdx, u, v);
      vIdx++;
    }
  }

  return finishPrimitiveMesh(attributes, poleGridIndices(ws, hs + 1));
}
