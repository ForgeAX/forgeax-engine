import { buildMeshCardLayout } from '@forgeax/engine-geometry';
import { AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { GltfMaterialIr, GltfMeshIr } from './parse-gltf.js';

function derivedMeshFailure(
  field: 'meshCards',
  value: unknown,
  expected: string,
  hint: string,
  reason: string,
) {
  return err(
    new AssetError({
      code: 'asset-parse-failed',
      expected,
      hint,
      detail: { field, value, reason },
    }),
  );
}

function resolvePrimitiveSidedness(
  primitive: GltfMeshIr,
  materials: readonly GltfMaterialIr[],
  translucentMessage: string,
): 0 | 1 | string {
  if (primitive.materialIndex === null) return 0;
  const material = materials[primitive.materialIndex];
  if (!material) return 'missing source material';
  if (material.alphaMode === 'BLEND') return translucentMessage;
  return material.doubleSided ? 1 : 0;
}

function buildCardTriangleSidedness(
  mesh: MeshAsset,
  indices: Uint16Array | Uint32Array,
  primitives: readonly GltfMeshIr[],
  materials: readonly GltfMaterialIr[],
): Uint8Array | string {
  const sidedness = new Uint8Array(indices.length / 3);
  let indexEnd = 0;
  for (const [index, submesh] of mesh.submeshes.entries()) {
    if (submesh.topology !== 'triangle-list') return 'cards require triangle-list topology';
    const primitive = primitives[index];
    if (!primitive) return 'missing source primitive';
    const count = mesh.indices ? submesh.indexCount : submesh.vertexCount;
    const offset = mesh.indices ? submesh.indexOffset : indexEnd;
    if (offset !== indexEnd || count < 3 || count % 3 !== 0 || offset + count > indices.length) {
      return 'mesh sections must partition the triangle index buffer';
    }
    const side = resolvePrimitiveSidedness(
      primitive,
      materials,
      'translucent sections are not admitted by the static card producer',
    );
    if (typeof side === 'string') return side;
    sidedness.fill(side, offset / 3, (offset + count) / 3);
    indexEnd += count;
  }
  return indexEnd === indices.length ? sidedness : 'mesh sections do not cover the entire geometry';
}

/** Opt-in derived geometry follows the ordinary mesh product, never the frame loop. */
export async function cookGltfMeshCards(
  mesh: MeshAsset,
  primitives: readonly GltfMeshIr[],
  materials: readonly GltfMaterialIr[],
  settings: unknown,
): Promise<Result<MeshAsset, AssetError>> {
  if (settings === undefined || settings === false) return ok(mesh);
  const fail = (reason: string) =>
    derivedMeshFailure(
      'meshCards',
      settings,
      'meshCards settings and static triangle-list mesh geometry',
      'Repair meshCards in the source Meta and reimport the same mesh GUID.',
      reason,
    );
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    return fail('use false or an object containing resolution and maxCards');
  }
  const input = settings as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== 'resolution' && key !== 'maxCards')) {
    return fail('unknown meshCards setting');
  }
  const resolution = input.resolution ?? 16;
  const maxCards = input.maxCards ?? 24;
  if (typeof resolution !== 'number' || typeof maxCards !== 'number') {
    return fail('resolution and maxCards must be numbers');
  }
  const positions = mesh.attributes.position;
  if (
    !(positions instanceof Float32Array) ||
    mesh.morphTargets ||
    mesh.attributes.skinIndex ||
    primitives.length !== mesh.submeshes.length
  ) {
    return fail('cards require undeformed float32 positions and one primitive per submesh');
  }
  const indices = mesh.indices ?? Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
  if (indices.length % 3 !== 0) return fail('cards require indexed triangles');
  const triangleSidedness = buildCardTriangleSidedness(mesh, indices, primitives, materials);
  if (typeof triangleSidedness === 'string') return fail(triangleSidedness);
  const built = await buildMeshCardLayout(positions, indices, {
    resolution,
    maxCards,
    triangleSidedness,
  });
  return built.ok ? ok({ ...mesh, cardLayout: built.value }) : built;
}
