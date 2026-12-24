import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { expect, it } from 'vitest';
import { createCustomProjectileMesh, resetCustomProjectileMesh, toggleCustomProjectileMesh } from '../assets/plugins/custom-projectile-mesh';

function readUvFromVertices(vertices: Float32Array, vertexCount: number): Float32Array {
  const uv = new Float32Array(vertexCount * 2);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    uv[vertex * 2] = vertices[vertex * 12 + 6] ?? 0;
    uv[vertex * 2 + 1] = vertices[vertex * 12 + 7] ?? 0;
  }
  return uv;
}

function readPositionsFromVertices(vertices: Float32Array, vertexCount: number): Float32Array {
  const pos = new Float32Array(vertexCount * 3);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    pos[vertex * 3] = vertices[vertex * 12] ?? 0;
    pos[vertex * 3 + 1] = vertices[vertex * 12 + 1] ?? 0;
    pos[vertex * 3 + 2] = vertices[vertex * 12 + 2] ?? 0;
  }
  return pos;
}

it('changes only mesh UV data through the asset owner and preserves detached reads', async () => {
  const assets = new AssetRegistry();
  const projectile = await createCustomProjectileMesh(assets);
  const vertexCount = projectile.baseUV.length / 2;
  const before = assets.read(projectile.meshHandle).unwrap();
  const beforeVertices = before.vertices as Float32Array;
  expect(readUvFromVertices(beforeVertices, vertexCount)).toEqual(projectile.baseUV);

  toggleCustomProjectileMesh(projectile);
  const changed = assets.read(projectile.meshHandle).unwrap();
  const changedVertices = changed.vertices as Float32Array;
  expect(readUvFromVertices(changedVertices, vertexCount)).toEqual(projectile.alternateUV);
  expect(readPositionsFromVertices(changedVertices, vertexCount)).toEqual(
    readPositionsFromVertices(beforeVertices, vertexCount),
  );
  expect(changed.indices).toEqual(before.indices);
  expect(changed.aabb).toEqual(before.aabb);
  // Detached read before toggle remains untouched.
  expect(readUvFromVertices(beforeVertices, vertexCount)).toEqual(projectile.baseUV);

  resetCustomProjectileMesh(projectile);
  const reset = assets.read(projectile.meshHandle).unwrap();
  expect(readUvFromVertices(reset.vertices as Float32Array, vertexCount)).toEqual(projectile.baseUV);
  // Detached read after toggle remains untouched.
  expect(readUvFromVertices(changedVertices, vertexCount)).toEqual(projectile.alternateUV);

  projectile.dispose();
  expect(assets.validate(projectile.meshHandle).ok).toBe(false);
  assets.dispose();
});
