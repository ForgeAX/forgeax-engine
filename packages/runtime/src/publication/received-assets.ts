import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { getActiveCamera, setActiveCamera } from '@forgeax/engine-render';
import {
  ACTIVE_CAMERA_KEY,
  type ActiveCamera,
  isRenderTextureSourceToken,
  renderTextureSourceKey,
} from '@forgeax/engine-render/internal';
import * as pkg0 from '@forgeax/engine-types';
import {
  type PreparedAssetPatch,
  type PublishedAssetPatch,
  prepareAssetPatch,
} from './asset-patch';
import { RenderPublicationError } from './record';

type LocalHandles = { get(sourceHandle: number): pkg0.AssetHandle | undefined };
export type ReceivedTargetSources = (key: string) => unknown | undefined;
export type AbsentReference = (sourceHandle: number) => void;
function targetSourceKey(value: Record<string, unknown>): string | undefined {
  const source = value.source;
  return isRenderTextureSourceToken(source) && source.source === 'target'
    ? renderTextureSourceKey(source)
    : undefined;
}
export function receivedAssetRank(value: pkg0.Asset): number {
  const kind = (value as { readonly kind?: string }).kind;
  if (kind === 'terrain') return 4;
  if (kind === 'mesh') return 3;
  if (kind === 'material' || kind === 'font') return 2;
  return kind === 'texture' || kind === 'texture-generator' ? 0 : 1;
}
function materialReferenceFields(assets: AssetRegistry, material: pkg0.MaterialAsset): Set<string> {
  const fields = new Set<string>();
  for (const pass of material.passes ?? [])
    for (const name of assets.materialShaderTextureFieldNames(pass.program.module) ?? [])
      fields.add(name);
  for (const parameter of material.parameters ?? []) {
    if (pkg0.isMaterialTextureParameterType(parameter.type)) fields.add(parameter.name);
    else fields.delete(parameter.name);
  }
  return fields;
}
function localReference(
  value: unknown,
  local: LocalHandles,
  absent?: AbsentReference,
): pkg0.AssetHandle | 'absent' | 'keep' {
  if (typeof value !== 'number' || value <= 0) return 'keep';
  const handle = local.get(value);
  if (handle !== undefined) return handle;
  absent?.(value);
  return 'absent';
}
export function applyReceivedActiveCamera(
  world: World,
  active: ActiveCamera | undefined,
  local: (source: number) => number | undefined,
): void {
  const entity = active === undefined ? undefined : local(active.entity);
  if (active === undefined || entity === undefined) {
    if (world.hasResource(ACTIVE_CAMERA_KEY)) world.removeResource(ACTIVE_CAMERA_KEY);
    return;
  }
  const view = active.viewEntity === undefined ? undefined : local(active.viewEntity);
  const current = getActiveCamera(world);
  if (current?.entity === entity && current.viewEntity === view) return;
  setActiveCamera(world, entity, view);
}
function remapTextureBinding(
  value: Record<string, unknown>,
  local: LocalHandles,
  absent: AbsentReference | undefined,
): unknown {
  const { texture, sampler, ...rest } = value;
  const localTexture = localReference(texture, local, absent);
  const localSampler = localReference(sampler, local, absent);
  if (localTexture === 'absent') return undefined;
  if (localTexture === 'keep' && localSampler === 'keep') return value;
  return {
    ...rest,
    ...(texture === undefined ? {} : { texture: localTexture === 'keep' ? texture : localTexture }),
    ...(sampler === undefined || localSampler === 'absent'
      ? {}
      : { sampler: localSampler === 'keep' ? sampler : localSampler }),
  };
}
function remapMaterialValue(
  value: unknown,
  local: LocalHandles,
  targetSources: ReceivedTargetSources | undefined,
  absent: AbsentReference | undefined,
): unknown {
  if (typeof value === 'number') {
    const handle = localReference(value, local, absent);
    if (handle === 'keep') return value;
    return handle === 'absent' ? undefined : handle;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const binding = value as Record<string, unknown>,
    key = targetSourceKey(binding);
  if (key === undefined) return remapTextureBinding(binding, local, absent);
  const source = targetSources?.(key);
  return source === undefined ? undefined : { ...binding, source };
}
function remapMaterial(
  assets: AssetRegistry,
  material: pkg0.MaterialAsset,
  local: LocalHandles,
  targetSources: ReceivedTargetSources | undefined,
  absent: AbsentReference | undefined,
): pkg0.Asset {
  const values = material.values;
  if (values === undefined) return material as unknown as pkg0.Asset;
  let next: Record<string, unknown> | undefined;
  for (const name of materialReferenceFields(assets, material)) {
    const value = (values as Record<string, unknown>)[name];
    const mapped = remapMaterialValue(value, local, targetSources, absent);
    if (mapped === value) continue;
    next ??= { ...values };
    if (mapped === undefined) delete next[name];
    else next[name] = mapped;
  }
  return (next === undefined ? material : { ...material, values: next }) as unknown as pkg0.Asset;
}
function remapMesh(mesh: pkg0.MeshAsset, local: LocalHandles): pkg0.Asset {
  const hasDefaults = mesh.materialSlots.some((slot) => slot.defaultMaterial !== undefined);
  const hasLods = mesh.lods !== undefined && mesh.lods.length > 0;
  if (!hasDefaults && !hasLods) return mesh as unknown as pkg0.Asset;
  const materialSlots = mesh.materialSlots.map((slot) => {
    if (slot.defaultMaterial === undefined) return slot;
    const { defaultMaterial, ...rest } = slot;
    const mapped = local.get(defaultMaterial as unknown as number);
    return mapped === undefined ? rest : { ...rest, defaultMaterial: mapped };
  });
  const { lods, ...rest } = mesh,
    mappedLods: unknown[] = [];
  for (const lod of lods ?? []) {
    const mapped = local.get(lod.mesh as unknown as number);
    if (mapped === undefined) break;
    mappedLods.push({ ...lod, mesh: mapped });
  }
  return {
    ...rest,
    materialSlots,
    ...(mappedLods.length === 0 ? {} : { lods: mappedLods }),
  } as unknown as pkg0.Asset;
}
function remapFont(font: pkg0.FontAsset, local: LocalHandles): pkg0.Asset {
  const mapped = <T>(value: T): T =>
    typeof value === 'number' ? ((local.get(value) ?? 0) as T) : value;
  return {
    ...font,
    atlas: mapped(font.atlas),
    sampler: mapped(font.sampler),
  } as unknown as pkg0.Asset;
}
export function samplesReceivedTarget(value: pkg0.Asset): boolean {
  if ((value as { readonly kind?: string }).kind !== 'material') return false;
  const values = (value as unknown as pkg0.MaterialAsset).values as
    | Record<string, unknown>
    | undefined;
  return Object.values(values ?? {}).some(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      targetSourceKey(entry as Record<string, unknown>) !== undefined,
  );
}
function remapTerrain(terrain: pkg0.TerrainAsset, local: LocalHandles): pkg0.Asset {
  const mapped = <T>(value: T): T =>
    typeof value === 'number' ? ((local.get(value) ?? 0) as T) : value;
  const detail = terrain.weightDetail;
  return {
    ...terrain,
    ...(detail === undefined
      ? {}
      : { weightDetail: { ...detail, texture: mapped(detail.texture) } }),
    grids: terrain.grids.map(mapped),
    layers: terrain.layers.map((layer) =>
      layer.blend === 'height'
        ? { ...layer, material: mapped(layer.material), height: mapped(layer.height) }
        : { ...layer, material: mapped(layer.material) },
    ),
    sections: terrain.sections.map((section) => ({
      ...section,
      heightTexture: mapped(section.heightTexture),
      weightTexture: mapped(section.weightTexture),
      material: mapped(section.material),
    })),
  } as unknown as pkg0.Asset;
}
export function remapReceivedAsset(
  assets: AssetRegistry,
  value: pkg0.Asset,
  local: LocalHandles,
  targetSources?: ReceivedTargetSources,
  absent?: AbsentReference,
): pkg0.Asset {
  const kind = (value as { readonly kind?: string }).kind;
  if (kind === 'material') {
    return remapMaterial(
      assets,
      value as unknown as pkg0.MaterialAsset,
      local,
      targetSources,
      absent,
    );
  }
  if (kind === 'mesh') return remapMesh(value as unknown as pkg0.MeshAsset, local);
  if (kind === 'font') return remapFont(value as unknown as pkg0.FontAsset, local);
  if (kind === 'terrain') return remapTerrain(value as unknown as pkg0.TerrainAsset, local);
  return value;
}
export function applyReceivedAssetPatch(
  assets: AssetRegistry,
  patch: PublishedAssetPatch,
  local: LocalHandles,
  targetSources?: ReceivedTargetSources,
  absent?: AbsentReference,
  materialProjection?: ReturnType<AssetRegistry['materialPayloadProjections']['get']>,
): pkg0.Result<void, RenderPublicationError> {
  const handle = local.get(patch.handle);
  if (handle === undefined) return pkg0.ok(undefined);
  const current = assets.read(handle);
  if (!current.ok) return pkg0.ok(undefined);
  let staged: PreparedAssetPatch;
  try {
    staged = prepareAssetPatch(current.value as pkg0.Asset, patch, true);
  } catch (cause) {
    if (cause instanceof RenderPublicationError) return pkg0.err(cause);
    throw cause;
  }
  staged.commit();
  const value =
    staged.value.kind === 'material'
      ? remapReceivedAsset(assets, staged.value, local, targetSources, absent)
      : staged.value;
  if (value.kind === 'material' && materialProjection !== undefined) {
    assets.materialPayloadProjections.set(value, materialProjection);
  }
  const replaced = assets.replace(handle, value as never);
  if (!replaced.ok) {
    return pkg0.err(
      new RenderPublicationError({ reason: 'shape', subject: replaced.error.message }),
    );
  }
  return pkg0.ok(undefined);
}
