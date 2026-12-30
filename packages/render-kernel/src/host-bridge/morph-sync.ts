import {
  type KernelResourceKey,
  type KernelSceneSource,
  MORPH_CHANNEL_NORMAL,
  MORPH_CHANNEL_POSITION,
  MORPH_CHANNEL_TANGENT,
} from '@forgeax/engine-shader/kernel-frame';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import type { BufferId } from '../handles.js';
import type {
  MorphGeometryChannel,
  MorphGeometryKernelFeatureHandle,
  MorphGeometrySourceDesc,
} from '../pipeline/features/morph-geometry-feature.js';
import type { PackedMeshVerticesInput } from './asset-bridge-core.js';

interface MorphAssetBridgeOps {
  replaceSyntheticMesh(key: KernelResourceKey, asset: MeshAsset): boolean;
  removeSyntheticMesh(key: KernelResourceKey): void;
  packVertices(asset: MeshAsset): PackedMeshVerticesInput;
}

interface GpuMorphRecord {
  readonly meshHandleKey: number;
  readonly meshRevision: number;
  readonly outputBuffer: BufferId;
  readonly morphKey: string;
}

interface MorphWorldLike {
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value?: {
      forEach(fn: (row: { readonly entity: unknown; get(c: unknown): unknown }) => void): void;
    };
  };
  readonly assets?: {
    revision?(h: AssetHandle): { readonly ok: boolean; readonly value?: number };
    snapshot?(h: AssetHandle): {
      readonly ok: boolean;
      readonly value?: {
        read<V>(id: number): { readonly ok: boolean; readonly value?: V };
        dispose(): void;
      };
    };
  };
}

function hasAnyNonZeroWeight(weights: ArrayLike<number>): boolean {
  for (let i = 0; i < weights.length; i++) {
    const w = Number(weights[i] ?? 0);
    if (Number.isFinite(w) && w !== 0) return true;
  }
  return false;
}

