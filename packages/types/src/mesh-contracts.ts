// Mesh, texture, and material asset primitives.
/// <reference types="@webgpu/types" />
import type { AssetCodec, Integrity } from './asset.js';
import type { AssetHandle } from './asset-handle.js';
import type { AssetGuid } from './image-pack-contracts.js';
import type { VertexAttributeMap } from './media-contracts.js';

export type FieldVec3 = readonly [number, number, number];
export type FieldBounds = { readonly min: FieldVec3; readonly max: FieldVec3 };
export type DistanceFieldPolicy = {
  readonly kind: 'signed-solid' | 'two-sided';
  readonly errorBound: number;
};
export interface MeshDistanceField {
  /** SHA-256 of canonical f32 positions/u32 topology, independent of materials and instances. */
  readonly meshDigest: string;
  readonly dimensions: FieldVec3;
  readonly origin: FieldVec3;
  readonly spacing: number;
  /** Each 4-cubed brick addresses 64 exact f32 samples; identical payloads may share offsets. */
  readonly bricks: Uint32Array;
  readonly values: Float32Array;
  /** Actual geometry extent. */
  readonly bounds: FieldBounds;
  readonly quality: { readonly negativeSamples: number; readonly testedTriangles: number };
  readonly policy: DistanceFieldPolicy;
}

import type { MeshLodLevel } from './mesh.js';
import type { PrimitiveTopology } from './primitive-topology.js';

export type { TextureAsset } from './texture/asset.js';

/** Static, welded collision geometry produced from the mesh's triangle sections. */
export interface MeshCollision {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
}

/** Finite, ordered XYZ bounds in the first six lanes; zero-volume boxes are valid. */
export function isFiniteBounds3(
  bounds: ArrayLike<number> | undefined,
): bounds is ArrayLike<number> {
  if (bounds === undefined || bounds.length < 6) return false;
  for (let axis = 0; axis < 3; axis += 1) {
    const min = bounds[axis];
    const max = bounds[axis + 3];
    if (
      min === undefined ||
      max === undefined ||
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      min > max
    )
      return false;
  }
  return true;
}

export interface MeshAsset {
  readonly kind: 'mesh';
  /** Opt-in build-time collision product; source mesh GUID and lifecycle remain authoritative. */
  readonly collision?: MeshCollision;
  /** Packed vertex bytes. Use attributeStorage to interpret their physical order. */
  readonly vertices: Float32Array;
  /** Runtime storage keeps one binary payload. */
  readonly attributeStorage?: 'interleaved' | 'static-streams' | undefined;
  /** Index buffer. */
  readonly indices?: Uint16Array | Uint32Array;
  readonly attributes: VertexAttributeMap;
  /** Axis-aligned bounding box in local space: 6 floats [minX, minY, minZ, maxX, maxY, maxZ]. */
  readonly aabb?: Float32Array;
  readonly submeshes: readonly Submesh[];
  /** Optional offline GPU-Driven Cluster LOD DAG payload (`ClusterLodBin v1`). */
  readonly clusterLod?: Uint8Array;
  /** Optional cooked Cluster LOD Root Pack (`FXCR` v1) + page directory for root-only startup streaming without loading full `.clod`. */
  readonly clusterLodRootPack?: Uint8Array;
  /** Optional scene-inventory provenance metadata, 4-column byte accounting, and explicit non-cluster retention reason. */
  readonly geometryProvenance?:
    | {
        readonly assetLabel?: string | undefined;
        readonly category?: string | undefined;
        readonly sourceDownloadKey?: string | undefined;
        readonly downloadedSourceBytes?: number | 'unknown' | undefined;
        readonly decodedOrGeneratedBytes?: number | 'unknown' | undefined;
        readonly transientInFlightPeakBytes?: number | 'unknown' | undefined;
        readonly fileBytes?: number | undefined;
        readonly ordinaryReason?: string | undefined;
      }
    | undefined;
  /** Offline local-space representation of the entire static mesh. */
  readonly cardLayout?: MeshCardLayout;
  /** Optional validated offline visibility data, loaded with this mesh publication. */
  readonly distanceField?: MeshDistanceField & {
    readonly sectionSidedness: readonly (0 | 1)[];
    /** Verified publication facts; absent on a generated field before artifact admission. */
    readonly artifact?: { readonly integrity: Integrity; readonly assetCodec: AssetCodec };
  };
  /** Stable, mesh-owned material entry points shared by every instance. */
  readonly materialSlots: readonly MeshMaterialSlot[];
  /** Ordered lower-detail MeshAsset references; the root remains LOD0. */
  readonly lods?: readonly MeshLodLevel[];
  /** Fractional LOD boundary band; Standard GPU draws crossfade within it. Zero disables the band. */
  readonly lodHysteresis?: number;
  /** Target-major dense morph deltas. */
  readonly morphTargets?: readonly MorphTarget[];
  /** Authored default weights, one value per morph target when present. */
  readonly morphWeights?: Float32Array;
}

