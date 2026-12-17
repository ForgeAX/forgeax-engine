// Importer-independent sub-asset POD vocabulary.
import type { AnimationTransformChannel } from './animation-contracts.js';
import type { SkeletonAsset } from './media-contracts.js';
import type { MorphTarget } from './mesh-contracts.js';

/** Per-submesh descriptor within a MeshPod. */
export interface MeshSubmeshPod {
  /** Vertex count for this submesh (draw count when non-indexed). */
  readonly vertexCount: number;
  /** Index count when indexed; 0 for non-indexed geometry. */
  readonly indexCount: number;
  /** Byte offset into the shared indices buffer (0-based). */
  readonly indexOffset: number;
  /** Material binding index into the parent document's materials array. */
  readonly materialIndex: number | null;
  /** Primitive topology. */
  readonly topology: 'triangle-list' | 'line-list' | 'line-strip' | 'point-list';
}

/** MeshPod: pre-kind geometric data IR shared across importers. */
export interface MeshPod {
  /** Optional debug name from source document. */
  readonly name?: string;
  /** Packed vertex positions (Float32Array, 3 floats per vertex). */
  readonly vertices: Float32Array;
  /** Packed triangle indices (Uint16Array or Uint32Array). Absent when non-indexed. */
  readonly indices?: Uint16Array | Uint32Array;
  /** Per-vertex attributes keyed by semantic (POSITION/NORMAL/TEXCOORD_0/JOINTS_0/WEIGHTS_0). */
  readonly attributes: Record<string, Float32Array | Uint16Array | Uint32Array>;
  /** Optional additive morph deltas, one entry per target. */
  readonly morphTargets?: readonly MorphTarget[];
  /** Optional default morph weights, one value per target. */
  readonly morphWeights?: Float32Array;
  /** Per-submesh descriptors (>=1). */
  readonly submeshes: readonly MeshSubmeshPod[];
  /** Source mesh index within the original document (for diagnostic mapping). */
  readonly sourceIndex: number;
}

/** MaterialPod: pre-kind PBR material data IR shared across importers. */
export const MATERIAL_TEXTURE_SLOTS = [
  'baseColorTexture',
  'normalTexture',
  'specularTintTexture',
  'metallicRoughnessTexture',
  'metallicTexture',
  'roughnessTexture',
  'alphaTexture',
  'emissiveTexture',
  'occlusionTexture',
] as const;

export type MaterialTextureSlot = (typeof MATERIAL_TEXTURE_SLOTS)[number];

export interface MaterialTextureBindingPod {
  /** Standard material value slot receiving the texture reference. */
  readonly slot: MaterialTextureSlot;
  /** Index into the parent document's textures array. */
  readonly textureIndex: number;
  /** Optional source UV set. */
  readonly texCoord?: number;
}

export interface MaterialPod {
  /** Optional debug name from source document. */
  readonly name?: string;
  /** RGBA base color factor (linear space). */
  readonly baseColorFactor: readonly [number, number, number, number];
  /** Metallic factor (0..1). */
  readonly metallicFactor: number;
  /** Roughness factor (0..1). */
  readonly roughnessFactor: number;
  /** Index into the parent document's textures array for base color map. */
  readonly baseColorTextureIndex?: number;
  /** Index for metallic-roughness packed texture. */
  readonly metallicRoughnessTextureIndex?: number;
  /** Index for normal map. */
  readonly normalTextureIndex?: number;
  /** Index for occlusion map. */
  readonly occlusionTextureIndex?: number;
  /** Index for emissive map. */
  readonly emissiveTextureIndex?: number;
  /** Index for a specular tint map. */
  readonly specularTintTextureIndex?: number;
  /** Engine-owned semantic texture bindings from the producer. */
  readonly textureBindings?: readonly MaterialTextureBindingPod[];
}

/** A single entity node within a ScenePod hierarchy. */
export interface SceneEntityPod {
  /** Entity name (for Name component attachment). */
  readonly name: string;
  /** Decomposed local transform (TRS). */
  readonly transform: {
    readonly translation: readonly [number, number, number];
    readonly rotation: readonly [number, number, number, number];
    readonly scale: readonly [number, number, number];
  };
  /** Index into the parent document's meshes array. Null when not a mesh node. */
  readonly meshIndex: number | null;
  /** Children entity indices in the flattened entities array. */
  readonly children: readonly number[];
}

/** ScenePod: entity hierarchy IR shared across importers. */
export interface ScenePod {
  /** Optional scene name. */
  readonly name?: string;
  /** Flattened entity list (topological order, parents before children). */
  readonly entities: readonly SceneEntityPod[];
  /** Index of the default/root scene entity. */
  readonly rootEntityIndex: number;
}

/** TexturePod: external texture reference IR shared across importers. */
export interface TexturePod {
  /** Optional texture name. */
  readonly name?: string;
  /** Filesystem path relative to the source document, with '/' separators. */
  readonly filePath: string;
  /** The producer-declared relative path before host resolution. */
  readonly relativeFilePath?: string;
  /** Parse-scope absolute hint; never persist this into project metadata. */
  readonly absoluteFilePath?: string;
  /** Embedded encoded image bytes, when the FBX contains the texture payload. */
  readonly embeddedBytes?: Uint8Array;
  /** Producer texture kind; only file/embedded textures are importable. */
  readonly type?: 'file' | 'layered' | 'procedural' | 'shader' | 'unknown';
  /** Source texture index within the original document. */
  readonly sourceIndex: number;
}

/** SkeletonPod: skeleton joint data IR shared across importers. */
export interface SkeletonPod extends Omit<SkeletonAsset, 'kind'> {
  /** Per-joint name path from scene root (parallel to joints array). */
  readonly jointPaths: readonly string[];
}

/** Per-vertex joint influence descriptor. */
export interface SkinVertexInfluencePod {
  /** 4 joint indices (Uint16Array), always padded to 4 entries. */
  readonly jointIndices: Uint16Array;
  /** 4 joint weights (Float32Array), always padded to 4 entries. */
  readonly jointWeights: Float32Array;
}

/** SkinPod: vertex skinning data IR shared across importers. */
export interface SkinPod {
  /** Joint name paths (same as SkeletonPod.jointPaths for cross-reference). */
  readonly jointPaths: readonly string[];
  /** Number of influenced vertices. */
  readonly vertexCount: number;
  /** Per-vertex joint influences (4 joints per vertex). */
  readonly influences: readonly SkinVertexInfluencePod[];
}

/** AnimationClipPod: keyframe animation clip IR shared across importers. */
export interface AnimationClipPod {
  /** Optional clip name. */
  readonly name?: string;
  /** Clip duration in seconds (max sampler.input[last]). */
  readonly duration: number;
  /** Per-animation-target-property channels. */
  readonly channels: readonly AnimationTransformChannel[];
}
