import type { World } from '@forgeax/engine-ecs';
import {
  type AssetHandle,
  err,
  ok,
  type Result,
  type SampledTextureAsset,
} from '@forgeax/engine-types';
import { type RenderResourceScope, worldRenderResources } from '../../resource-scope';
import type {
  CloudMaterialAsset,
  CloudMaterialInstanceAsset,
  CloudParameterValue,
  VolumeMaterialSettings,
} from '../contracts';
import { type CloudLayerError, CloudLayerInvalidParameterError } from '../errors';
import { resolveCloudMaterial, type VolumeTextureDescriptor } from './material';
import { encodeCloudRendererParameters, volumeTextureNames } from './renderer-program';

type TextureHandle = AssetHandle<'texture' | 'gpu-texture'>;

export interface ExtractedVolumeTexture {
  readonly name: string;
  readonly guid: string;
  readonly handle: TextureHandle;
  readonly revision: number;
  readonly dimension: '2d' | '3d';
  readonly format: SampledTextureAsset['format'];
}

export interface ExtractedVolumeMaterial {
  readonly materialGuid: string;
  readonly materialHandle: AssetHandle<'cloud-material'>;
  readonly materialRevision: number;
  readonly instanceGuid?: string;
  readonly instanceHandle?: AssetHandle<'cloud-material-instance'>;
  readonly instanceRevision?: number;
  readonly cookIdentity: string;
  readonly programIdentity: string;
  readonly wgsl: string;
  readonly parameters: Uint8Array;
  readonly values: Readonly<Record<string, CloudParameterValue>>;
  readonly textures: readonly ExtractedVolumeTexture[];
  readonly settings: VolumeMaterialSettings;
}

// Only one active layer is submitted per World. These projections own no registry handles
// and retain no texture data. Resource identity as well as revision participates in admission.
const active = new WeakMap<World, ExtractedVolumeMaterial>();

export function releaseVolumeMaterial(world: World): void {
  active.delete(world);
}

function texturesCurrent(
  scope: RenderResourceScope,
  textures: readonly ExtractedVolumeTexture[],
): boolean {
  for (const texture of textures) {
    if (
      scope.handleForGuid(texture.guid) !== texture.handle ||
      scope.assetRevision(texture.handle) !== texture.revision
    )
      return false;
  }
  return true;
}

function invalid(field: string, value: unknown, expected: string) {
  return err(new CloudLayerInvalidParameterError(field, value, expected));
}

function matchesVolumeRevision(
  cached: ExtractedVolumeMaterial,
  scope: RenderResourceScope,
  material: AssetHandle<'cloud-material'>,
  materialRevision: number | undefined,
  instance: AssetHandle<'cloud-material-instance'> | undefined,
  instanceRevision: number | undefined,
): boolean {
  return (
    cached.materialHandle === material &&
    cached.materialRevision === materialRevision &&
    cached.instanceHandle === instance &&
    cached.instanceRevision === instanceRevision &&
    texturesCurrent(scope, cached.textures)
  );
}

function resolveVolumeTextures(
  scope: RenderResourceScope,
  cooked: CloudMaterialAsset,
  selected: CloudMaterialInstanceAsset | undefined,
) {
  const textures: ExtractedVolumeTexture[] = [];
  const descriptors = new Map<string, VolumeTextureDescriptor>();
  for (const name of volumeTextureNames(cooked.parameters)) {
    const parameter = cooked.parameters[name];
    if (parameter?.kind !== 'texture') return invalid(name, parameter, 'a declared texture');
    const guid = selected?.overrides[name] ?? parameter.default;
    if (typeof guid !== 'string') return invalid(name, guid, 'a texture GUID');
    const handle = scope.handleForGuid(guid) as TextureHandle | undefined;
    if (handle === undefined) return invalid(name, guid, 'a resident volume texture');
    const revision = scope.assetRevision(handle);
    // Resolve the current resident row. Passing a revision requires a separate snapshot lease.
    const texture = scope.resolveAsset<SampledTextureAsset>(handle);
    if (
      revision === undefined ||
      !texture.ok ||
      (texture.value.kind !== 'texture' && texture.value.kind !== 'gpu-texture')
    )
      return invalid(name, guid, 'a loaded sampled texture');
    descriptors.set(guid, texture.value);
    textures.push({
      name,
      guid,
      handle,
      revision,
      dimension: parameter.dimension,
      format: texture.value.format,
    });
  }
  return ok({ textures, descriptors });
}

