import { rustMeshUvOverlapPairs } from '@forgeax/modeling-kernel/poly';
import type { CornerChannelName, EditMesh } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';

const CHANNEL_IDS: Readonly<Record<CornerChannelName, number>> = {
  uv0: 0,
  uv1: 1,
  uv2: 2,
  uv3: 3,
  uv4: 4,
  uv5: 5,
  uv6: 6,
  uv7: 7,
  color: 8,
  domain: 9,
};

/**
 * Compute exact 2D UV triangle interior overlap pairs `[loFace, hiFace]` directly
 * on a live `RustEditMeshStore` without mirroring into TypeScript.
 */
export function uvOverlapPairsOnRustStore(
  store: RustEditMeshStore,
  faces?: readonly number[],
  channel: CornerChannelName = 'uv0',
): [number, number][] {
  if (faces !== undefined && faces.length === 0) return [];
  const res = rustMeshUvOverlapPairs(store.rustMesh, faces, CHANNEL_IDS[channel]);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/**
 * Pairs of different faces whose `channel` triangles overlap in their interiors (exact 2D
 * predicates, sweep over u). A pair is `[low face, high face]`, listed in discovery order of a
 * sweep sorted by the triangles' minimum u; faces missing the channel are skipped.
 */
export function uvOverlapPairs(
  mesh: EditMesh,
  faces: readonly number[],
  channel: CornerChannelName = 'uv0',
): [number, number][] {
  if (faces.length === 0 || !mesh.channels.has(channel)) return [];
  const srcFaces = mesh.faces();
  if (srcFaces.length === 0) return [];
  const hasHoles = srcFaces.length !== mesh.faceHighWater;
  let rustFaces: readonly number[];
  if (!hasHoles) {
    rustFaces = faces;
  } else {
    const origToRust = new Int32Array(mesh.faceHighWater).fill(-1);
    for (let i = 0; i < srcFaces.length; i++) origToRust[srcFaces[i] as number] = i;
    const mapped: number[] = [];
    for (const f of faces) {
      const rf = origToRust[f];
      if (rf !== undefined && rf >= 0) mapped.push(rf);
    }
    if (mapped.length === 0) return [];
    rustFaces = mapped;
  }
  const synced = syncTsToRust(mesh);
  if (!synced.ok) throw synced.error;
  const store = synced.value;
  try {
    const raw = uvOverlapPairsOnRustStore(store, rustFaces, channel);
    if (!hasHoles) return raw;
    return raw.map(([a, b]): [number, number] => {
      const origA = srcFaces[a] ?? a;
      const origB = srcFaces[b] ?? b;
      return origA <= origB ? [origA, origB] : [origB, origA];
    });
  } finally {
    store.dispose();
  }
}
