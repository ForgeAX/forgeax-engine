/// <reference path="./wgsl-raw.d.ts" />
import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { parseKtx2, transcodeBasis, transcodeKtx2 } from '@forgeax/engine-codec';
import type { World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import type { FrameReceipt } from '@forgeax/engine-render';
import { ShadowParticipation } from '@forgeax/engine-render';
import { registerRenderWorldComponents } from '@forgeax/engine-render/internal';
import * as K from '@forgeax/engine-render-kernel/internal/terrain-sync';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { err, ok, type Result, type TerrainError } from '@forgeax/engine-types';
import { registerKernelTerrainHostBridge } from '@forgeax/engine-types/internal/domain-hooks';
import { Terrain } from './component.js';
import { terrainHeightAtlas, terrainHeightMipOffset } from './height-atlas.js';
import common from './render-shaders/layer-bake-common.wgsl?raw';
import compute from './render-shaders/layer-bake-compute.wgsl?raw';
import fragment from './render-shaders/layer-bake-fragment.wgsl?raw';
import { type TerrainSurface, terrainSurfaceHeight } from './submitted-surface.js';

export const TERRAIN_LAYER_BAKE_SHADER = `${common}\n${compute}`;
export const TERRAIN_LAYER_BAKE_FRAGMENT_SHADER = `${common}\n${fragment}`;

let kernelHooksInstalled = false;

function ensureKernelTerrainHooks(): void {
  if (kernelHooksInstalled) return;
  kernelHooksInstalled = true;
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
}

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
  enableLod = true,
): readonly SubmittedTerrainSection[] {
  ensureKernelTerrainHooks();
  return K.collectSubmittedTerrainSectionsWithLod(
    world as never,
    camPos,
    enableLod,
  ) as unknown as readonly SubmittedTerrainSection[];
}

function hasTerrainEntities(world: World): boolean {
  const tc = (world.components.resolve(Terrain.name) as typeof Terrain | undefined) ?? Terrain;
  const q = world.query({ with: [tc] });
  if (!q.ok) return false;
  let found = false;
  q.value.forEach(() => {
    found = true;
  });
  return found;
}

/** Connect terrain rendering, layer-bake shaders, and submitted-height queries to KernelRenderHost. */
export function installTerrainRenderHostBridge(): void {
  ensureKernelTerrainHooks();
  registerRenderWorldComponents([Terrain]);
  registerKernelTerrainHostBridge({
    componentName: Terrain.name,
    component: Terrain,
    hasTerrainEntities: (world) => hasTerrainEntities(world as World),
    createSync: (rawSource, adapter, supportsScene4Bgl) =>
      new EcsTerrainSync(rawSource as never, adapter as never, supportsScene4Bgl) as never,
    collectSubmittedSectionsWithLod: (world, camPos, gpuTerrainActive) =>
      collectSubmittedTerrainSectionsWithLod(world as World, camPos, gpuTerrainActive),
    createReceiptOwner: (isCurrent) =>
      createTerrainReceiptOwner(isCurrent as (r: FrameReceipt) => boolean) as never,
    querySubmittedTerrainHeight: (receipt, request) =>
      querySubmittedTerrainHeight(
        receipt as FrameReceipt,
        request as SubmittedTerrainHeightRequest,
      ),
  });
}

/** Mount Terrain render-world registration and KernelRenderHost terrain bridge. */
export function terrainRenderPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:terrain-render',
      displayName: 'Terrain Render',
      realm: 'render',
      dependsOn: ['forgeax:terrain-core'],
      origin: 'engine',
      summary: 'Connects Terrain components, layer baking, and submitted height queries to render.',
    },
    {
      name: 'terrain-render',
      inject: ['world'],
      apply(ctx) {
        installTerrainRenderHostBridge();
        ctx.effect(() => {
          const lease = ctx.world.components.register(Terrain).unwrap();
          return () => lease.dispose();
        }, 'terrain/render-component');
      },
    },
  );
}
