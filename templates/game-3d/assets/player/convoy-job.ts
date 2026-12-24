import { withBuildGpuDevice } from '@forgeax/engine/devkit/plugin-build';
import type { AssetsJob, AssetsJobError } from '@forgeax/engine/modeling/tools';
import { type BakeResult, bakeMaps, bakeMapsWithGpu } from '@forgeax/engine/modeling/bake';
import type { PackageId } from '@forgeax/engine/pack/source';
import { type Asset, type ByteCache, err, ok, type Result } from '@forgeax/engine/types';
import { convoyHardwareTexturesWithGpu, finishConvoyTexturesWithGpu } from './convoy-finish.ts';
import { convoyBakeSettings, prepareConvoyAssets } from './convoy-model.ts';
import { CONVOY_HARDWARE_SLOTS } from './convoy-surfaces.ts';
import { playerWalkClip } from './player-walk.ts';

export const CONVOY_DELIVERY_MAPS = {
  normal: 'normal',
  ormh: 'ormh',
  baseColor: 'base-color',
  emissive: 'emissive',
  coat: 'coat',
} as const;

export const CONVOY_OUTPUT_KEYS = [
  'mesh/player',
  'rig/player-skeleton',
  'rig/player-skin',
  'animation/player-transform',
  'animation/player-wheels',
  'animation/player-walk',
  'material/convoy',
  ...CONVOY_HARDWARE_SLOTS.map((slot) => `material/${slot}`),
  ...[
    'brushed-normal',
    'rubber-normal',
    'hardware-ormh',
    ...Object.values(CONVOY_DELIVERY_MAPS),
  ].map((map) => `texture/convoy-${map}`),
] as const;

export interface ConvoyBakeGroupSummary {
  readonly id: string;
  readonly samples: number;
  readonly rayHits: number;
  readonly nearest: number;
  readonly clipped: number;
  readonly steepArea: number;
  readonly strayParts: number;
}

export interface ConvoyBakeSummary {
  readonly resolution: number;
  readonly errorCodes: readonly string[];
  readonly warnCodes: readonly string[];
  readonly covered: number;
  readonly rayHits: number;
  readonly groups: readonly ConvoyBakeGroupSummary[];
}

export function summarizeConvoyBake(resolution: number, baked: BakeResult): ConvoyBakeSummary {
  const errorCodes: string[] = [];
  const warnCodes: string[] = [];
  for (const issue of baked.issues) {
    if (issue.severity === 'error') errorCodes.push(issue.code);
    else warnCodes.push(issue.code);
  }
  return {
    resolution,
    errorCodes,
    warnCodes,
    covered: baked.provenance.covered,
    rayHits: baked.provenance.rayHits,
    groups: baked.provenance.groups.map((g) => ({
      id: g.id,
      samples: g.samples,
      rayHits: g.rayHits,
      nearest: g.nearest,
      clipped: g.clipped,
      steepArea: g.steepArea,
      strayParts: g.stray.parts,
    })),
  };
}

export async function buildConvoyWithDiagnostics(
  { resolution }: { readonly resolution: number },
  { packageId, cache }: { readonly packageId: PackageId; readonly cache?: ByteCache },
): Promise<
  Result<
    {
      readonly outputs: Readonly<Record<string, Asset>>;
      readonly bakeSummary: ConvoyBakeSummary;
    },
    AssetsJobError
  >
> {
  const {
    assets,
    bakeBase: base,
    bakeDetail: detail,
  } = prepareConvoyAssets(resolution, packageId);

  const settings = {
    base,
    detail,
    ...convoyBakeSettings(resolution),
    resolution,
    mips: false,
    ...(cache === undefined ? {} : { cache }),
  };
  const result = await withBuildGpuDevice(async (device) => {
    const baked = device ? await bakeMapsWithGpu(settings, device) : bakeMaps(settings);
    if (!baked.ok) return baked;
    const bakeSummary = summarizeConvoyBake(resolution, baked.value);
    const deadGroup = bakeSummary.groups.find((g) => g.samples > 0 && g.rayHits === 0);
    if (deadGroup !== undefined) {
      return err({
        code: 'convoy-bake-empty-group',
        expected: `bake group '${deadGroup.id}' hits detail geometry (${deadGroup.samples} samples, 0 rayHits)`,
      });
    }
    const [maps, hardware] = await Promise.all([
      finishConvoyTexturesWithGpu(baked.value.textures, device),
      convoyHardwareTexturesWithGpu(device),
    ]);
    return ok({ maps, hardware, bakeSummary });
  });

  if (!result.ok) return result;
  const { maps, hardware, bakeSummary } = result.value;
  const deliveryTextures: Record<string, Asset> = {};
  for (const [map, suffix] of Object.entries(CONVOY_DELIVERY_MAPS)) {
    const key = map as keyof typeof CONVOY_DELIVERY_MAPS;
    const tex = maps[key];
    if (tex === undefined) {
      return err({
        code: 'convoy-bake-missing-map',
        expected: `finished delivery texture 'texture/convoy-${suffix}' is present`,
      });
    }
    deliveryTextures[`texture/convoy-${suffix}`] = tex;
  }

  const outputs: Readonly<Record<string, Asset>> = {
    ...assets,
    ...hardware,
    ...deliveryTextures,
    'animation/player-walk': playerWalkClip(),
  };
  return ok({ outputs, bakeSummary });
}

/** One deferred asset set shares geometry, bake correspondence and delivery maps. */
export const CONVOY_JOB: AssetsJob<{ readonly resolution: number }> = {
  kind: 'assets',
  name: 'game-3d-convoy',
  build: async (params, context) => {
    const built = await buildConvoyWithDiagnostics(params, context);
    if (!built.ok) return built;
    return ok(built.value.outputs);
  },
};