function readVolumeInstance(
  world: World,
  instance: AssetHandle<'cloud-material-instance'> | undefined,
  instanceRevision: number | undefined,
): Result<CloudMaterialInstanceAsset | undefined, CloudLayerError> {
  if (!instance) return ok(undefined);
  const child = world.assets?.read(
    instance as AssetHandle<'cloud-material-instance', CloudMaterialInstanceAsset>,
  );
  if (
    !child?.ok ||
    child.value.kind !== 'cloud-material-instance' ||
    child.value.version !== 2 ||
    instanceRevision === undefined
  )
    return invalid('materialInstance', instance, 'a loaded instance of the volume material');
  return ok(child.value);
}

export function extractVolumeMaterial(
  world: World,
  material: AssetHandle<'cloud-material'>,
  instance?: AssetHandle<'cloud-material-instance'>,
): Result<ExtractedVolumeMaterial, CloudLayerError> {
  const scope = worldRenderResources(world);
  const materialRevision = scope.assetRevision(material);
  const instanceRevision = instance ? scope.assetRevision(instance) : undefined;
  const cached = active.get(world);
  if (
    cached &&
    matchesVolumeRevision(cached, scope, material, materialRevision, instance, instanceRevision)
  )
    return ok(cached);

  active.delete(world);
  const read = world.assets?.read(material as AssetHandle<'cloud-material', CloudMaterialAsset>);
  if (
    !read?.ok ||
    read.value.kind !== 'cloud-material' ||
    read.value.version !== 3 ||
    materialRevision === undefined ||
    !read.value.rendererPrograms
  )
    return invalid('material', material, 'a loaded volume material with verified WGSL artifacts');
  const cooked = read.value;
  const materialGuid = scope.sourceForAsset(material)?.guid ?? `cloud-material:${material}`;
  const child = readVolumeInstance(world, instance, instanceRevision);
  if (!child.ok) return child;
  const selected = child.value;
  const bindings = resolveVolumeTextures(scope, cooked, selected);
  if (!bindings.ok) return bindings;
  const { textures, descriptors } = bindings.value;
  const resolved = resolveCloudMaterial(
    cooked,
    selected,
    { guid: materialGuid, source: 'render extraction' },
    descriptors,
  );
  if (!resolved.ok) {
    const { field, reason } = resolved.error.detail;
    return invalid(field, materialGuid, reason);
  }
  const { values, variant } = resolved.value;
  const wgsl = cooked.rendererPrograms?.[variant.programIdentity];
  if (!wgsl)
    return invalid('program', variant.programIdentity, 'a verified static volume permutation');
  const instanceGuid = instance ? scope.sourceForAsset(instance)?.guid : undefined;
  const projection: ExtractedVolumeMaterial = {
    materialGuid,
    materialHandle: material,
    materialRevision,
    ...(instanceGuid ? { instanceGuid } : {}),
    ...(instance && instanceRevision !== undefined
      ? { instanceHandle: instance, instanceRevision }
      : {}),
    cookIdentity: cooked.cookIdentity,
    programIdentity: variant.programIdentity,
    wgsl,
    parameters: encodeCloudRendererParameters(cooked.parameters, values),
    values,
    textures,
    settings: cooked.settings,
  };
  active.set(world, projection);
  return ok(projection);
}
