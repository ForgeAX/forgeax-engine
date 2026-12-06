// Terrain LOD selection, 4-neighbor crack-free LOD clamping, multi-layer material-ID encoding,
// and submitted terrain section extraction with accurate per-section LOD & neighbor tuples
// for `KernelRenderHost` (`querySubmittedTerrainHeight` parity).

import type { World } from '@forgeax/engine-ecs';
import { Terrain } from '@forgeax/engine-terrain';
import type { AssetHandle, TerrainAsset } from '@forgeax/engine-types';
import type { SubmittedTerrainSection } from '../terrain/submitted';
import { collectSubmittedTerrainSections } from './ecs-terrain-sync';

export interface TerrainSectionLodPlan {
  readonly sectionIndex: number;
  readonly lod: number;
  /** Clamped neighbor LODs in `[north (-Z), east (+X), south (+Z), west (-X)]` order. */
  readonly neighbors: readonly [number, number, number, number];
  readonly distanceToCamera: number;
}

export interface TerrainMaterialIdSummary {
  readonly layerCount: number;
  readonly sampleCount: number;
  /** Dominant layer index `[0 .. layerCount-1]` for each heightfield sample. */
  readonly dominantLayerIds: Uint8Array;
  /** Distinct active layer indices referenced with non-trivial weight (> 0.01). */
  readonly activeMaterialIds: readonly number[];
}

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

/** Computes the maximum supported power-of-two LOD for a section vertex grid `n`. */
export function terrainMaxLodForSubsection(subsectionVertices: number): number {
  const n = Math.max(2, subsectionVertices | 0);
  return Math.max(0, Math.floor(Math.log2(n - 1)) - 1);
}

/**
 * Selects per-section camera-distance LODs and enforces the 4-neighbor crack-free invariant
 * (`|lod(a) - lod(b)| <= 1`) across all sections of a `TerrainAsset`.
 */
