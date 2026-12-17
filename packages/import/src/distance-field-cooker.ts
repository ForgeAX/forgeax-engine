import {
  buildMeshDistanceField,
  buildVisibilityDistanceField,
  encodeMeshDistanceField,
  MESH_GEOMETRIC_DISTANCE_FIELD_CODEC,
  MESH_VISIBILITY_DISTANCE_FIELD_CODEC,
  type MeshDistanceFieldDescriptor,
  meshDistanceFieldSource,
  validateMeshDistanceFieldAttachment,
} from '@forgeax/engine-geometry';
import type { ImportedArtifactBody, MeshAsset } from '@forgeax/engine-types';

function unwrapReason<
  R extends
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly detail: { readonly reason: string } } },
>(result: R): Extract<R, { readonly ok: true }>['value'] {
  if (!result.ok) throw new TypeError(result.error.detail.reason);
  return result.value as Extract<R, { readonly ok: true }>['value'];
}

export interface MeshDistanceFieldProduct {
  readonly payload: MeshDistanceFieldDescriptor;
  readonly artifacts: Readonly<Record<'distance-field.bin', ImportedArtifactBody>>;
}

function distanceFieldProduct(
  sectionSidedness: readonly (0 | 1)[],
  geometric: boolean,
  body: Pick<ImportedArtifactBody, 'mediaType' | 'bytes'>,
): MeshDistanceFieldProduct {
  return {
    payload: { sectionSidedness },
    artifacts: {
      'distance-field.bin': {
        ...body,
        assetCodec: geometric
          ? MESH_GEOMETRIC_DISTANCE_FIELD_CODEC
          : MESH_VISIBILITY_DISTANCE_FIELD_CODEC,
      },
    },
  };
}

/** Explicit build-time source operation; the mesh retains its existing GUID. */
export async function cookMeshDistanceFieldProduct(
  mesh: MeshAsset,
  meshGuid: string,
  sampling: number | { readonly resolution: number },
  sectionSidedness: readonly (0 | 1)[],
): Promise<MeshDistanceFieldProduct> {
  if (!meshGuid) throw new TypeError('distance field requires its source mesh GUID');
  const geometric = typeof sampling !== 'number';
  const source = unwrapReason(meshDistanceFieldSource(mesh, { sectionSidedness }));
  if (geometric && !sectionSidedness.every((flag) => flag === sectionSidedness[0]))
    throw new TypeError('geometric fields require homogeneous signed-solid or two-sided coverage');
  const built = unwrapReason(
    typeof sampling === 'number'
      ? await buildVisibilityDistanceField(source.positions, source.indices, {
          voxelSize: sampling,
          triangleSidedness: source.triangleSidedness,
        })
      : await buildMeshDistanceField(source.positions, source.indices, {
          resolution: sampling.resolution,
          twoSided: sectionSidedness[0] === 1,
        }),
  );
  const bytes = unwrapReason(await encodeMeshDistanceField(built));
  return distanceFieldProduct(sectionSidedness, geometric, {
    mediaType: 'application/octet-stream',
    bytes,
  });
}

/** Re-publication uses the same asset-local artifact and validates against current geometry. */
export async function encodeMeshDistanceFieldProduct(
  mesh: MeshAsset,
): Promise<MeshDistanceFieldProduct | undefined> {
  const field = mesh.distanceField;
  if (field === undefined) return undefined;
  // Publication identity describes encoded bytes; it must never become part of those bytes.
  const { sectionSidedness, artifact: _, ...data } = field;
  unwrapReason(await validateMeshDistanceFieldAttachment(mesh, { sectionSidedness }, data));
  const bytes = unwrapReason(await encodeMeshDistanceField(data));
  return distanceFieldProduct(sectionSidedness, data.policy.kind !== 'sampled-visibility', {
    mediaType: 'application/octet-stream',
    bytes,
  });
}
