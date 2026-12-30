import { AssetGuid, isValidPackSourceKey, type PackageId } from '@forgeax/engine-pack/guid';
import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';

/**
 * Shared Pack material slot binding used by both `Model.finish()` and `Solid.finish()`.
 * Validates every exported slot against `materials`, emits inline `MaterialAsset`s under
 * `material/<slotName>`, and derives `defaultMaterial` via `AssetGuid.derive(packageId, sourceKey)`.
 */
export function bindFinishMaterials(
  meshKey: string,
  mesh: MeshAsset,
  packageId: PackageId | undefined,
  materials: Readonly<Record<string, MaterialAsset | string>>,
): Result<Readonly<Record<string, MeshAsset | MaterialAsset>>, ModelingError> {
  if (!(packageId instanceof Uint8Array) || packageId.byteLength !== 16) {
    return err(
      modelingError(
        'model-invalid-argument',
        'packageId is a 16-byte PackageId when finish() binds materials',
        { output: meshKey, field: 'packageId' },
        'pass packageId alongside materials so defaultMaterial GUIDs derive via AssetGuid.derive(packageId, sourceKey)',
      ),
    );
  }
  const outputs: Record<string, MeshAsset | MaterialAsset> = {};
  const boundSlots = [];
  for (const slot of mesh.materialSlots) {
    const name = slot.slotName;
    const material = materials[name];
    const sourceKey = typeof material === 'string' ? material : `material/${name}`;
    if (
      !isValidPackSourceKey(sourceKey) ||
      !Object.hasOwn(materials, name) ||
      (typeof material !== 'string' && material?.kind !== 'material')
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'each used slot names a material with a valid Pack source key',
          { output: meshKey, slot: name },
        ),
      );
    }
    if (typeof material !== 'string') outputs[sourceKey] = material;
    boundSlots.push({
      ...slot,
      defaultMaterial: AssetGuid.derive(packageId, sourceKey),
    });
  }
  outputs[meshKey] = { ...mesh, materialSlots: boundSlots };
  return ok(outputs);
}