export function computeTerrainSectionLodPlan(
  asset: TerrainAsset,
  translation: readonly [number, number, number],
  cameraPos: readonly [number, number, number],
  lodDistanceScale = 1.0,
): readonly TerrainSectionLodPlan[] {
  const step = Math.max(1, (asset.subsectionVertices | 0) - 1);
  const cols = Math.max(1, Math.round(Math.max(1, (asset.columns | 0) - 1) / step));
  const rows = Math.max(1, Math.round(Math.max(1, (asset.rows | 0) - 1) / step));
  const sectionWidth = Math.max(1, step * asset.spacing);
  const maxLod = terrainMaxLodForSubsection(asset.subsectionVertices);
  const count = asset.sections.length;
  const rawLods = new Int32Array(count);
  const dists = new Float32Array(count);
  const scale = Number.isFinite(lodDistanceScale) && lodDistanceScale > 0 ? lodDistanceScale : 1;

  for (let i = 0; i < count; i++) {
    const sec = asset.sections[i];
    if (sec === undefined) continue;
    const cx = translation[0] + sec.x + sectionWidth * 0.5;
    const cz = translation[2] + sec.z + sectionWidth * 0.5;
    const dist = Math.hypot(cameraPos[0] - cx, cameraPos[2] - cz);
    dists[i] = dist;
    const ratio = dist / (sectionWidth * 1.5 * scale);
    const desired = ratio <= 1 ? 0 : Math.floor(Math.log2(ratio));
    rawLods[i] = Math.max(0, Math.min(maxLod, desired));
  }

  const readNeighbor = (idx: number, fallback: number): number =>
    idx >= 0 && idx < count ? (rawLods[idx] as number) : fallback;

  // Iterative neighbor relaxation guarantees adjacent sections differ by at most 1 LOD level.
  for (let pass = 0; pass < maxLod; pass++) {
    let changed = false;
    for (let i = 0; i < count; i++) {
      const gx = i % cols;
      const gz = Math.floor(i / cols);
      let cur = rawLods[i] as number;
      if (gz > 0) cur = Math.min(cur, readNeighbor((gz - 1) * cols + gx, cur) + 1);
      if (gx + 1 < cols) cur = Math.min(cur, readNeighbor(gz * cols + gx + 1, cur) + 1);
      if (gz + 1 < rows) cur = Math.min(cur, readNeighbor((gz + 1) * cols + gx, cur) + 1);
      if (gx > 0) cur = Math.min(cur, readNeighbor(gz * cols + gx - 1, cur) + 1);
      if (cur < (rawLods[i] as number)) {
        rawLods[i] = cur;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const plans: TerrainSectionLodPlan[] = [];
  for (let i = 0; i < count; i++) {
    const gx = i % cols;
    const gz = Math.floor(i / cols);
    const selfLod = rawLods[i] as number;
    const nLod = gz > 0 ? readNeighbor((gz - 1) * cols + gx, selfLod) : selfLod;
    const eLod = gx + 1 < cols ? readNeighbor(gz * cols + gx + 1, selfLod) : selfLod;
    const sLod = gz + 1 < rows ? readNeighbor((gz + 1) * cols + gx, selfLod) : selfLod;
    const wLod = gx > 0 ? readNeighbor(gz * cols + gx - 1, selfLod) : selfLod;
    plans.push({
      sectionIndex: i,
      lod: selfLod,
      neighbors: [nLod, eLod, sLod, wLod],
      distanceToCamera: dists[i] as number,
    });
  }
  return plans;
}

/**
 * Extracts dominant per-sample material-ID indices and active material-ID roster from a
 * multi-layer `TerrainAsset`'s weight array.
 */
export function buildTerrainMaterialIdSummary(asset: TerrainAsset): TerrainMaterialIdSummary {
  const layerCount = Math.max(1, asset.layers.length);
  const sampleCount = Math.max(0, (asset.columns | 0) * (asset.rows | 0));
  const dominantLayerIds = new Uint8Array(sampleCount);
  const activeSet = new Set<number>();

  if (layerCount === 1 || asset.weights.length < sampleCount * layerCount) {
    activeSet.add(0);
    return { layerCount, sampleCount, dominantLayerIds, activeMaterialIds: [0] };
  }

  for (let i = 0; i < sampleCount; i++) {
    const base = i * layerCount;
    let bestLayer = 0;
    let bestWeight = -1;
    for (let l = 0; l < layerCount; l++) {
      const w = asset.weights[base + l] ?? 0;
      if (w > 0.01) activeSet.add(l);
      if (w > bestWeight) {
        bestWeight = w;
        bestLayer = l;
      }
    }
    dominantLayerIds[i] = bestLayer & 0xff;
  }

  return {
    layerCount,
    sampleCount,
    dominantLayerIds,
    activeMaterialIds: Array.from(activeSet).sort((a, b) => a - b),
  };
}

/**
 * Enhances `collectSubmittedTerrainSections(world)` with camera-distance LOD and 4-neighbor
 * LOD tuples so `querySubmittedTerrainHeight` matches live terrain LOD state on `KernelRenderHost`.
 */
export function collectSubmittedTerrainSectionsWithLod(
  world: World,
  cameraPos: readonly [number, number, number],
): readonly SubmittedTerrainSection[] {
  const base = collectSubmittedTerrainSections(world);
  if (base.length === 0) return base;

  const plansByEntity = new Map<number, readonly TerrainSectionLodPlan[]>();
  const q = world.query({ read: [Terrain] });
  if (q.ok) {
    q.value.forEach((row) => {
      const handle = row.get(Terrain).asset as unknown as AssetHandle;
      const asset = readTerrainAsset(world, handle);
      if (asset === undefined) return;
      const matching = base.find((sec) => sec.entity === Number(row.entity));
      const translation = matching?.translation ?? ([0, 0, 0] as const);
      plansByEntity.set(
        Number(row.entity),
        computeTerrainSectionLodPlan(asset, translation, cameraPos),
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
