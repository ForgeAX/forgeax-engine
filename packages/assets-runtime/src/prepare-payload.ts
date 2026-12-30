import { withMeshAabb } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  type AssetReferenceCollector,
  type CollectedAssetReference,
  copyPackData,
  getAssetReferenceCollector,
  getPayloadPreparer,
  hasAssetReferenceCollector,
  hasPayloadPreparer,
  type PayloadPreparer,
  packArrayStorage,
  registerAssetReferenceCollector,
  registerPayloadPreparer,
} from '@forgeax/engine-pack/runtime';
import {
  type Asset,
  AssetError,
  type AssetErrorCode,
  type AssetErrorDetail,
  type AssetRef,
  createMaterialError,
  err,
  type MaterialAsset,
  type MaterialError,
  materialChildForbiddenFields,
  materialGuidText,
  ok,
  type Result,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';
import { getAssetDomainHandler } from '@forgeax/engine-types/internal/domain-hooks';
import { prepareRuntimeIesProfile } from './loaders/contributions';
import { validateMeshPayload } from './payload-validate.js';
import { validateMaterialPasses } from './registry/validate-material.js';
import { isBrowserResolvableVideoUrl } from './video-source-provider';

export {
  type AssetReferenceCollector,
  type CollectedAssetReference,
  getAssetReferenceCollector,
  getPayloadPreparer,
  hasAssetReferenceCollector,
  hasPayloadPreparer,
  type PayloadPreparer,
  registerAssetReferenceCollector,
  registerPayloadPreparer,
};

const assetErr = (
  code: AssetErrorCode,
  expected: string,
  hint: string,
  detail?: AssetErrorDetail,
) => new AssetError({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });

const parseErr = (expected: string, hint: string, detail?: AssetErrorDetail) =>
  assetErr('asset-parse-failed', expected, hint, detail);

function validateMaterialParent(asset: Asset): Result<Asset, AssetError | MaterialError> {
  if (asset.kind !== 'material') return ok(asset);
  const raw = asset as { readonly parent?: unknown; readonly parentGuid?: unknown };
  if (Object.hasOwn(raw, 'parentGuid') && raw.parentGuid !== undefined) {
    return err(
      parseErr(
        'canonical parent field instead of legacy parentGuid',
        'replace legacy parentGuid with parent containing the parent material GUID',
      ),
    );
  }
  if (raw.parent === undefined) return ok(asset);
  const parentText =
    typeof raw.parent === 'string'
      ? raw.parent
      : raw.parent instanceof Uint8Array && raw.parent.byteLength === 16
        ? materialGuidText(raw.parent)
        : undefined;
  if (parentText === undefined || !AssetGuid.parse(parentText).ok) {
    return err(
      parseErr(
        'a valid material parent GUID',
        `parent GUID '${String(raw.parent)}' is not a valid UUID format`,
      ),
    );
  }
  const forbidden = materialChildForbiddenFields(asset as MaterialAsset);
  if (forbidden.length > 0) {
    return err(
      createMaterialError('material-child-contract-invalid', {
        code: 'material-child-contract-invalid',
        material: '<material>',
        parent: parentText,
        forbidden,
        action: 'remove-forbidden-fields',
      }),
    );
  }
  return ok(asset);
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

/** Asset kinds whose payload validator belongs to the package of their registered decoder. */
export function ownerValidatesPayload(kind: string): boolean {
  return hasPayloadPreparer(kind);
}

/**
 * Domain preparation has no Catalog, World or GPU side effects. A payload of a kind in
 * `ownerValidatesPayload` arrives here already validated by its decoder.
 */
export function prepareAssetPayload(asset: Asset): Result<Asset, AssetError | MaterialError> {
  const registeredPreparer = getPayloadPreparer(asset.kind);
  if (registeredPreparer !== undefined) {
    const customPrepared = registeredPreparer(asset);
    if (!customPrepared.ok) return customPrepared;
    asset = customPrepared.value;
  }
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
  const domainHandler = getAssetDomainHandler(asset.kind);
  if (domainHandler?.validate !== undefined) {
    const valid = domainHandler.validate(asset);
    if (!valid.ok && valid.error !== undefined) {
      return err(parseErr(valid.error.expected, valid.error.hint));
    }
  }
  const parentValid = validateMaterialParent(asset);
  if (!parentValid.ok) return parentValid;
  const prepared = parentValid.value;
  const meshError = validateMeshPayload(prepared);
  if (meshError) return err(meshError);
  if (prepared.kind === 'material') {
    const error = validateMaterialPasses(prepared);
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
  const collector = getAssetReferenceCollector(asset.kind);
  if (collector !== undefined) {
    for (const reference of collector(asset)) {
      const error = requireRef(reference.target, reference.expectedKind, reference.field);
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
