import {
  buildMeshDistanceField,
  buildVisibilityDistanceField,
  type DistanceFieldPolicy,
  encodeMeshDistanceField,
  MESH_DISTANCE_FIELD_GENERATION_VERSION,
  MESH_GEOMETRIC_DISTANCE_FIELD_CODEC,
  MESH_VISIBILITY_DISTANCE_FIELD_CODEC,
  type MeshDistanceFieldDescriptor,
  meshDistanceFieldSource,
  validateMeshDistanceFieldAttachment,
} from '@forgeax/engine-geometry';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import type { ImportedArtifactBody, MeshAsset } from '@forgeax/engine-types';

function unwrapReason<
  R extends
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly detail: { readonly reason: string } } },
>(result: R): Extract<R, { readonly ok: true }>['value'] {
  if (!result.ok) throw new TypeError(result.error.detail.reason);
  return result.value as Extract<R, { readonly ok: true }>['value'];
}

export type DistanceFieldCookInput = {
  readonly meshGuid: string;
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
} & (
  | { readonly policy?: 'geometric'; readonly resolution?: number; readonly twoSided?: boolean }
  | {
      readonly policy: 'sampled-visibility';
      readonly voxelSize: number;
      readonly triangleSidedness: ArrayLike<number>;
      readonly closestPointBudget?: number;
      readonly signRayBudget?: number;
    }
);
export interface DistanceFieldCookPayload {
  readonly meshGuid: string;
  readonly meshDigest: string;
  readonly policy: DistanceFieldPolicy['kind'];
  readonly artifact: 'distance-field.bin';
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

/** Explicit derived-data operation on an existing mesh GUID, registered by its build owner. */
export function createMeshDistanceFieldCooker(): NativeCooker<
  DistanceFieldCookPayload,
  DistanceFieldCookInput
> {
  return {
    key: 'mesh-distance-field',
    async cook(input) {
      if (!input.meshGuid) throw new TypeError('distance field requires its source mesh GUID');
      if (
        input.policy !== undefined &&
        input.policy !== 'geometric' &&
        input.policy !== 'sampled-visibility'
      )
        throw new TypeError('unknown distance-field cook policy');
      const built = unwrapReason(
        input.policy === 'sampled-visibility'
          ? await buildVisibilityDistanceField(input.positions, input.indices, input)
          : await buildMeshDistanceField(input.positions, input.indices, input),
      );
      const bytes = unwrapReason(await encodeMeshDistanceField(built));
      return {
        guid: input.meshGuid,
        payload: {
          meshGuid: input.meshGuid,
          meshDigest: built.meshDigest,
          policy: built.policy.kind,
          artifact: 'distance-field.bin',
        },
        refs: [],
        artifacts: {
          'distance-field.bin': { mediaType: 'application/octet-stream', bytes },
        },
        inputFingerprint: `mesh-distance-field:${MESH_DISTANCE_FIELD_GENERATION_VERSION}:${built.meshDigest}:${built.spacing}:${JSON.stringify(built.policy)}`,
      };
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
  const geometric = typeof sampling !== 'number';
  const source = unwrapReason(meshDistanceFieldSource(mesh, { sectionSidedness }));
  if (geometric && !sectionSidedness.every((flag) => flag === sectionSidedness[0]))
    throw new TypeError('geometric fields require homogeneous signed-solid or two-sided coverage');
  const cooked = await createMeshDistanceFieldCooker().cook({
    meshGuid,
    positions: source.positions,
    indices: source.indices,
    ...(typeof sampling === 'number'
      ? {
          policy: 'sampled-visibility' as const,
          voxelSize: sampling,
          triangleSidedness: source.triangleSidedness,
        }
      : {
          policy: 'geometric' as const,
          resolution: sampling.resolution,
          twoSided: sectionSidedness[0] === 1,
        }),
  });
  const body = cooked.artifacts['distance-field.bin'];
  if (!body) throw new TypeError('distance field cooker omitted its artifact');
  return distanceFieldProduct(sectionSidedness, geometric, body);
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
