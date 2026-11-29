import { type MeshAsset, sha256 } from '@forgeax/engine-types';
import { copyMeshAttribute } from './mesh-storage';

export function deformationMeshSignature(mesh: MeshAsset): string {
  const parts: Uint8Array[] = [];
  for (const key of ['position', 'normal', 'tangent'] as const) {
    const channel = copyMeshAttribute(mesh, key);
    if (channel) parts.push(new Uint8Array(channel.buffer, channel.byteOffset, channel.byteLength));
  }
  if (mesh.indices) parts.push(new Uint8Array(Uint32Array.from(mesh.indices).buffer));
  return sha256(parts);
}
