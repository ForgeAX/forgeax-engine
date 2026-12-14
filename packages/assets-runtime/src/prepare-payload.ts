import { withMeshAabb } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { copyPackData, packArrayStorage } from '@forgeax/engine-pack/runtime';
import { validateTerrain } from '@forgeax/engine-terrain';
import {
  type Asset,
  AssetError,
  type AssetErrorCode,
  type AssetErrorDetail,
  type AssetRef,
  collectWaterAssetReferences,
  err,
  type MaterialAsset,
  materialChildForbiddenFields,
  materialGuidText,
  ok,
  type Result,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';
import { prepareRuntimeIesProfile } from './loaders/contributions';
import {
  inferAtlasExtent,
  validateMeshPayload,
  validateTilesetPayload,
} from './payload-validate.js';
import { validateMaterialPasses, validateSpriteSlices } from './registry/validate-material.js';
import { isBrowserResolvableVideoUrl } from './video-source-provider';

const assetErr = (
  code: AssetErrorCode,
  expected: string,
  hint: string,
  detail?: AssetErrorDetail,
) => new AssetError({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });

const parseErr = (expected: string, hint: string, detail?: AssetErrorDetail) =>
  assetErr('asset-parse-failed', expected, hint, detail);

function prepareMaterialParentPayload(asset: Asset): Result<Asset, AssetError> {
  if (asset.kind !== 'material' || !('parentGuid' in asset) || typeof asset.parentGuid !== 'string')
    return ok(asset);
  const parentGuid = String(asset.parentGuid);
  const parent = AssetGuid.parse(parentGuid);
  if (!parent.ok)
    return err(
      parseErr(
        'a valid material parent GUID',
        `parent GUID '${parentGuid}' is not a valid UUID format`,
      ),
    );
  const forbidden = materialChildForbiddenFields({
    ...asset,
    parent: parent.value,
  } as unknown as MaterialAsset);
  if (forbidden.length)
    return err(
      parseErr(
        'parent-bearing material to contain only parent and values',
        'remove root-owned colorSpace, passes, and parameters from the child payload',
        { field: 'material-child-contract', got: forbidden },
      ),
    );
  return ok({
    kind: 'material',
    parent: parent.value,
    ...(asset.values === undefined ? {} : { values: asset.values }),
  });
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
      return copyPackData(asset) as Asset;
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
      assertPrivateMeshStorage(asset);
    }
  }
  return structuredClone(asset);
}

/** Built-in kinds whose payload validator belongs to the package of their decoder. */
export function ownerValidatesPayload(kind: string): boolean {
  return kind.startsWith('water-');
}

/**
 * Domain preparation has no Catalog, World or GPU side effects. A payload of a kind in
 * `ownerValidatesPayload` arrives here already validated by its decoder.
 */
export function prepareAssetPayload(asset: Asset): Result<Asset, AssetError> {
  if (asset.kind === 'subsurface-profile' && !subsurfaceProfileShape(asset))
    return err(
      assetErr(
        'asset-invalid-value',
        'valid RGB albedo and representable positive Burley distances',
        'check the profile in millimetres',
      ),
    );
  if (asset.kind === 'ies-profile') return prepareRuntimeIesProfile(asset);
  if (asset.kind === 'video' && !isBrowserResolvableVideoUrl(asset.url))
    return err(
      assetErr(
        'asset-invalid-value',
        'a browser-resolvable video URL descriptor',
        'provide an http(s) or relative video URL accepted by the video loader',
      ),
    );
  if (asset.kind === 'terrain') {
    const valid = validateTerrain(asset);
    if (!valid.ok) return err(parseErr(valid.error.expected, valid.error.hint));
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
      return parseErr(
        `parent GUID ${parent} to reference a MaterialAsset`,
        `loading parent material ${parent} for child ${guid}: repair the material reference`,
      );
  }
  const requireRef = (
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
    return parseErr(
      `${field} ${normalized} to reference a ${expectedLabel} asset in the declared closure`,
      `repair ${field} on ${asset.kind} ${guid}; it currently resolves to ${actualKind}`,
      { guid, dependencyGuid: normalized, expectedKind: expectedLabel, actualKind },
    );
  };
  if (
    asset.kind === 'water-body' ||
    asset.kind === 'water-simulation-recipe' ||
    asset.kind === 'water-zone'
  ) {
    for (const [target, expectedKind, field] of collectWaterAssetReferences(asset, {
      scope: 'authored',
      runtimeOnly: true,
    })) {
      if (
        !target &&
        ((asset.kind === 'water-body' && field !== 'surfaceMaterialGuid') ||
          asset.kind === 'water-zone')
      )
        continue;
      const label =
        asset.kind === 'water-body' &&
        expectedKind === 'material' &&
        field !== 'surfaceMaterialGuid'
          ? 'bodyMaterialSlot'
          : field;
      const error = requireRef(target, expectedKind, label);
      if (error) return error;
    }
    return undefined;
  }
  return asset.kind === 'mesh' ? validateMeshReferences(asset, guid, direct, kind) : undefined;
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
      return parseErr(
        'source GUIDs in Pack Mesh material references',
        `repair materialSlots[${slotIndex}] of mesh ${guid}`,
      );
    const defaultMaterialGuid = AssetGuid.format(slot.defaultMaterial).toLowerCase();
    const actualKind = direct.has(defaultMaterialGuid)
      ? (kind(defaultMaterialGuid) ?? 'missing')
      : 'missing-ref-edge';
    if (actualKind !== 'material')
      return parseErr(
        `mesh ${guid} materialSlots[${slotIndex}] (${slot.slotName}) default ${defaultMaterialGuid} to reference a MaterialAsset`,
        `recook mesh ${guid}; slot ${slotIndex} '${slot.slotName}' resolves to ${actualKind}, not 'material'`,
        {
          meshAssetGuid: guid,
          slotIndex,
          slotName: slot.slotName,
          defaultMaterialGuid,
          actualKind,
        },
      );
  }
  for (const lod of asset.lods ?? []) {
    if (typeof lod.mesh === 'number')
      return parseErr(
        'source GUIDs in Pack Mesh LOD references',
        `repair LOD references of mesh ${guid}`,
      );
    const target = AssetGuid.format(lod.mesh).toLowerCase();
    if (!direct.has(target) || kind(target) !== 'mesh')
      return parseErr(
        'each LOD to reference a MeshAsset in the declared closure',
        `repair LOD ${target} of mesh ${guid}`,
      );
  }
  return undefined;
}
