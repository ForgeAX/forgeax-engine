import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { parseKtx2, transcodeBasis, transcodeKtx2 } from '@forgeax/engine-codec';
import type { World } from '@forgeax/engine-ecs';
import * as K from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  Terrain,
  type TerrainSurface,
  terrainHeightAtlas,
  terrainHeightMipOffset,
  terrainSurfaceHeight,
} from '@forgeax/engine-terrain';
import { err, ok, type Result, type TerrainError } from '@forgeax/engine-types';
import { ShadowParticipation } from '../components/index';
import type { FrameReceipt } from '../render-contract';
import { TERRAIN_LAYER_BAKE_FRAGMENT_SHADER, TERRAIN_LAYER_BAKE_SHADER } from './layer-bake';

K.configureTerrainLayerBakeShaders(TERRAIN_LAYER_BAKE_SHADER, TERRAIN_LAYER_BAKE_FRAGMENT_SHADER);
K.configureKernelTerrainHooks({
  Terrain,
  Transform,
  GlobalTransform,
  ShadowParticipation,
  runtimeAssetReference: (reg, guid) => runtimeAssetReference(reg as never, guid),
  terrainHeightAtlas,
  terrainHeightMipOffset,
  parseKtx2,
  transcodeKtx2: (p, fmt) => transcodeKtx2(p as never, fmt) as never,
  transcodeBasis: (b, fmt) => transcodeBasis(b, fmt) as never,
});

export type SubmittedTerrainSection = Readonly<
  Record<'entity' | 'section' | 'asset' | 'version', number>
> & {
  readonly surface: TerrainSurface;
  readonly translation: readonly [number, number, number];
  readonly sectionOrigin: readonly [number, number];
};
export type SubmittedTerrainHeightRequest = Readonly<Record<'entity' | 'x' | 'z', number>> & {
  readonly view?: string;
  readonly expectedAsset?: number;
  readonly expectedVersion?: number;
};
const unavail = (field: string, expected: string): TerrainError => ({
  code: 'terrain-query-unavailable',
  expected,
  hint: 'use an accepted current-generation receipt and an explicitly identified view',
  detail: { field },
});
interface ViewSections {
  readonly view: string;
  readonly sections: readonly SubmittedTerrainSection[];
}
const receiptData = new WeakMap<
  FrameReceipt,
  { readonly views: readonly ViewSections[]; readonly isCurrent: () => boolean }
>();

export function createTerrainReceiptOwner(isCurrent: (r: FrameReceipt) => boolean) {
  const order: FrameReceipt[] = [];
  return {
    register(receipt: FrameReceipt, views: readonly ViewSections[]): void {
      if (!views.some((v) => v.sections.length > 0)) return;
      receiptData.set(receipt, { views, isCurrent: () => isCurrent(receipt) });
      order.push(receipt);
      while (order.length > 8) {
        const exp = order.shift();
        if (exp) receiptData.delete(exp);
      }
    },
    clear(): void {
      for (const r of order) receiptData.delete(r);
      order.length = 0;
    },
  };
}

export async function querySubmittedTerrainHeight(
  receipt: FrameReceipt,
  req: SubmittedTerrainHeightRequest,
): Promise<Result<number | undefined, TerrainError>> {
  const posInt = (v: number) => Number.isSafeInteger(v) && v > 0;
  if (!Number.isInteger(req.entity) || ![req.x, req.z].every(Number.isFinite))
    return err(unavail('request', 'finite coordinates and integer source identities'));
  if (req.expectedAsset !== undefined && !posInt(req.expectedAsset))
    return err(unavail('expectedAsset', 'a positive shared TerrainAsset identity'));
  if (req.expectedVersion !== undefined && !posInt(req.expectedVersion))
    return err(unavail('expectedVersion', 'a positive Terrain asset version'));
  const [completed, rec] = [await receipt.completed, receiptData.get(receipt)];
  if (receipt.presentation !== 'ready' || !completed.ok || !rec?.isCurrent())
    return err(unavail('receipt', 'a retained completed successful terrain receipt'));
  const views = req.view === undefined ? rec.views : rec.views.filter((v) => v.view === req.view);
  if (views.length !== 1 || !views[0])
    return err(
      unavail('view', 'exactly one view; name the view when multiple views were composed'),
    );
  const secs = views[0].sections.filter((s) => s.entity === req.entity);
  if (!secs.length) return err(unavail('entity', 'a terrain drawn in this receipt and view'));
  if (req.expectedAsset !== undefined && secs.some((s) => s.asset !== req.expectedAsset))
    return err(unavail('asset', 'the requested terrain root actually drawn in this view'));
  if (req.expectedVersion !== undefined && secs.some((s) => s.version !== req.expectedVersion))
    return err(
      unavail('version', 'the requested Terrain asset version actually drawn in this view'),
    );
  for (const s of secs) {
    const h = terrainSurfaceHeight(s.surface, req.x, req.z, s.sectionOrigin, s.translation);
    if (h !== undefined) return ok(h);
  }
  return ok(undefined);
}

export const EcsTerrainSync = K.KernelTerrainSync;
export type EcsTerrainSync = K.KernelTerrainSync;

export function collectSubmittedTerrainSectionsWithLod(
  world: World,
  camPos: readonly [number, number, number] = [0, 0, 0],
): readonly SubmittedTerrainSection[] {
  return K.collectSubmittedTerrainSectionsWithLod(
    world as never,
    camPos,
  ) as unknown as readonly SubmittedTerrainSection[];
}