function computeBaseMorphAabb(
  vertices: Float32Array,
  vertexCount: number,
  strideWords: number,
  authored: ArrayLike<number> | undefined,
): readonly [number, number, number, number, number, number] {
  if (authored && authored.length >= 6) {
    const vals = [
      Number(authored[0]),
      Number(authored[1]),
      Number(authored[2]),
      Number(authored[3]),
      Number(authored[4]),
      Number(authored[5]),
    ] as const;
    if (vals.every(Number.isFinite)) return vals;
  }
  let [minX, minY, minZ, maxX, maxY, maxZ] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (let v = 0; v < vertexCount; v++) {
    const b = v * strideWords;
    const [x, y, z] = [vertices[b] ?? 0, vertices[b + 1] ?? 0, vertices[b + 2] ?? 0];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return Number.isFinite(minX) ? [minX, minY, minZ, maxX, maxY, maxZ] : [-1, -1, -1, 1, 1, 1];
}

function buildKernelMorphSourceDesc(
  base: MeshAsset,
  packVertices: (m: MeshAsset) => PackedMeshVerticesInput,
): MorphGeometrySourceDesc | undefined {
  const targets = base.morphTargets;
  if (!targets || targets.length === 0) return undefined;
  const built = packVertices(base);
  const strideWords = built.skinned ? 20 : 12;
  const vertexCount = Math.floor(built.vertices.length / strideWords);
  if (vertexCount <= 0) return undefined;
  const channels: MorphGeometryChannel[] = [];
  if (targets.some((t) => t.position !== undefined)) {
    channels.push({ key: 'position', bit: MORPH_CHANNEL_POSITION, offset: 0, components: 3 });
  }
  if (targets.some((t) => t.normal !== undefined)) {
    channels.push({ key: 'normal', bit: MORPH_CHANNEL_NORMAL, offset: 3, components: 3 });
  }
  const hasColorSlot = Boolean(base.attributes?.color) && (built.vertices[11] ?? 0) > 1.5;
  if (!hasColorSlot && targets.some((t) => t.tangent !== undefined)) {
    channels.push({ key: 'tangent', bit: MORPH_CHANNEL_TANGENT, offset: 8, components: 4 });
  }
  if (channels.length === 0) return undefined;
  return {
    vertexCount,
    strideWords,
    baseVertices: built.vertices,
    baseAabb: computeBaseMorphAabb(built.vertices, vertexCount, strideWords, base.aabb),
    channels,
    targets,
  };
}

function readSnapshotMesh(
  reg: NonNullable<MorphWorldLike['assets']>,
  handle: AssetHandle,
): MeshAsset | undefined {
  const sn = reg.snapshot?.(handle);
  if (!sn?.ok || !sn.value) return undefined;
  try {
    const r = sn.value.read<MeshAsset>(Number(handle));
    return r.ok && r.value?.kind === 'mesh' ? r.value : undefined;
  } finally {
    sn.value.dispose();
  }
}

export class KernelMorphSync {
  private morphFeature: MorphGeometryKernelFeatureHandle | undefined;
  private readonly active = new Map<number, GpuMorphRecord>();
  private readonly seen = new Set<number>();

  setMorphFeature(f: MorphGeometryKernelFeatureHandle | undefined): void {
    this.morphFeature = f;
  }

  hasMorphFeature(): boolean {
    return this.morphFeature !== undefined;
  }

  private releaseEntityRecord(
    eNum: number,
    rec: GpuMorphRecord,
    source: KernelSceneSource,
    bridge: MorphAssetBridgeOps,
    setOverride: (eNum: number, key: KernelResourceKey | undefined) => void,
  ): void {
    source.setMeshExternalVertexBuffer(rec.morphKey, undefined);
    bridge.removeSyntheticMesh(rec.morphKey);
    this.morphFeature?.removeEntity(eNum);
    setOverride(eNum, undefined);
    this.active.delete(eNum);
  }

  private syncSingleRow(
    eNum: number,
    weights: Float32Array,
    meshHandle: AssetHandle,
    reg: NonNullable<MorphWorldLike['assets']>,
    source: KernelSceneSource,
    bridge: MorphAssetBridgeOps,
    forceCpu: boolean,
    setOverride: (eNum: number, key: KernelResourceKey | undefined) => void,
  ): boolean {
    const feat = this.morphFeature;
    if (!feat) return false;
    const meshKey = Number(meshHandle);
    if (!(meshKey > 0) || weights.length === 0) return false;
    const rr = reg.revision?.(meshHandle);
    if (!rr?.ok || typeof rr.value !== 'number') return false;
    const rev = rr.value;
    const prev = this.active.get(eNum);
    if (!hasAnyNonZeroWeight(weights)) {
      if (!prev) return false;
      this.releaseEntityRecord(eNum, prev, source, bridge, setOverride);
      return true;
    }
    this.seen.add(eNum);
    let baseMesh: MeshAsset | undefined;
    const loadBase = () => (baseMesh ??= readSnapshotMesh(reg, meshHandle));
    const resolved = feat.resolveEntity(
      eNum,
      `${meshKey}:${rev}`,
      () => {
        const m = loadBase();
        return m ? buildKernelMorphSourceDesc(m, (x) => bridge.packVertices(x)) : undefined;
      },
      weights,
      weights.length,
      forceCpu,
    );
    if (!resolved) {
      if (!prev) return false;
      this.releaseEntityRecord(eNum, prev, source, bridge, setOverride);
      return true;
    }
    if (
      prev &&
      prev.meshHandleKey === meshKey &&
      prev.meshRevision === rev &&
      prev.outputBuffer === resolved.outputBuffer
    ) {
      if (!resolved.dirty) return false;
      source.setMeshBounds(prev.morphKey, resolved.boundsMin, resolved.boundsMax);
      return true;
    }
    const m = loadBase();
    if (!m) return false;
    const morphKey = `ecs.morph:${eNum}`;
    if (!bridge.replaceSyntheticMesh(morphKey, m)) return false;
    source.setMeshExternalVertexBuffer(morphKey, resolved.outputBuffer);
    source.setMeshBounds(morphKey, resolved.boundsMin, resolved.boundsMax);
    setOverride(eNum, morphKey);
    this.active.set(eNum, {
      meshHandleKey: meshKey,
      meshRevision: rev,
      outputBuffer: resolved.outputBuffer,
      morphKey,
    });
    return true;
  }

  sync(params: {
    readonly world: unknown;
    readonly comps: {
      readonly MorphWeights: unknown;
      readonly MeshFilter: unknown;
      readonly MeshRenderer: unknown;
    };
    readonly source: KernelSceneSource;
    readonly bridge: MorphAssetBridgeOps;
    readonly forceCpu: boolean;
    readonly setOverride: (eNum: number, key: KernelResourceKey | undefined) => void;
  }): readonly number[] {
    const feat = this.morphFeature;
    const w = params.world as MorphWorldLike;
    const q = w.query({
      read: [params.comps.MorphWeights, params.comps.MeshFilter, params.comps.MeshRenderer],
    });
    if (!feat || !q.ok || !q.value || !w.assets) {
      feat?.advanceEpoch();
      return [];
    }
    this.seen.clear();
    const changed: number[] = [];
    const reg = w.assets;
    q.value.forEach((row) => {
      const eNum = Number(row.entity);
      const mw = row.get(params.comps.MorphWeights) as { readonly weights: Float32Array };
      const mf = row.get(params.comps.MeshFilter) as { readonly assetHandle: AssetHandle };
      if (
        this.syncSingleRow(
          eNum,
          mw.weights,
          mf.assetHandle,
          reg,
          params.source,
          params.bridge,
          params.forceCpu,
          params.setOverride,
        )
      ) {
        changed.push(eNum);
      }
    });
    for (const [eNum, rec] of [...this.active]) {
      if (!this.seen.has(eNum)) {
        this.releaseEntityRecord(eNum, rec, params.source, params.bridge, params.setOverride);
        changed.push(eNum);
      }
    }
    feat.advanceEpoch();
    return changed;
  }

  clear(
    source?: KernelSceneSource,
    bridge?: MorphAssetBridgeOps,
    setOverride?: (eNum: number, key: KernelResourceKey | undefined) => void,
  ): void {
    for (const [eNum, rec] of this.active) {
      source?.setMeshExternalVertexBuffer(rec.morphKey, undefined);
      bridge?.removeSyntheticMesh(rec.morphKey);
      this.morphFeature?.removeEntity(eNum);
      setOverride?.(eNum, undefined);
    }
    this.active.clear();
    this.seen.clear();
  }
}
