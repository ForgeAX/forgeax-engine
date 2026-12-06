import { definePack } from '@forgeax/engine/pack/source';
import type { MeshAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { MESH_KEYS, PACKAGE_IDS } from '../shared/asset-refs.ts';
import { buildFixtureMeshes } from './fixtures.ts';
import { buildZoneAMeshes } from './zone-a.ts';
import { buildZoneBMeshes } from './zone-b.ts';
import { buildZoneCMeshes } from './zone-c.ts';
import { buildZoneDEMeshes } from './zone-de.ts';

function buildAllCourtyardMeshes(): Record<string, MeshAsset> {
  const meshes: Record<string, MeshAsset> = {
    ...buildZoneAMeshes(),
    ...buildZoneBMeshes(),
    ...buildZoneCMeshes(),
    ...buildZoneDEMeshes(),
    ...buildFixtureMeshes(),
  };

  // Exhaustive contract guard: ensure every MESH_KEYS entry is authored.
  const meshKeys = new Set(Object.keys(meshes));
  for (const key of Object.values(MESH_KEYS)) {
    if (!meshKeys.has(key)) {
      throw new Error(`Missing procedural mesh in geometry.pack.ts for key "${key}"`);
    }
  }
  return meshes;
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.geometry,
  name: 'Light Function Courtyard / Procedural Geometry',
  build: () => ok(buildAllCourtyardMeshes()),
});
