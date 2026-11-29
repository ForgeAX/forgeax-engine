import { withMeshAabb } from '@forgeax/engine-geometry';
import { isBrowserResolvableVideoUrl } from '@forgeax/engine-graphics-extras';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { copyPackData, packArrayStorage } from '@forgeax/engine-pack/runtime';
import { validateTerrain } from '@forgeax/engine-terrain';
import {
  type Asset,
  AssetError,
  type AssetRef,
  err,
  type MaterialAsset,
  materialChildForbiddenFields,
  materialGuidText,
  ok,
  type Result,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';
import { validateWaterRuntimeAsset } from '@forgeax/engine-water';
import { prepareRuntimeIesProfile } from './loaders/ies-profile';
import {
  inferAtlasExtent,
  validateMeshPayload,
  validateTilesetPayload,
} from './payload-validate.js';
import { validateMaterialPasses, validateSpriteSlices } from './registry/validate-material.js';

function validateWaterBodyReferences(
  asset: Extract<Asset, { kind: 'water-body' }>,
  requireWaterReference: (
    target: string,
    expectedKind: string,
    field: string,
  ) => AssetError | undefined,
): AssetError | undefined {
  const required: readonly (readonly [string, string, string])[] = [
    [asset.surfaceMaterialGuid, 'material', 'surfaceMaterialGuid'],
    ...(asset.zoneGuid ? [[asset.zoneGuid, 'water-zone', 'zoneGuid'] as const] : []),
    ...(asset.waveSetGuid ? [[asset.waveSetGuid, 'water-wave-set', 'waveSetGuid'] as const] : []),
    ...(asset.customMeshOverrideGuid
      ? [[asset.customMeshOverrideGuid, 'mesh', 'customMeshOverrideGuid'] as const]
      : []),
    ...(asset.collision.meshGuid
      ? [[asset.collision.meshGuid, 'mesh', 'collision.meshGuid'] as const]
      : []),
    ...[
      asset.riverToLakeTransitionMaterialGuid,
      asset.riverToOceanTransitionMaterialGuid,
      asset.waterInfoMaterialGuid,
      asset.lodMaterialGuid,
      asset.underwaterPostProcessMaterialGuid,
    ]
      .filter((target): target is string => !!target)
      .map((target) => [target, 'material', 'bodyMaterialSlot'] as const),
  ];
  for (const [target, expectedKind, field] of required) {
    const error = requireWaterReference(target, expectedKind, field);
    if (error) return error;
  }
  return undefined;
}

function validateWaterSimulationReferences(
  asset: Extract<Asset, { kind: 'water-simulation-recipe' }>,
  requireWaterReference: (
    target: string,
    expectedKind: string | readonly string[],
    field: string,
  ) => AssetError | undefined,
): AssetError | undefined {
  for (const [target, expectedKind, field] of [
    ...asset.materialGuids.map((target) => [target, 'material', 'materialGuids'] as const),
    ...asset.textureGuids.map((target) => [target, 'texture', 'textureGuids'] as const),
    ...('impulseNoiseGuid' in asset
      ? [[asset.impulseNoiseGuid, ['texture', 'gpu-texture'], 'impulseNoiseGuid'] as const]
      : []),
    ...('shallowStageConfig' in asset && asset.shallowStageConfig
      ? asset.shallowStageConfig.materialGuids.map(
          (target) => [target, 'material', 'shallowStageConfig.materialGuids'] as const,
        )
      : []),
    ...('riverBakeConfig' in asset && asset.riverBakeConfig
      ? [
          [
            asset.riverBakeConfig.sourceBodyGuid,
            'water-body',
            'riverBakeConfig.sourceBodyGuid',
          ] as const,
        ]
      : []),
    ...('oceanPatchConfig' in asset && asset.oceanPatchConfig?.algorithm === 'ocean-spectrum-fft/2'
      ? [
          [
            asset.oceanPatchConfig.noiseTextureGuid,
            'texture',
            'oceanPatchConfig.noiseTextureGuid',
          ] as const,
        ]
      : []),
  ]) {
    const error = requireWaterReference(target, expectedKind, field);
    if (error) return error;
  }
  return undefined;
}

function prepareMaterialParentPayload(asset: Asset): Result<Asset, AssetError> {
  let prepared = asset;
  if (asset.kind === 'material' && 'parentGuid' in asset && typeof asset.parentGuid === 'string') {
    const parentGuid = String(asset.parentGuid);
    const parent = AssetGuid.parse(parentGuid);
    if (!parent.ok)
      return err(
        new AssetError({
          code: 'asset-parse-failed',
          expected: 'a valid material parent GUID',
          hint: `parent GUID '${parentGuid}' is not a valid UUID format`,
        }),
      );
    const child = { ...asset, parent: parent.value };
    const forbidden = materialChildForbiddenFields(child as unknown as MaterialAsset);
    if (forbidden.length)
      return err(
        new AssetError({
          code: 'asset-parse-failed',
          expected: 'parent-bearing material to contain only parent and values',
          hint: 'remove root-owned colorSpace, passes, and parameters from the child payload',
          detail: { field: 'material-child-contract', got: forbidden },
        }),
      );
    prepared = {
      kind: 'material',
      parent: parent.value,
      ...(asset.values === undefined ? {} : { values: asset.values }),
    };
  }
  return ok(prepared);
}

export function assertPrivateMeshStorage(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (ArrayBuffer.isView(value)) {
    packArrayStorage(value); // Uses intrinsic getters and rejects shared backing storage.
    return;
  }
  if (value instanceof ArrayBuffer) return;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
    throw new TypeError('prepared Mesh requires plain data and private binary storage');
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, 'value'))
      throw new TypeError('prepared Mesh requires data properties');
    assertPrivateMeshStorage(descriptor.value, seen);
  }
}

