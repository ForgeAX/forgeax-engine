import {
  type Asset,
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  err,
  ok,
  waterBodyReferenceLayout,
} from '@forgeax/engine-types';
import { registerWaterAssetExtensions } from './asset-registration.js';
import type { WaterBodyAsset } from './contracts.js';
import { validateWaterRuntimeAsset } from './validate.js';

type WaterAssetKind = Extract<Asset['kind'], `water-${string}`>;
type WaterAssetPayload<K extends WaterAssetKind> = Extract<Asset, { readonly kind: K }>;

export function waterBodyReferences(
  asset: WaterBodyAsset,
  consumer: 'registry' | 'scene' = 'registry',
) {
  const references: { guid: string; kind: string; field: string }[] = [];
  for (const [field, kind] of waterBodyReferenceLayout()[consumer]) {
    if (field === 'riverSegmentMeshGuids') {
      asset.riverSegmentMeshGuids?.forEach((guid, segmentIndex) => {
        references.push({
          guid,
          kind,
          field: consumer === 'scene' ? `riverSegmentMeshGuids[${segmentIndex}]` : field,
        });
      });
    } else {
      const guid = field === 'collision.meshGuid' ? asset.collision.meshGuid : asset[field];
      if (guid) references.push({ guid, kind, field });
    }
  }
  return references;
}

const WATER_TEXTURE_KINDS = ['texture', 'gpu-texture'] as const;
type RuntimeReferenceKind = string | readonly [string, ...string[]];

function collectRuntimeReferences(
  asset: WaterAssetPayload<WaterAssetKind>,
): { guid: string; kind: RuntimeReferenceKind }[] {
  if (asset.kind === 'water-body') return waterBodyReferences(asset, 'registry');
  if (asset.kind === 'water-zone') {
    return asset.farMaterialGuid ? [{ guid: asset.farMaterialGuid, kind: 'material' }] : [];
  }
  if (asset.kind !== 'water-simulation-recipe') return [];
  const references: { guid: string; kind: RuntimeReferenceKind }[] = [
    ...asset.materialGuids.map((guid) => ({ guid, kind: 'material' })),
    ...asset.textureGuids.map((guid) => ({ guid, kind: WATER_TEXTURE_KINDS })),
  ];
  if (asset.system === 'water-advanced') {
    if (asset.riverBakeConfig) {
      references.push({ guid: asset.riverBakeConfig.sourceBodyGuid, kind: 'water-body' });
    }
    if (asset.oceanPatchConfig?.algorithm === 'ocean-spectrum-fft/2') {
      references.push({
        guid: asset.oceanPatchConfig.noiseTextureGuid,
        kind: WATER_TEXTURE_KINDS,
      });
    }
  }
  return references;
}

function resolveRuntimeReference(
  context: Parameters<NonNullable<AssetDecoderContribution<unknown>['decoder']['prepare']>>[1],
  guid: string,
  kinds: RuntimeReferenceKind,
) {
  if (typeof kinds === 'string') return context.reference(guid, kinds);
  const primary = context.reference(guid, kinds[0]);
  if (primary.ok) return primary;
  for (let index = 1; index < kinds.length; index++) {
    const fallbackKind = kinds[index];
    if (fallbackKind === undefined) continue;
    const candidate = context.reference(guid, fallbackKind);
    if (candidate.ok) return candidate;
  }
  return primary;
}

function createWaterDecoderContribution<K extends WaterAssetKind>(
  kind: K,
): AssetDecoderContribution<WaterAssetPayload<K>, K> {
  const admitPayload = (input: unknown) => {
    const validated = validateWaterRuntimeAsset(input);
    return validated.ok && validated.value.kind === kind
      ? ok(validated.value as WaterAssetPayload<K>)
      : err(validated.ok ? { hint: 'repair water asset kind' } : validated.error);
  };

  return {
    kind: { kind } as AssetKind<WaterAssetPayload<K>, K>,
    consumer: 'Water',
    decoder: {
      ...(kind === 'water-body' || kind === 'water-zone'
        ? { references: 'deferred' as const }
        : {}),
      onInstall: registerWaterAssetExtensions,
      prepare(input, context) {
        const admitted = admitPayload(input);
        if (!admitted.ok) {
          return err(
            new AssetError({
              code: 'asset-invalid-value',
              expected: `${kind} runtime payload`,
              hint: admitted.error.hint,
            }),
          );
        }
        const payload = admitted.value as WaterAssetPayload<WaterAssetKind>;
        for (const reference of collectRuntimeReferences(payload)) {
          const resolved = resolveRuntimeReference(context, reference.guid, reference.kind);
          if (!resolved.ok) return resolved;
        }
        return admitted;
      },
      validate(input) {
        const admitted = admitPayload(input);
        if (admitted.ok) return admitted;
        return err(
          new AssetError({
            code: 'asset-parse-failed',
            expected: `${kind} runtime payload`,
            hint: admitted.error.hint,
          }),
        );
      },
      async decode({ envelope }) {
        const admitted = admitPayload(envelope.payload);
        if (admitted.ok) return admitted;
        return err({
          code: 'asset-package-invalid',
          expected: `${kind} runtime payload`,
          hint: admitted.error.hint,
          detail: { guid: envelope.guid, reason: admitted.error.hint },
        });
      },
    },
  };
}

export const waterAssetDecoderContributions = Object.freeze([
  createWaterDecoderContribution('water-body'),
  createWaterDecoderContribution('water-zone'),
  createWaterDecoderContribution('water-wave-set'),
  createWaterDecoderContribution('water-simulation-recipe'),
] as const);
