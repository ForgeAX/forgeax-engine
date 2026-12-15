// Automatic ECS `MorphWeights` + `MeshAsset.morphTargets` -> RenderKernel GPU morph sync.
// Delegates vertex deformation to `MorphGeometryKernelFeatureHandle` (GPU compute pass in
// `before-shadow` sharing one target-delta storage buffer per Mesh revision, with zero-allocation
// CPU in-place fallback on non-compute backends or explicit direct-lane parity). Each morphed
// entity binds its deformed vertex buffer via `KernelSceneSource.setMeshExternalVertexBuffer`
// once per mesh revision — weight updates never destroy or re-upload the mesh.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  copyMeshAttribute,
  decodeTangentFrame32,
  meshAttributeWindow,
} from '@forgeax/engine-geometry';
import {
  type BufferId,
  type KernelResourceKey,
  type KernelSceneSource,
  MORPH_CHANNEL_NORMAL,
  MORPH_CHANNEL_POSITION,
  MORPH_CHANNEL_TANGENT,
  type MorphGeometryChannel,
  type MorphGeometryKernelFeatureHandle,
  type MorphGeometrySourceDesc,
} from '@forgeax/engine-render-kernel';
import { MorphWeights } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset, VertexAttributeMap } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { buildKernelVerticesFromMeshAsset, type EcsAssetSync } from './ecs-asset-sync';

type MeshAttrKey = Parameters<typeof meshAttributeWindow>[1];

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

interface GpuMorphedEntityRecord {
  meshHandleKey: number;
  meshRevision: number;
  outputBuffer: BufferId;
  readonly morphKey: string;
}

interface StandaloneCpuMorphedRecord {
  meshHandleKey: number;
  meshRevision: number;
  weights: Float32Array;
  readonly morphKey: string;
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  if (typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function') {
    return undefined;
  }
  return reg as AssetRegistryLike;
}

function readMeshAsset(registry: AssetRegistryLike, handle: AssetHandle): MeshAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MeshAsset>(Number(handle));
    return readRes.ok && readRes.value.kind === 'mesh' ? readRes.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

function hasNonZeroWeight(weights: ArrayLike<number>, count: number): boolean {
  for (let i = 0; i < count; i++) {
    const w = Number(weights[i] ?? 0);
    if (Number.isFinite(w) && w !== 0) return true;
  }
  return false;
}

