import type { Asset, AssetDecoderContribution, AssetKind } from '@forgeax/engine-types';
import { AssetError, err, ok } from '@forgeax/engine-types';
import { waterBodyReferences } from './asset-payload.js';
import { validateWaterRuntimeAsset } from './validate.js';

type WaterKind = Extract<Asset['kind'], `water-${string}`>;
type WaterPayload<K extends WaterKind> = Extract<Asset, { readonly kind: K }>;

function waterReferences(
  asset: WaterPayload<WaterKind>,
): readonly { guid: string; kind: string }[] {
  if (asset.kind === 'water-body') return waterBodyReferences(asset, 'registry');
  const refs: { guid: string; kind: string }[] = [];
  const append = (guids: readonly string[], kind: string) => {
    for (const guid of guids) refs.push({ guid, kind });
  };
  switch (asset.kind) {
    case 'water-zone':
      if (asset.farMaterialGuid) refs.push({ guid: asset.farMaterialGuid, kind: 'material' });
      break;
    case 'water-simulation-recipe': {
      const advanced = asset.system === 'water-advanced' ? asset : undefined;
      append(asset.materialGuids, 'material');
      if (advanced?.shallowStageConfig)
        append(advanced.shallowStageConfig.materialGuids, 'material');
      append(asset.textureGuids, 'texture');
      if (advanced?.riverBakeConfig)
        refs.push({ guid: advanced.riverBakeConfig.sourceBodyGuid, kind: 'water-body' });
      const ocean = advanced?.oceanPatchConfig;
      if (ocean) {
        switch (ocean.algorithm) {
          case 'ocean-spectrum-fft/2':
            refs.push({ guid: ocean.noiseTextureGuid, kind: 'texture' });
            break;
          case 'mode-projected-gravity/1':
            break;
          default:
            ocean satisfies never;
        }
      }
      break;
    }
    case 'water-wave-set':
      break;
    default:
      asset satisfies never;
  }
  return refs;
}

function contribution<K extends WaterKind>(kind: K): AssetDecoderContribution<WaterPayload<K>, K> {
  return {
    kind: { kind } as AssetKind<WaterPayload<K>, K>,
    consumer: 'Water',
    decoder: {
      ...(kind === 'water-body' || kind === 'water-zone'
        ? { references: 'deferred' as const }
        : {}),
      prepare(input, context) {
        const value = validateWaterRuntimeAsset(input);
        if (!value.ok || value.value.kind !== kind)
          return err(
            new AssetError({
              code: 'asset-invalid-value',
              expected: value.ok ? `${kind} runtime payload` : value.error.expected,
              hint: value.ok
                ? 'repair the cooked water asset kind before publication'
                : value.error.hint,
            }),
          );
        const admittedAsset = value.value;
        const reference = (guid: string, targetKind: string) => context.reference(guid, targetKind);
        for (const { guid, kind } of waterReferences(admittedAsset)) {
          const resolved = reference(guid, kind);
          if (!resolved.ok) return resolved;
        }
        if (
          admittedAsset.kind === 'water-simulation-recipe' &&
          admittedAsset.system === 'fluid-simulation'
        ) {
          const guid = admittedAsset.impulseNoiseGuid;
          const texture = reference(guid, 'texture');
          if (!texture.ok) {
            const generated = reference(guid, 'gpu-texture');
            if (!generated.ok) return generated;
          }
        }
        return ok(value.value as WaterPayload<K>);
      },
      validate(input) {
        const value = validateWaterRuntimeAsset(input);
        if (!value.ok || value.value.kind !== kind)
          return err(
            new AssetError({
              code: 'asset-parse-failed',
              expected: value.ok ? `${kind} runtime payload` : value.error.expected,
              hint: value.ok ? 'supply content matching its water asset kind' : value.error.hint,
            }),
          );
        return ok(value.value as WaterPayload<K>);
      },
      async decode({ envelope }) {
        const value = validateWaterRuntimeAsset(envelope.payload);
        if (!value.ok || value.value.kind !== kind)
          return err({
            code: 'asset-package-invalid',
            expected: value.ok ? `${kind} runtime payload` : value.error.expected,
            hint: value.ok ? 'repair the water asset kind in its Pack envelope' : value.error.hint,
            detail: { guid: envelope.guid, reason: 'invalid cooked water payload' },
          });
        return ok(value.value as WaterPayload<K>);
      },
    },
  };
}

const waterBodyContribution = contribution('water-body');
const waterZoneContribution = contribution('water-zone');
const waterWaveSetContribution = contribution('water-wave-set');
const waterSimulationRecipeContribution = contribution('water-simulation-recipe');

export const waterAssetDecoderContributions = Object.freeze([
  waterBodyContribution,
  waterZoneContribution,
  waterWaveSetContribution,
  waterSimulationRecipeContribution,
] as const);