/** Copy private domain data before exposing it to a mutable consumer. */
export function copyPreparedAsset(asset: Asset): Asset {
  if (asset.kind === 'mesh') {
    try {
      // Native Mesh buffers can be copied without structured-clone serialization.
      return copyPackData(asset) as Asset;
    } catch (cause) {
      // Loader output is wider than Pack input (ArrayBuffer, undefined, -0).
      // Preserve that domain contract without relaxing untrusted input capture.
      if (!(cause instanceof TypeError)) throw cause;
      // structuredClone preserves SharedArrayBuffer aliases, so it alone cannot isolate bytes.
      assertPrivateMeshStorage(asset);
    }
  }
  return structuredClone(asset);
}

/** Domain preparation has no Catalog, World or GPU side effects. */
export function prepareAssetPayload(asset: Asset): Result<Asset, AssetError> {
  if (asset.kind.startsWith('water-')) {
    const valid = validateWaterRuntimeAsset(asset);
    if (!valid.ok)
      return err(
        new AssetError({
          code: 'asset-parse-failed',
          expected: valid.error.expected,
          hint: valid.error.hint,
        }),
      );
    asset = valid.value;
  }
  if (asset.kind === 'subsurface-profile' && !subsurfaceProfileShape(asset))
    return err(
      new AssetError({
        code: 'asset-invalid-value',
        expected: 'valid RGB albedo and representable positive Burley distances',
        hint: 'check the profile in millimetres',
      }),
    );
  if (asset.kind === 'ies-profile') return prepareRuntimeIesProfile(asset);
  if (asset.kind === 'video' && !isBrowserResolvableVideoUrl(asset.url))
    return err(
      new AssetError({
        code: 'asset-invalid-value',
        expected: 'a browser-resolvable video URL descriptor',
        hint: 'provide an http(s) or relative video URL accepted by the video loader',
      }),
    );
  if (asset.kind === 'terrain') {
    const valid = validateTerrain(asset);
    if (!valid.ok)
      return err(
        new AssetError({
          code: 'asset-parse-failed',
          expected: valid.error.expected,
          hint: valid.error.hint,
        }),
      );
  }
  const parent = prepareMaterialParentPayload(asset);
  if (!parent.ok) return parent;
  const prepared = parent.value;
  const meshError = validateMeshPayload(prepared);
  if (meshError) return err(meshError);
  if (prepared.kind === 'tileset') {
    const error = validateTilesetPayload(prepared, inferAtlasExtent(prepared));
    if (error) return err(error);
  }
  if (prepared.kind === 'material') {
    const error = validateMaterialPasses(prepared) ?? validateSpriteSlices(prepared);
    if (error) return err(error);
  }
  return ok(prepared.kind === 'mesh' ? withMeshAabb(prepared) : prepared);
}