function computeBaseAabbFromInterleaved(
  vertices: Float32Array,
  vertexCount: number,
  strideWords: number,
  authoredAabb: ArrayLike<number> | undefined,
): readonly [number, number, number, number, number, number] {
  if (authoredAabb !== undefined && authoredAabb.length >= 6) {
    const a0 = Number(authoredAabb[0]);
    const a1 = Number(authoredAabb[1]);
    const a2 = Number(authoredAabb[2]);
    const a3 = Number(authoredAabb[3]);
    const a4 = Number(authoredAabb[4]);
    const a5 = Number(authoredAabb[5]);
    if (
      Number.isFinite(a0) &&
      Number.isFinite(a1) &&
      Number.isFinite(a2) &&
      Number.isFinite(a3) &&
      Number.isFinite(a4) &&
      Number.isFinite(a5)
    ) {
      return [a0, a1, a2, a3, a4, a5];
    }
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let v = 0; v < vertexCount; v++) {
    const base = v * strideWords;
    const x = vertices[base] ?? 0;
    const y = vertices[base + 1] ?? 0;
    const z = vertices[base + 2] ?? 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return [-1, -1, -1, 1, 1, 1];
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

function buildMorphSourceDesc(base: MeshAsset): MorphGeometrySourceDesc | undefined {
  const targets = base.morphTargets;
  if (targets === undefined || targets.length === 0) return undefined;
  const built = buildKernelVerticesFromMeshAsset(base, 'uv');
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
  // Kernel layout shares words 8..11 between tangent and vertex colors while legacy @location(3)
  // color packing is active (w > 1.5); enable tangent morphs whenever words 8..11 carry tangents.
  const tangentSlotHasColor =
    built.hasVertexColors && vertexCount > 0 && (built.vertices[11] ?? 0) > 1.5;
  if (!tangentSlotHasColor && targets.some((t) => t.tangent !== undefined)) {
    channels.push({ key: 'tangent', bit: MORPH_CHANNEL_TANGENT, offset: 8, components: 4 });
  }
  if (channels.length === 0) return undefined;

  const baseAabb = computeBaseAabbFromInterleaved(
    built.vertices,
    vertexCount,
    strideWords,
    base.aabb,
  );
  return {
    vertexCount,
    strideWords,
    baseVertices: built.vertices,
    baseAabb,
    channels,
    targets,
  };
}

function copyFloatChannel(mesh: MeshAsset, key: MeshAttrKey): Float32Array | undefined {
  const win = meshAttributeWindow(mesh, key);
  if (win === undefined || win.count <= 0) return undefined;
  const out = new Float32Array(win.count * win.components);
  for (let i = 0; i < win.count; i++) {
    const src = win.offset + i * win.stride;
    const dst = i * win.components;
    for (let c = 0; c < win.components; c++) {
      out[dst + c] = Number(win.data[src + c] ?? 0);
    }
  }
  return out;
}

function copyUint16Channel(mesh: MeshAsset, key: MeshAttrKey): Uint16Array | undefined {
  const win = meshAttributeWindow(mesh, key);
  if (win === undefined || win.count <= 0) return undefined;
  const out = new Uint16Array(win.count * win.components);
  for (let i = 0; i < win.count; i++) {
    const src = win.offset + i * win.stride;
    const dst = i * win.components;
    for (let c = 0; c < win.components; c++) {
      out[dst + c] = Number(win.data[src + c] ?? 0);
    }
  }
  return out;
}

function weightsEqual(a: Float32Array, b: ArrayLike<number>, count: number): boolean {
  if (a.length !== count) return false;
  for (let i = 0; i < count; i++) {
    if (a[i] !== Number(b[i] ?? 0)) return false;
  }
  return true;
}

const UV_CHANNEL_KEYS = ['uv', 'uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const;

function applyTangentMorphDeltaCpu(base: Float32Array, delta: Float32Array, weight: number): void {
  const vertexCount = Math.floor(base.length / 4);
  // glTF/canonical morph targets may author tangent deltas as 3-component xyz or 4-component xyzw;
  // handedness (lane 3) is always preserved from the rest frame.
  const srcStride = delta.length === vertexCount * 3 ? 3 : 4;
  const count = Math.min(vertexCount, Math.floor(delta.length / srcStride));
  for (let v = 0; v < count; v++) {
    const dst = v * 4;
    const src = v * srcStride;
    base[dst] = (base[dst] ?? 0) + weight * (delta[src] ?? 0);
    base[dst + 1] = (base[dst + 1] ?? 0) + weight * (delta[src + 1] ?? 0);
    base[dst + 2] = (base[dst + 2] ?? 0) + weight * (delta[src + 2] ?? 0);
  }
}

function applyMorphChannelCpu(
  base: Float32Array,
  targets: NonNullable<MeshAsset['morphTargets']>,
  weights: ArrayLike<number>,
  count: number,
  channel: 'position' | 'normal' | 'tangent',
): void {
  for (let t = 0; t < count; t++) {
    const w = Number(weights[t] ?? 0);
    if (!Number.isFinite(w) || w === 0) continue;
    const delta = targets[t]?.[channel];
    if (delta === undefined) continue;
    if (channel === 'tangent') {
      applyTangentMorphDeltaCpu(base, delta, w);
    } else {
      const len = Math.min(base.length, delta.length);
      for (let i = 0; i < len; i++) {
        base[i] = (base[i] ?? 0) + w * (delta[i] ?? 0);
      }
    }
  }
}

function unpackBaseNormalAndTangent(base: MeshAsset): {
  readonly normal: Float32Array | undefined;
  readonly tangent: Float32Array | undefined;
} {
  if (base.attributes.tangentFrame !== undefined) {
    const frame = meshAttributeWindow(base, 'tangentFrame');
    if (frame !== undefined && frame.count > 0) {
      const normal = new Float32Array(frame.count * 3);
      const tangent = new Float32Array(frame.count * 4);
      const scratch = new Float32Array(7);
      for (let i = 0; i < frame.count; i++) {
        decodeTangentFrame32(frame.data[frame.offset + i * frame.stride] as number, scratch);
        const nOff = i * 3;
        normal[nOff] = scratch[0] as number;
        normal[nOff + 1] = scratch[1] as number;
        normal[nOff + 2] = scratch[2] as number;
        const tOff = i * 4;
        tangent[tOff] = scratch[3] as number;
        tangent[tOff + 1] = scratch[4] as number;
        tangent[tOff + 2] = scratch[5] as number;
        tangent[tOff + 3] = scratch[6] as number;
      }
      return { normal, tangent };
    }
  }
  return {
    normal: copyFloatChannel(base, 'normal'),
    tangent: copyFloatChannel(base, 'tangent'),
  };
}

function copyUvChannelsInto(base: MeshAsset, attributes: VertexAttributeMap): void {
  for (const key of UV_CHANNEL_KEYS) {
    const uv = copyFloatChannel(base, key);
    if (uv !== undefined) attributes[key] = uv;
  }
}

function buildStandaloneCpuMorphedMesh(
  base: MeshAsset,
  weights: ArrayLike<number>,
  targetCount: number,
): MeshAsset | undefined {
  const targets = base.morphTargets;
  if (targets === undefined || targets.length === 0) return undefined;
  const position = copyFloatChannel(base, 'position');
  if (position === undefined) return undefined;
  applyMorphChannelCpu(position, targets, weights, targetCount, 'position');
  const { normal, tangent } = unpackBaseNormalAndTangent(base);
  if (normal !== undefined) applyMorphChannelCpu(normal, targets, weights, targetCount, 'normal');
  if (tangent !== undefined) {
    applyMorphChannelCpu(tangent, targets, weights, targetCount, 'tangent');
  }
  const color = copyFloatChannel(base, 'color');
  const skinIndex = copyUint16Channel(base, 'skinIndex');
  const skinWeight = copyMeshAttribute(base, 'skinWeight') ?? copyFloatChannel(base, 'skinWeight');
  const attributes: VertexAttributeMap = {
    position,
    ...(normal === undefined ? {} : { normal }),
    ...(tangent === undefined ? {} : { tangent }),
    ...(color === undefined ? {} : { color }),
    ...(skinIndex === undefined ? {} : { skinIndex }),
    ...(skinWeight === undefined ? {} : { skinWeight }),
  };
  copyUvChannelsInto(base, attributes);
  const aabb = computeBaseAabbFromInterleaved(position, position.length / 3, 3, undefined);
  return {
    ...base,
    attributeStorage: undefined,
    vertices: new Float32Array(0),
    aabb: new Float32Array(aabb),
    attributes,
  };
}

/**
 * Synchronizes ECS `MorphWeights` entities via RenderKernel's GPU compute morph feature
 * (falling back to standalone CPU synthesis only when no `MorphGeometryKernelFeatureHandle`
 * is attached).
 */
export class EcsMorphSync {
  private morphFeature: MorphGeometryKernelFeatureHandle | undefined;
  private readonly gpuActive = new Map<EntityHandle, GpuMorphedEntityRecord>();
  private readonly cpuActive = new Map<EntityHandle, StandaloneCpuMorphedRecord>();
  private readonly seenThisFrame = new Set<EntityHandle>();

  setMorphFeature(feature: MorphGeometryKernelFeatureHandle | undefined): void {
    this.morphFeature = feature;
  }

  getMorphedMeshKey(entity: EntityHandle): KernelResourceKey | undefined {
    return this.gpuActive.get(entity)?.morphKey ?? this.cpuActive.get(entity)?.morphKey;
  }

  /**
   * Evaluates morphed entities for the current frame.
   * Returns entities whose effective mesh or conservative local bounds changed this frame.
   */
  sync(
    world: World,
    source: KernelSceneSource,
    assetSync: EcsAssetSync,
    forceCpu = false,
  ): ReadonlySet<EntityHandle> | undefined {
    const morphFeature = this.morphFeature;
    const q = world.query({ read: [MorphWeights, MeshFilter, MeshRenderer] });
    if (!q.ok) {
      morphFeature?.advanceEpoch();
      return undefined;
    }
    const registry = getWorldAssetRegistry(world);
    if (registry === undefined) {
      morphFeature?.advanceEpoch();
      return undefined;
    }

    this.seenThisFrame.clear();
    let changed: Set<EntityHandle> | undefined;
    const markChanged = (entity: EntityHandle) => {
      changed ??= new Set<EntityHandle>();
      changed.add(entity);
    };

    if (morphFeature !== undefined) {
      // Retire any standalone CPU records if transitioning onto GPU feature.
      if (this.cpuActive.size > 0) {
        for (const [entity, rec] of this.cpuActive) {
          assetSync.removeSyntheticMesh(rec.morphKey);
          markChanged(entity);
        }
        this.cpuActive.clear();
      }

      q.value.forEach((row) => {
        const entity = row.entity;
        const morph = row.get(MorphWeights);
        const meshHandle = row.get(MeshFilter).assetHandle;
        const meshHandleKey = Number(meshHandle);
        if (meshHandleKey <= 0 || morph.weights.length === 0) return;

        const revRes = registry.revision(meshHandle);
        if (!revRes.ok) return;
        const rev = revRes.value;
        const prev = this.gpuActive.get(entity);
        const wLen = morph.weights.length;

        if (!hasNonZeroWeight(morph.weights, wLen)) {
          if (prev !== undefined) {
            source.setMeshExternalVertexBuffer(prev.morphKey, undefined);
            assetSync.removeSyntheticMesh(prev.morphKey);
            morphFeature.removeEntity(Number(entity));
            this.gpuActive.delete(entity);
            markChanged(entity);
          }
          return;
        }

        this.seenThisFrame.add(entity);
        let cachedBaseMesh: MeshAsset | undefined;
        const loadBaseMesh = (): MeshAsset | undefined => {
          cachedBaseMesh ??= readMeshAsset(registry, meshHandle);
          return cachedBaseMesh;
        };
        const sourceKey = `${meshHandleKey}:${rev}`;
        const resolved = morphFeature.resolveEntity(
          Number(entity),
          sourceKey,
          () => {
            const asset = loadBaseMesh();
            return asset === undefined ? undefined : buildMorphSourceDesc(asset);
          },
          morph.weights,
          wLen,
          forceCpu,
        );
        if (resolved === undefined) {
          if (prev !== undefined) {
            source.setMeshExternalVertexBuffer(prev.morphKey, undefined);
            assetSync.removeSyntheticMesh(prev.morphKey);
            morphFeature.removeEntity(Number(entity));
            this.gpuActive.delete(entity);
            markChanged(entity);
          }
          return;
        }

        if (
          prev !== undefined &&
          prev.meshHandleKey === meshHandleKey &&
          prev.meshRevision === rev
        ) {
          if (prev.outputBuffer !== resolved.outputBuffer) {
            source.setMeshExternalVertexBuffer(prev.morphKey, resolved.outputBuffer);
            prev.outputBuffer = resolved.outputBuffer;
            markChanged(entity);
          }
          if (resolved.dirty) {
            source.setMeshBounds(prev.morphKey, resolved.boundsMin, resolved.boundsMax);
            markChanged(entity);
          }
          return;
        }

        const baseMesh = loadBaseMesh();
        if (baseMesh === undefined) return;
        const morphKey = `ecs.morph:${Number(entity)}`;
        if (!assetSync.replaceSyntheticMesh(morphKey, baseMesh, { interleavedOnly: true })) return;
        source.setMeshExternalVertexBuffer(morphKey, resolved.outputBuffer);
        source.setMeshBounds(morphKey, resolved.boundsMin, resolved.boundsMax);
        this.gpuActive.set(entity, {
          meshHandleKey,
          meshRevision: rev,
          outputBuffer: resolved.outputBuffer,
          morphKey,
        });
        markChanged(entity);
      });

      for (const [entity, rec] of this.gpuActive) {
        if (!this.seenThisFrame.has(entity)) {
          source.setMeshExternalVertexBuffer(rec.morphKey, undefined);
          assetSync.removeSyntheticMesh(rec.morphKey);
          morphFeature.removeEntity(Number(entity));
          this.gpuActive.delete(entity);
          markChanged(entity);
        }
      }
      morphFeature.advanceEpoch();
      return changed;
    }

    // Standalone fallback when no GPU morph feature is registered (e.g. unit tests without host).
    q.value.forEach((row) => {
      const entity = row.entity;
      const morph = row.get(MorphWeights);
      const meshHandle = row.get(MeshFilter).assetHandle;
      const meshHandleKey = Number(meshHandle);
      if (meshHandleKey <= 0 || morph.weights.length === 0) return;
      const revRes = registry.revision(meshHandle);
      if (!revRes.ok) return;
      const rev = revRes.value;
      const prev = this.cpuActive.get(entity);
      const wLen = morph.weights.length;

      if (!hasNonZeroWeight(morph.weights, wLen)) {
        if (prev !== undefined) {
          assetSync.removeSyntheticMesh(prev.morphKey);
          this.cpuActive.delete(entity);
          markChanged(entity);
        }
        return;
      }

      this.seenThisFrame.add(entity);
      if (
        prev !== undefined &&
        prev.meshHandleKey === meshHandleKey &&
        prev.meshRevision === rev &&
        weightsEqual(prev.weights, morph.weights, wLen)
      ) {
        return;
      }

      const baseMesh = readMeshAsset(registry, meshHandle);
      const targetCount = Math.min(wLen, baseMesh?.morphTargets?.length ?? 0);
      if (baseMesh === undefined || targetCount <= 0) {
        if (prev !== undefined) {
          assetSync.removeSyntheticMesh(prev.morphKey);
          this.cpuActive.delete(entity);
          markChanged(entity);
        }
        return;
      }

      const morphed = buildStandaloneCpuMorphedMesh(baseMesh, morph.weights, targetCount);
      if (morphed === undefined) return;
      const morphKey = `ecs.morph:${Number(entity)}`;
      if (!assetSync.replaceSyntheticMesh(morphKey, morphed)) return;
      const copiedWeights = new Float32Array(wLen);
      for (let i = 0; i < wLen; i++) copiedWeights[i] = Number(morph.weights[i] ?? 0);
      this.cpuActive.set(entity, {
        meshHandleKey,
        meshRevision: rev,
        weights: copiedWeights,
        morphKey,
      });
      markChanged(entity);
    });

    for (const [entity, rec] of this.cpuActive) {
      if (!this.seenThisFrame.has(entity)) {
        assetSync.removeSyntheticMesh(rec.morphKey);
        this.cpuActive.delete(entity);
        markChanged(entity);
      }
    }

    return changed;
  }

  clear(source?: KernelSceneSource, assetSync?: EcsAssetSync): void {
    for (const [entity, rec] of this.gpuActive) {
      source?.setMeshExternalVertexBuffer(rec.morphKey, undefined);
      assetSync?.removeSyntheticMesh(rec.morphKey);
      this.morphFeature?.removeEntity(Number(entity));
    }
    if (assetSync !== undefined) {
      for (const rec of this.cpuActive.values()) {
        assetSync.removeSyntheticMesh(rec.morphKey);
      }
    }
    this.gpuActive.clear();
    this.cpuActive.clear();
    this.seenThisFrame.clear();
  }
}
