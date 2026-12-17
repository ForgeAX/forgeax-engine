// Restored from 9f09ae2490~1 & adapted to @forgeax/engine-geometry packMeshTangentFrame32 + @location(14) contract
import {
  createBoxGeometry,
  deriveVertexLayoutProjection,
  meshAttributeWindow,
  packMeshTangentFrame32,
} from '@forgeax/engine-geometry';
import { TANGENT_FRAME32_WGSL } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';

it('packs 28-byte normal+tangent into a 4-byte uint32 tangentFrame32 (@location(14)) with 24 B/vtx static stride', () => {
  const box = createBoxGeometry(2, 2, 2).unwrap();
  const packed = packMeshTangentFrame32(box).unwrap();
  const posWin = meshAttributeWindow(box, 'position');
  const tfWin = meshAttributeWindow(packed, 'tangentFrame');
  expect(tfWin?.data).toBeInstanceOf(Uint32Array);
  const vtxCount = posWin?.count ?? 0;
  expect(vtxCount).toBe(24);
  expect(tfWin?.count).toBe(vtxCount);
  expect(tfWin?.components).toBe(1);
  expect((tfWin?.data as Uint32Array).byteLength).toBe(vtxCount * 24);
  const proj = deriveVertexLayoutProjection(packed.attributes);
  expect(proj).toBeDefined();
  expect(TANGENT_FRAME32_WGSL).toContain('decodeTangentFrame32');
});