/** Validate typed domain edges against the same fixed reference closure for both input forms. */
export function validateAssetReferences(
  asset: Asset,
  guid: string,
  refs: readonly AssetRef[],
  kind: (guid: string) => string | undefined,
): AssetError | undefined {
  const direct = new Set(refs.map((ref) => ref.guid.toLowerCase()));
  if (asset.kind === 'material' && asset.parent !== undefined) {
    const parent = materialGuidText(asset.parent).toLowerCase();
    if (!direct.has(parent) || kind(parent) !== 'material')
      return new AssetError({
        code: 'asset-parse-failed',
        expected: `parent GUID ${parent} to reference a MaterialAsset`,
        hint: `loading parent material ${parent} for child ${guid}: repair the material reference`,
      });
  }
  const requireWaterReference = (
    target: string,
    expectedKind: string | readonly string[],
    field: string,
  ): AssetError | undefined => {
    const normalized = target.toLowerCase();
    const actualKind = direct.has(normalized)
      ? (kind(normalized) ?? 'missing')
      : 'missing-ref-edge';
    if (
      typeof expectedKind === 'string'
        ? actualKind === expectedKind
        : expectedKind.includes(actualKind)
    )
      return undefined;
    const expectedLabel =
      typeof expectedKind === 'string' ? expectedKind : expectedKind.join(' or ');
    return new AssetError({
      code: 'asset-parse-failed',
      expected: `${field} ${normalized} to reference a ${expectedLabel} asset in the declared closure`,
      hint: `repair ${field} on ${asset.kind} ${guid}; it currently resolves to ${actualKind}`,
      detail: { guid, dependencyGuid: normalized, expectedKind: expectedLabel, actualKind },
    });
  };
  if (asset.kind === 'water-body') {
    return validateWaterBodyReferences(asset, requireWaterReference);
  }
  if (asset.kind === 'water-brush-recipe') {
    const required: readonly (readonly [string, string, string])[] = [
      [asset.baseTerrainGuid, 'terrain', 'baseTerrainGuid'],
      ...asset.sourceBodyGuids.map((target) => [target, 'water-body', 'sourceBodyGuids'] as const),
      ...asset.curves.map((target) => [target, 'texture', 'curves'] as const),
      ...asset.textures.map((target) => [target, 'texture', 'textures'] as const),
    ];
    for (const [target, expectedKind, field] of required) {
      const error = requireWaterReference(target, expectedKind, field);
      if (error) return error;
    }
    return undefined;
  }
  if (asset.kind === 'water-simulation-recipe') {
    return validateWaterSimulationReferences(asset, requireWaterReference);
  }
  if (asset.kind === 'water-zone') {
    for (const [target, expectedKind, field] of [
      [asset.farMaterialGuid, 'material', 'farMaterialGuid'],
    ] as const) {
      if (!target) continue;
      const error = requireWaterReference(target, expectedKind, field);
      if (error) return error;
    }
    return undefined;
  }
  if (asset.kind !== 'mesh') return undefined;
  return validateMeshReferences(asset, guid, direct, kind);
}

function validateMeshReferences(
  asset: Extract<Asset, { kind: 'mesh' }>,
  guid: string,
  direct: ReadonlySet<string>,
  kind: (guid: string) => string | undefined,
): AssetError | undefined {
  for (const [slotIndex, slot] of asset.materialSlots.entries()) {
    if (slot.defaultMaterial === undefined) continue;
    if (typeof slot.defaultMaterial === 'number')
      return new AssetError({
        code: 'asset-parse-failed',
        expected: 'source GUIDs in Pack Mesh material references',
        hint: `repair materialSlots[${slotIndex}] of mesh ${guid}`,
      });
    const defaultMaterialGuid = AssetGuid.format(slot.defaultMaterial).toLowerCase();
    const actualKind = direct.has(defaultMaterialGuid)
      ? (kind(defaultMaterialGuid) ?? 'missing')
      : 'missing-ref-edge';
    if (actualKind === 'material') continue;
    return new AssetError({
      code: 'asset-parse-failed',
      expected: `mesh ${guid} materialSlots[${slotIndex}] (${slot.slotName}) default ${defaultMaterialGuid} to reference a MaterialAsset`,
      hint: `recook mesh ${guid}; slot ${slotIndex} '${slot.slotName}' resolves to ${actualKind}, not 'material'`,
      detail: {
        meshAssetGuid: guid,
        slotIndex,
        slotName: slot.slotName,
        defaultMaterialGuid,
        actualKind,
      },
    });
  }
  for (const lod of asset.lods ?? []) {
    if (typeof lod.mesh === 'number')
      return new AssetError({
        code: 'asset-parse-failed',
        expected: 'source GUIDs in Pack Mesh LOD references',
        hint: `repair LOD references of mesh ${guid}`,
      });
    const target = AssetGuid.format(lod.mesh).toLowerCase();
    if (!direct.has(target) || kind(target) !== 'mesh')
      return new AssetError({
        code: 'asset-parse-failed',
        expected: 'each LOD to reference a MeshAsset in the declared closure',
        hint: `repair LOD ${target} of mesh ${guid}`,
      });
  }
  return undefined;
}
