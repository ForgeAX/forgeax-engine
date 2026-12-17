import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  type AssetHandle,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  type LightFunctionAtlasFormat,
  lightFunctionBakePassName,
  type MaterialAsset,
} from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import { LightFunction, sanitizeLightFunctionFields } from '../components/light-function';
import { MaterialDomainMismatchError } from '../errors/render';
import type { LightFunctionSnapshot } from '../prepare/light-function-atlas/types';
import type { WorldInternalView } from '../render-system-extract';

function textureValueUsesVideo(
  assetsStore: ReturnType<typeof runtimeAssets>,
  raw: unknown,
): boolean {
  let handle = 0;
  if (typeof raw === 'number') {
    handle = raw;
  } else if (raw !== null && typeof raw === 'object' && 'texture' in raw) {
    const tex = (raw as { readonly texture?: unknown }).texture;
    if (typeof tex === 'number') handle = tex;
  }
  if (!Number.isFinite(handle) || handle <= 0) return false;
  const resolved = assetsStore.resolveAsset(
    handle as AssetHandle<'texture' | 'gpu-texture' | 'video'>,
  );
  return resolved.ok && resolved.value.kind === 'video';
}

function materialUsesEntityVideo(
  assetsStore: ReturnType<typeof runtimeAssets>,
  material: MaterialAsset,
): boolean {
  if ('parameters' in material && material.parameters !== undefined) {
    for (const param of material.parameters) {
      if (param.type === 'texture_external') return true;
      if (param.default !== undefined && textureValueUsesVideo(assetsStore, param.default)) {
        return true;
      }
    }
  }
  if (material.values !== undefined) {
    for (const [key, raw] of Object.entries(material.values)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (raw !== null && textureValueUsesVideo(assetsStore, raw)) return true;
    }
  }
  return false;
}

function reportLightFunctionError(
  world: World,
  error: unknown,
  diagnostics: Pick<WorldInternalView, '_routeError'> | undefined,
): void {
  const systemName = 'RenderSystem.extract (light-function)';
  if (diagnostics === undefined) routeWorldError(world, error, { systemName });
  else diagnostics._routeError(error, { severity: 'error', systemName });
}

function resolveLightFunctionBakeShaderKeys(
  registry: AssetRegistry,
  material: MaterialAsset,
): Partial<Record<LightFunctionAtlasFormat, string>> | undefined {
  const projection = registry.getMaterialProjectionForPayload(material);
  if (projection === undefined) return undefined;
  let keys: Partial<Record<LightFunctionAtlasFormat, string>> | undefined;
  for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
    const passName = lightFunctionBakePassName(format);
    const pass = projection.passes.find((p) => p.name === passName);
    const key = pass?.programs[0]?.specializationKey;
    if (key === undefined) continue;
    keys ??= {};
    keys[format] = key;
  }
  return keys;
}

/** Resolve and sanitize an optional companion LightFunction component on a direct light. */
export function readDirectLightFunction(
  world: World,
  entity: EntityHandle,
  assets?: AssetRegistry | null,
  diagnostics?: Pick<WorldInternalView, '_routeError'>,
): LightFunctionSnapshot | undefined {
  if (world.assets === undefined || !world.hasComponent(entity, LightFunction)) return undefined;
  const read = world[worldRead];
  const rawMaterial = read.getFieldValue(entity, LightFunction, 'material') as number | undefined;
  const materialHandle = rawMaterial === undefined ? 0 : Math.round(Number(rawMaterial));
  if (!Number.isFinite(materialHandle) || materialHandle <= 0) return undefined;
  const assetsStore = runtimeAssets(world.assets);
  const resolved = assetsStore.resolveAsset<MaterialAsset>(materialHandle);
  if (!resolved.ok || resolved.value.kind !== 'material') {
    reportLightFunctionError(
      world,
      !resolved.ok
        ? resolved.error
        : new RhiError({
            code: 'asset-not-registered',
            expected: "LightFunction.material resolves to a 'light-function'-domain MaterialAsset",
            hint: "assign a cooked MaterialRootAsset (or MaterialChildAsset) with domain: 'light-function' to LightFunction.material",
            detail: { assetHandle: materialHandle },
          }),
      diagnostics,
    );
    return undefined;
  }
  if (
    resolved.value.domain !== 'light-function' ||
    !('lightFunction' in resolved.value) ||
    resolved.value.lightFunction === undefined
  ) {
    reportLightFunctionError(
      world,
      new MaterialDomainMismatchError({
        entity,
        materialHandle,
        consumer: 'LightFunction',
        expectedDomains: ['light-function'],
        actualDomain: resolved.value.domain ?? 'surface',
      }),
      diagnostics,
    );
    return undefined;
  }
  const scaleView = readRenderArrayView(world, entity, LightFunction, 'scale') as
    | Float32Array
    | undefined;
  const anchorView = readRenderArrayView(world, entity, LightFunction, 'anchor') as
    | Float32Array
    | undefined;
  const fields = sanitizeLightFunctionFields({
    scale: scaleView,
    fadeDistance: read.getFieldValue(entity, LightFunction, 'fadeDistance') as number | undefined,
    disabledBrightness: read.getFieldValue(entity, LightFunction, 'disabledBrightness') as
      | number
      | undefined,
    uvMode: read.getFieldValue(entity, LightFunction, 'uvMode') as number | undefined,
    anchor: anchorView,
    rollDeg: read.getFieldValue(entity, LightFunction, 'rollDeg') as number | undefined,
    rectConeAngleDeg: read.getFieldValue(entity, LightFunction, 'rectConeAngleDeg') as
      | number
      | undefined,
  });
  const registry = assets ?? runtimeAssetRegistry(world.assets);
  const bakeShaderKeys = resolveLightFunctionBakeShaderKeys(registry, resolved.value);
  const usesEntityVideo = materialUsesEntityVideo(assetsStore, resolved.value);
  return {
    materialHandle,
    materialInstanceId: materialHandle,
    ...(usesEntityVideo ? { usesEntityVideo: true } : {}),
    materialGuid: registry.guidOf(materialHandle as AssetHandle<'material'>),
    ...(bakeShaderKeys === undefined ? {} : { bakeShaderKeys }),
    ...fields,
  };
}
