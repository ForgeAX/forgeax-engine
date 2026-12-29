// Terrain LOD selection, 4-neighbor crack-free LOD clamping, multi-layer material-ID encoding,
// and submitted terrain section extraction with accurate per-section LOD & neighbor tuples
// for `KernelRenderHost` (`querySubmittedTerrainHeight` parity).

import type { AssetHandle, TerrainAsset } from '@forgeax/engine-types';
import {
  computeTerrainSectionLodPlan,
  type TerrainSectionLodPlan,
  terrainLodDistanceScale,
  terrainMaxLodForSubsection,
} from './terrain-lod-mesh.js';
import {
  collectSubmittedTerrainSections,
  getKernelTerrainHooks,
  type SubmittedTerrainSectionLike as SubmittedTerrainSection,
} from './terrain-sync.js';

export {
  buildTerrainSectionLodMeshData,
  computeTerrainSectionLodPlan,
  type TerrainSectionLodPlan,
  terrainLodDistanceScale,
  terrainMaxLodForSubsection,
  terrainSectionSeamMask,
} from './terrain-lod-mesh.js';

type World = Parameters<typeof collectSubmittedTerrainSections>[0];

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

function readTerrainAsset(world: World, handle: AssetHandle): TerrainAsset | undefined {
  const reg = (world as { readonly assets?: unknown }).assets as AssetRegistryLike | undefined;
  if (reg === undefined || typeof reg.snapshot !== 'function') return undefined;
  const snap = reg.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const res = snap.value.read<TerrainAsset>(Number(handle));
    return res.ok && res.value.kind === 'terrain' ? res.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

/**
 * Enhances `collectSubmittedTerrainSections(world)` with camera-distance LOD and 4-neighbor
 * `[west, east, north, south]` LOD tuples matching `EcsTerrainSync`'s exact LOD gating so
 * `querySubmittedTerrainHeight` aligns with live rendered terrain on `KernelRenderHost`.
 */
export function collectSubmittedTerrainSectionsWithLod(
  world: World,
  cameraPos: readonly [number, number, number],
  enableLod = true,
): readonly SubmittedTerrainSection[] {
  const base = collectSubmittedTerrainSections(world);
  if (base.length === 0 || !enableLod) return base;

  const plansByEntity = new Map<number, readonly TerrainSectionLodPlan[]>();
  const tc =
    world.components.resolve(getKernelTerrainHooks().Terrain.name) ??
    getKernelTerrainHooks().Terrain;
  const q = world.query({ read: [tc] });
  if (q.ok) {
    q.value.forEach((row) => {
      const comp = row.get(tc) as {
        readonly asset: number;
        readonly lod0Diameter?: number;
        readonly forcedLod?: number;
      };
      const handle = comp.asset as unknown as AssetHandle;
      const asset = readTerrainAsset(world, handle);
      if (asset === undefined) return;
      const forcedLod = comp.forcedLod ?? -1;
      const maxLod = terrainMaxLodForSubsection(asset.subsectionVertices);
      const multiSection = asset.sections.length > 1;
      if (maxLod <= 0 || (forcedLod < 0 && !multiSection)) return;
      const matching = base.find((sec) => sec.entity === Number(row.entity));
      const translation = matching?.translation ?? ([0, 0, 0] as const);
      plansByEntity.set(
        Number(row.entity),
        computeTerrainSectionLodPlan(
          asset,
          translation,
          cameraPos,
          terrainLodDistanceScale(comp.lod0Diameter),
          forcedLod,
        ),
      );
    });
  }

  return base.map((sec) => {
    const plan = plansByEntity.get(sec.entity)?.[sec.section];
    if (plan === undefined) return sec;
    return {
      ...sec,
      surface: {
        ...sec.surface,
        lod: plan.lod,
        neighbors: [...plan.neighbors],
      },
    };
  });
}