export interface MorphTarget {
  readonly position?: Float32Array;
  readonly normal?: Float32Array;
  readonly tangent?: Float32Array;
}

/** Mesh-owned default binding for one stable material slot. */
export interface MeshMaterialSlot {
  /** Unique, non-empty display/tooling name within the mesh. */
  readonly slotName: string;
  /** Producer-owned stable identity used to preserve slot indices on reimport. */
  readonly sourceKey?: string;
  /** Missing means the slot intentionally inherits the neutral engine material. */
  readonly defaultMaterial?: AssetGuid | AssetHandle<'material'>;
}

/** JSON-safe producer topology persisted beside an imported Mesh output. */
export interface MeshMaterialSlotTopologyEntry {
  readonly slotName: string;
  readonly sourceKey?: string;
  readonly defaultMaterialGuid?: string;
  /** Persisted removed-slot identity; never participates in cooked bindings. */
  readonly tombstone?: true;
}

/** Resolve the persisted source/authoring layers to the one runtime Mesh default. */
export function resolveMeshMaterialSlotDefaultGuid(
  slot: MeshMaterialSlotTopologyEntry,
  authoredDefaultMaterialGuid?: string | null,
): string | undefined {
  if (authoredDefaultMaterialGuid !== undefined) {
    return authoredDefaultMaterialGuid === null ? undefined : authoredDefaultMaterialGuid;
  }
  return slot.defaultMaterialGuid;
}

export interface MeshMaterialSlotTopologyChange {
  readonly code: 'mesh-material-slot-topology-change';
  readonly previousIndices: readonly number[];
  readonly nextIndices: readonly number[];
  readonly hint: string;
}

export type MeshMaterialSlotReconcileResult =
  | {
      readonly ok: true;
      readonly slots: readonly MeshMaterialSlotTopologyEntry[];
      /** New source-order slot index -> stable persisted slot index. */
      readonly currentToStableSlot: readonly number[];
    }
  | { readonly ok: false; readonly error: MeshMaterialSlotTopologyChange };

