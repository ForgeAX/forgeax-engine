import {
  type CollectedAssetReference,
  registerAssetReferenceCollector,
  registerPackGenerationNamedImports,
  registerPayloadPreparer,
} from '@forgeax/engine-pack/runtime';
import { type Asset, collectWaterAssetReferences, ok } from '@forgeax/engine-types';

const WATER_OWNED_ASSET_KINDS = [
  'water-body',
  'water-zone',
  'water-wave-set',
  'water-simulation-recipe',
] as const;

const WATER_REFERENCE_ASSET_KINDS = [
  'water-body',
  'water-zone',
  'water-simulation-recipe',
] as const;

const WATER_SCENE_GENERATION_SYMBOLS = [
  'WaterZoneInstance',
  'WaterBodyInstance',
  'WaterTerrainProvider',
] as const;

const WATER_AUTHORING_GENERATION_SYMBOLS = ['SIMPLE_GERSTNER_WAVE_GENERATOR_ID'] as const;

function collectWaterRuntimeAssetReferences(asset: Asset): readonly CollectedAssetReference[] {
  const collected: CollectedAssetReference[] = [];
  for (const [target, expectedKind, field] of collectWaterAssetReferences(asset, {
    scope: 'authored',
    runtimeOnly: true,
  })) {
    if (
      !target &&
      ((asset.kind === 'water-body' && field !== 'surfaceMaterialGuid') ||
        asset.kind === 'water-zone')
    ) {
      continue;
    }
    const label =
      asset.kind === 'water-body' && expectedKind === 'material' && field !== 'surfaceMaterialGuid'
        ? 'bodyMaterialSlot'
        : field;
    collected.push({ target, expectedKind, field: label });
  }
  return collected;
}

const EMPTY_REFERENCES: readonly CollectedAssetReference[] = Object.freeze([]);
let registered = false;

export function registerWaterAssetExtensions(): void {
  if (registered) return;
  registered = true;

  for (const kind of WATER_OWNED_ASSET_KINDS) {
    registerPayloadPreparer(kind, (asset: Asset) => ok(asset));
  }
  for (const kind of WATER_REFERENCE_ASSET_KINDS) {
    registerAssetReferenceCollector(kind, collectWaterRuntimeAssetReferences);
  }
  registerAssetReferenceCollector('water-wave-set', () => EMPTY_REFERENCES);

  registerPackGenerationNamedImports('water', [
    ...WATER_SCENE_GENERATION_SYMBOLS,
    ...WATER_AUTHORING_GENERATION_SYMBOLS,
  ]);
  registerPackGenerationNamedImports('water/scene', WATER_SCENE_GENERATION_SYMBOLS);
}

export function withWaterAssetExtensions<T>(value: T): T {
  registerWaterAssetExtensions();
  return value;
}

registerWaterAssetExtensions();
