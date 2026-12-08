// @forgeax/engine-runtime - Procedural Plane geometry (M3 / w8).
//
// Mirrors Three.js r184 PlaneGeometry: createPlaneGeometry(width, height,
// widthSegments?, heightSegments?) -> Result<MeshAsset, AssetError>. The plane
// lies on the XY plane with +Z normal (standard three.js orientation).
// Degenerate parameters fail-fast with AssetError('asset-parse-failed').
//
// Related: requirements §AC-06 / §AC-14; plan-strategy §M3 + D-P5;
//          plan-tasks.json w8 acceptanceCheck.

import type { AssetError, MeshAsset } from '@forgeax/engine-types';
import { err, type Result } from '@forgeax/engine-types';
import { degenerate } from './box';
import { writeQuadGrid } from './grid-indices';
import { createPrimitiveAttributes, finishPrimitiveMesh, set2, set3 } from './primitive-attributes';

export function createPlaneGeometry(
  width: number,
  height: number,
  widthSegments: number = 1,
  heightSegments: number = 1,
): Result<MeshAsset, AssetError> {
  if (width <= 0 || height <= 0) return err(degenerate(`width=${width}, height=${height}`));
  const ws = widthSegments | 0;
  const hs = heightSegments | 0;
  if (ws < 1 || hs < 1) return err(degenerate(`widthSegments=${ws}, heightSegments=${hs}`));

  const halfW = width / 2;
  const halfH = height / 2;
  const segW = width / ws;
  const segH = height / hs;
  const attributes = createPrimitiveAttributes((ws + 1) * (hs + 1));
  const indices = new Uint32Array(ws * hs * 6);

  let vIdx = 0;
  for (let iy = 0; iy <= hs; iy++) {
    const y = iy * segH - halfH;
    for (let ix = 0; ix <= ws; ix++) {
      set3(attributes.position, vIdx, ix * segW - halfW, -y, 0);
      set3(attributes.normal, vIdx, 0, 0, 1);
      set2(attributes.uv, vIdx, ix / ws, iy / hs);
      vIdx++;
    }
  }

  writeQuadGrid(indices, ws, hs);
  return finishPrimitiveMesh(attributes, indices);
}