/** Preserve positional renderer overrides across source reimport. */
export function reconcileMeshMaterialSlotTopology(
  current: readonly MeshMaterialSlotTopologyEntry[],
  previous: readonly MeshMaterialSlotTopologyEntry[] = [],
): MeshMaterialSlotReconcileResult {
  if (previous.length === 0) {
    return { ok: true, slots: [...current], currentToStableSlot: current.map((_, index) => index) };
  }

  const stable: MeshMaterialSlotTopologyEntry[] = previous.map((slot) => ({
    slotName: slot.slotName,
    ...(slot.sourceKey === undefined ? {} : { sourceKey: slot.sourceKey }),
    tombstone: true,
  }));
  const mapping = new Array<number>(current.length).fill(-1);
  const usedPrevious = new Set<number>();

  const uniqueIndex = (
    slots: readonly MeshMaterialSlotTopologyEntry[],
    read: (slot: MeshMaterialSlotTopologyEntry) => string | undefined,
  ): Map<string, number> => {
    const first = new Map<string, number>();
    const duplicates = new Set<string>();
    slots.forEach((slot, index) => {
      const key = read(slot)?.trim();
      if (!key) return;
      if (first.has(key)) duplicates.add(key);
      else first.set(key, index);
    });
    for (const duplicate of duplicates) first.delete(duplicate);
    return first;
  };

  const match = (read: (slot: MeshMaterialSlotTopologyEntry) => string | undefined): void => {
    const oldByKey = uniqueIndex(previous, read);
    const nextByKey = uniqueIndex(current, read);
    for (const [key, nextIndex] of nextByKey) {
      if (mapping[nextIndex] !== -1) continue;
      const oldIndex = oldByKey.get(key);
      if (oldIndex === undefined || usedPrevious.has(oldIndex)) continue;
      mapping[nextIndex] = oldIndex;
      usedPrevious.add(oldIndex);
    }
  };

  match((slot) => slot.sourceKey);
  match((slot) => slot.slotName);

  const unmatchedCurrent = mapping
    .map((oldIndex, index) => (oldIndex === -1 ? index : -1))
    .filter((index) => index !== -1);
  const unmatchedPrevious = previous
    .map((_, index) => (usedPrevious.has(index) ? -1 : index))
    .filter((index) => index !== -1);
  if (
    unmatchedCurrent.length === 1 &&
    unmatchedPrevious.length === 1 &&
    current[unmatchedCurrent[0] as number]?.sourceKey === undefined &&
    previous[unmatchedPrevious[0] as number]?.sourceKey === undefined
  ) {
    mapping[unmatchedCurrent[0] as number] = unmatchedPrevious[0] as number;
    usedPrevious.add(unmatchedPrevious[0] as number);
    unmatchedCurrent.length = 0;
    unmatchedPrevious.length = 0;
  }
  const identityInsufficient =
    unmatchedCurrent.some((index) => current[index]?.sourceKey === undefined) &&
    unmatchedPrevious.some((index) => previous[index]?.sourceKey === undefined);
  if (unmatchedCurrent.length > 0 && unmatchedPrevious.length > 0 && identityInsufficient) {
    return {
      ok: false,
      error: {
        code: 'mesh-material-slot-topology-change',
        previousIndices: unmatchedPrevious,
        nextIndices: unmatchedCurrent,
        hint: 'name source materials uniquely or provide stable sourceKey values before reimport',
      },
    };
  }

  for (let currentIndex = 0; currentIndex < current.length; currentIndex++) {
    let stableIndex = mapping[currentIndex] as number;
    if (stableIndex === -1) {
      stableIndex = stable.length;
      mapping[currentIndex] = stableIndex;
    }
    stable[stableIndex] = current[currentIndex] as MeshMaterialSlotTopologyEntry;
  }
  return { ok: true, slots: stable, currentToStableSlot: mapping };
}

export interface MeshCardProjection {
  readonly origin: readonly [number, number, number];
  readonly u: readonly [number, number, number];
  readonly v: readonly [number, number, number];
  readonly n: readonly [number, number, number];
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}
export interface MeshCardLayout {
  readonly meshDigest: string;
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly cards: readonly MeshCardProjection[];
  /** Hash of one 0/1 sidedness byte per source triangle. */
  readonly sidednessDigest: string;
  /** True when at least one quarter of source triangles are two-sided (foliage card fitting hint). */
  readonly mostlyTwoSided?: boolean;
  readonly sampling: {
    readonly resolution: number;
    readonly spacing: number;
    readonly rays: number;
    readonly surfels: number;
    readonly weightedCoverage: number;
    readonly representedWeight: number;
    readonly rejectedInside: number;
  };
}

/** Submesh partitions a mesh's index/vertex range into an independent draw call with its own primitive topology. */
export interface Submesh {
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly topology: PrimitiveTopology;
  /** Index into the owning MeshAsset.materialSlots table. */
  readonly materialSlot: number;
}

/** Equirectangular environment-map asset POD shape -- a single 2D HDR image in latitude-longitude projection. */
export interface EquirectAsset {
  readonly kind: 'equirect';
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly data: Uint8Array | Uint8ClampedArray;
  readonly colorSpace: 'srgb' | 'linear';
}

export interface SamplerAsset {
  readonly kind: 'sampler';
  readonly magFilter?: GPUFilterMode;
  readonly minFilter?: GPUFilterMode;
  readonly mipmapFilter?: GPUMipmapFilterMode;
  readonly addressModeU?: GPUAddressMode;
  readonly addressModeV?: GPUAddressMode;
  readonly addressModeW?: GPUAddressMode;
  readonly lodMinClamp?: number;
  readonly lodMaxClamp?: number;
  readonly compare?: GPUCompareFunction;
  readonly maxAnisotropy?: number;
}
