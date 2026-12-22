import { buildMeshCardLayout, createSphereGeometry } from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';

/** The actual authored triangles and Card layout share one source. */
export async function sceneSphere(): Promise<MeshAsset> {
  const mesh = createSphereGeometry(1, 32, 24).unwrap();
  return cookSceneMesh(mesh);
}

export async function cookSceneMesh(mesh: MeshAsset, _voxelSize?: number): Promise<MeshAsset> {
  const indices = mesh.indices;
  if (!indices) throw new Error('Indexed scene mesh required');
  return {
    ...mesh,
    cardLayout: (
      await buildMeshCardLayout(mesh.attributes.position as Float32Array, indices)
    ).unwrap(),
  };
}
