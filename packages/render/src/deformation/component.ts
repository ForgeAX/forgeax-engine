import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { defineComponent, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { AssetError, type ClothAsset, err, ok, type SoftBodyAsset } from '@forgeax/engine-types';

export const Cloth = defineComponent('Cloth', {
  asset: { type: 'asset<cloth>' },
  poseRevision: { type: 'u32', default: 0 },
  sequence: { type: 'u32', default: 0 },
  positions: { type: 'array<f32>' },
});
export const SoftBody = defineComponent('SoftBody', {
  asset: { type: 'asset<soft-body>' },
  poseRevision: { type: 'u32', default: 0 },
  sequence: { type: 'u32', default: 0 },
  positions: { type: 'array<f32>' },
});
export const SOFT_BODY_FEATURE = 'soft-body-volume';
export const CLOTH_FEATURE = 'cloth-surface';
export function deformationResource(world: string, entity: number) {
  return `cloth-${world}-${entity}`;
}

/** Capture a publication target before a game or simulation step begins. */
export function clothPoseWriter(world: World, entity: EntityHandle) {
  return poseWriter(world, entity, Cloth);
}
export function softBodyPoseWriter(world: World, entity: EntityHandle) {
  return poseWriter(world, entity, SoftBody);
}
function poseWriter(
  world: World,
  entity: EntityHandle,
  componentType: typeof Cloth | typeof SoftBody,
) {
  const read =
    componentType === Cloth ? () => world.get(entity, Cloth) : () => world.get(entity, SoftBody);
  const component = read();
  if (!component.ok) return component;
  const handle = component.value.asset;
  const owner = runtimeAssets(world.assets);
  const revision = owner.version(handle);
  if (!revision.ok) return revision;
  const payload = world.assets?.read<'cloth' | 'soft-body', ClothAsset | SoftBodyAsset>(handle);
  if (!payload?.ok) return err(invalidPose('a live deformation asset'));
  const length = payload.value.rest.length;
  const version = revision.value;
  return ok((sequence: number, positions: Float32Array) => {
    const current = read();
    if (!current.ok) return current;
    if (handle !== current.value.asset || owner.revisionOf(handle) !== version)
      return err(invalidPose('the same live entity and asset revision as the captured target'));
    if (
      !Number.isInteger(sequence) ||
      sequence <= 0 ||
      sequence > 0xffffffff ||
      (current.value.poseRevision === version && sequence <= current.value.sequence)
    )
      return err(invalidPose('a newer positive pose sequence'));
    if (positions.length !== length || !positions.every(Number.isFinite))
      return err(invalidPose('a complete finite mesh-local control pose'));
    return world.set(entity, componentType, { positions, poseRevision: version, sequence });
  });
}
function invalidPose(expected: string) {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'capture the current deformation target and publish a complete pose in order',
  });
}
