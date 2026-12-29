import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { AssetGuid, type PackageId } from '@forgeax/engine-pack/guid';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { type KernelError, ok, type Result } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import type { Asset, MaterialAsset } from '@forgeax/engine-types';
import { publishRuntimeAssets } from '../../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import {
  buildUnderwaterPostProcessMaterialAsset,
  buildWaterInfoMaterialAsset,
  WaterContent,
} from '../../content';
import {
  createWaterMaterialAsset,
  type WaterMaterialKind,
  type WaterSurfaceNumericParameters,
} from '../../material-family';
import {
  buildWaterPackOutputs,
  type WaterPackCookOptions,
  type WaterPackSourceEntry,
} from '../../pack-cook';
import { KernelWaterSystems } from '../kernel-water';

/** A kernel host that renders water, with its water systems readable by the test. */
export type WaterKernelRenderHost = KernelRenderHost & {
  readonly waterSystems: KernelWaterSystems;
};

export function createWaterKernelHost(
  kernel: Parameters<typeof KernelRenderHost.create>[0],
  options: Parameters<typeof KernelRenderHost.create>[1] = {},
): Result<WaterKernelRenderHost, KernelError> {
  let waterSystems: KernelWaterSystems | undefined;
  const created = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...options,
    water: (host) => {
      waterSystems = new KernelWaterSystems(host);
      return waterSystems;
    },
  });
  if (!created.ok) return created;
  return ok(Object.assign(created.value, { waterSystems: waterSystems as KernelWaterSystems }));
}

export function absorptionPerMToDistanceM(
  absorptionPerM: readonly [number, number, number],
): readonly [number, number, number] {
  return [
    1 / Math.max(absorptionPerM[0], 1e-4),
    1 / Math.max(absorptionPerM[1], 1e-4),
    1 / Math.max(absorptionPerM[2], 1e-4),
  ];
}

export function toRuntimeSlwMaterialAsset(
  kind: WaterMaterialKind,
  overrides?: Partial<WaterSurfaceNumericParameters>,
): MaterialAsset {
  const raw = createWaterMaterialAsset({ kind, overrides });
  const declared = new Set((raw.parameters ?? []).map((p) => p.name));
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw.values ?? {})) {
    if (declared.has(k)) values[k] = v;
  }
  return {
    kind: 'material',
    passes: raw.passes,
    parameters: raw.parameters,
    values,
  } as unknown as MaterialAsset;
}

export function collectWaterAssetRefs(asset: unknown): string[] {
  const rec = asset as Record<string, unknown>;
  const out: string[] = [];
  for (const key of [
    'zoneGuid',
    'farMaterialGuid',
    'surfaceMaterialGuid',
    'waterInfoMaterialGuid',
    'underwaterPostProcessMaterialGuid',
    'riverToLakeTransitionMaterialGuid',
    'riverToOceanTransitionMaterialGuid',
    'waveSetGuid',
    'visibleMeshGuid',
    'waterInfoMeshGuid',
    'dilatedWaterInfoMeshGuid',
  ]) {
    const v = rec[key];
    if (typeof v === 'string' && v.length > 0) out.push(v);
  }
  if (Array.isArray(rec.riverSegmentMeshGuids)) {
    for (const g of rec.riverSegmentMeshGuids) if (typeof g === 'string') out.push(g);
  }
  const coll = rec.collision as { meshGuid?: unknown } | undefined;
  if (typeof coll?.meshGuid === 'string') out.push(coll.meshGuid);
  return out;
}

export async function publishStage2WaterPack(
  assets: AssetRegistry,
  packageId: PackageId,
  source: Readonly<Record<string, WaterPackSourceEntry>>,
  materials: readonly { readonly guid: string; readonly asset: MaterialAsset }[] = [],
  cookOptions: Omit<WaterPackCookOptions, 'packageId'> = {},
) {
  const cooked = await buildWaterPackOutputs(source, { ...cookOptions, packageId });
  if (!cooked.ok) {
    throw new Error(`buildWaterPackOutputs failed: ${JSON.stringify(cooked.error)}`);
  }
  const providedGuids = new Set(materials.map((m) => m.guid.toLowerCase()));
  const defaults: { guid: string; asset: Asset }[] = [];
  if (!providedGuids.has(WaterContent.materials['water-info'].toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials['water-info'],
      asset: buildWaterInfoMaterialAsset(),
    });
  }
  if (!providedGuids.has(WaterContent.materials.underwater.toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials.underwater,
      asset: buildUnderwaterPostProcessMaterialAsset(),
    });
  }
  if (!providedGuids.has(WaterContent.materials['far-mesh'].toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials['far-mesh'],
      asset: toRuntimeSlwMaterialAsset('far-mesh'),
    });
  }
  if (!providedGuids.has(WaterContent.materials.ocean.toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials.ocean,
      asset: toRuntimeSlwMaterialAsset('ocean'),
    });
  }
  if (!providedGuids.has(WaterContent.materials.lake.toLowerCase())) {
    defaults.push({ guid: WaterContent.materials.lake, asset: toRuntimeSlwMaterialAsset('lake') });
  }
  if (!providedGuids.has(WaterContent.materials.river.toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials.river,
      asset: toRuntimeSlwMaterialAsset('river'),
    });
  }
  if (!providedGuids.has(WaterContent.materials['river-to-lake-transition'].toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials['river-to-lake-transition'],
      asset: toRuntimeSlwMaterialAsset('river-to-lake-transition'),
    });
  }
  if (!providedGuids.has(WaterContent.materials['river-to-ocean-transition'].toLowerCase())) {
    defaults.push({
      guid: WaterContent.materials['river-to-ocean-transition'],
      asset: toRuntimeSlwMaterialAsset('river-to-ocean-transition'),
    });
  }

  const cookedEntries = Object.entries(cooked.value).map(([sourceKey, asset]) => ({
    sourceKey,
    guid: AssetGuid.format(AssetGuid.derive(packageId, sourceKey)),
    asset,
    refs: collectWaterAssetRefs(asset),
  }));

  publishRuntimeAssets(assets, [
    ...defaults,
    ...materials.map((m) => ({ guid: m.guid, asset: m.asset })),
    ...cookedEntries.map(({ guid, asset, refs, sourceKey }) => ({ guid, asset, refs, sourceKey })),
  ]);

  for (const m of [...defaults, ...materials]) {
    (await assets.load(m.guid, 'material')).unwrap();
  }
  for (const entry of cookedEntries) {
    (await assets.load(entry.guid, entry.asset.kind)).unwrap();
  }
  const guidOf = (sourceKey: string) => AssetGuid.format(AssetGuid.derive(packageId, sourceKey));
  return { cooked: cooked.value, guidOf };
}
