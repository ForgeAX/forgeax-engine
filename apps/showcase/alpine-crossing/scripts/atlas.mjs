import { deriveVertexLayoutProjectionFromMask } from '@forgeax/engine/geometry';
import { decodeClusterLodBin, encodeClusterLodBin } from '@forgeax/engine/pack';

export const tiles = 6;

// Map all LODs and the fallback to the same contiguous terrain atlas after
// simplification. The two source digests continue to describe the original
// mesh and builder input. The manifest hashes the final encoded payload.
export function atlasGeometry(key, bytes) {
  if (!key.startsWith('land_')) return bytes;
  const [, i, j] = key.split('_').map(Number);
  const a = decodeClusterLodBin(bytes).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(a.header.attributeMask).unwrap();
  const uv = layout.attributes.find((attr) => attr.key === 'uv');
  if (uv?.format !== 'float32x2' || layout.arrayStride !== a.header.vertexStrideBytes)
    throw Error('Invalid terrain vertex layout');
  const vertexBytes = a.vertexBytes.slice();
  const f = new Float32Array(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.length / 4);
  for (let k = uv.offset / 4; k < f.length; k += layout.arrayStride / 4) {
    f[k] = (i + tiles / 2 + f[k]) / tiles;
    f[k + 1] = (j + tiles / 2 + f[k + 1]) / tiles;
  }
  return encodeClusterLodBin({ ...a.header, ...a, vertexBytes }).unwrap();
}
