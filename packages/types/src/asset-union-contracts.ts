import type { GpuTextureAsset, TextureGeneratorAsset } from './texture/generator.js';
// Asset union and tileset contracts.

import type { AnimationClip, AnimationGraph } from './animation-contracts.js';
import type { AudioClipAsset } from './asset.js';
import type { AssetHandle } from './asset-handle.js';
import type { FontAsset } from './font-contracts.js';
import type { AssetGuid } from './image-pack-contracts.js';
import type { IesProfileAsset } from './lighting.js';
import type { MaterialAsset } from './material/asset.js';
import type { SkeletonAsset, SkinAsset, VideoAsset } from './media-contracts.js';
import type { EquirectAsset, MeshAsset, SamplerAsset } from './mesh-contracts.js';
import type { NavigationMeshAsset } from './navigation.js';
import type { PluginAsset } from './plugin-asset.js';
import type { SceneAsset } from './scene-contracts.js';
import type { SubsurfaceProfileAsset } from './subsurface-profile.js';
import type { TerrainAsset } from './terrain.js';
import type { TextureAsset } from './texture/asset.js';
import type { ParticleEffectAsset } from './vfx.js';
import type {
  WaterBodyAsset,
  WaterSimulationRecipeAsset,
  WaterWaveSetAsset,
  WaterZoneAsset,
} from './water-contracts.js';
import type { WorldAsset } from './world-contracts.js';

/** Asset-layer descriptor for an installable render pipeline. */
export interface RenderPipelineAsset {
  readonly kind: 'render-pipeline';
  readonly pipelineId: 'forgeax::urp' | 'forgeax::hdrp' | (string & {});
  readonly renderPath?: 'forward' | 'deferred';
  readonly config?: {
    readonly passCount?: number;
    readonly clusterGrid?: { readonly x: number; readonly y: number; readonly z: number };
    readonly ambientOcclusion?: {
      readonly enabled: boolean;
      /** Screen-space AO method; defaults to SSAO. */
      readonly method?: 'ssao' | 'gtao' | undefined;
      readonly radius?: number | undefined;
      readonly bias?: number | undefined;
      readonly intensity?: number | undefined;
      /** UE screen-space AO quality, before application of the project quality ceiling. */
      readonly quality?: number | 'low' | 'medium' | 'high' | undefined;
      readonly levels?: 0 | 1 | 2 | 3 | undefined;
      readonly maxQuality?: number | undefined;
      readonly power?: number | undefined;
      readonly fadeDistance?: number | undefined;
      readonly fadeRadius?: number | undefined;
      readonly radiusInWorldSpace?: boolean | undefined;
      readonly mipBlend?: number | undefined;
      readonly mipScale?: number | undefined;
      readonly mipThreshold?: number | undefined;
      readonly gtao?:
        | {
            readonly useNormals?: boolean;
            readonly downsample?: boolean;
            readonly spatialFilter?: boolean;
            readonly temporalFilter?: boolean;
            readonly filterWidth?: 4 | 5;
            readonly numAngles?: number;
            readonly thicknessBlend?: number;
            readonly falloffEnd?: number;
            readonly temporalBlendWeight?: number;
          }
        | undefined;
    };
    /** Final display-encoded RGBA8 dither; defaults to true when omitted. */
    readonly outputDither?: boolean;
    /** Saved assets without this field retain the V1 linear-FXAA output contract. */
    readonly outputContract?: 'standard-output-v1' | 'standard-output-v2';
    /** Two-phase GPU instance occlusion for Standard Deferred using a conservative furthest-depth pyramid. */
    readonly gpuOcclusion?: boolean;
    readonly postEffects?: readonly string[];
  };
}

/** Asset discriminated union - 13 variants keyed on `.kind`. */
export type Asset =
  | PluginAsset
  | MeshAsset
  | TextureAsset
  | GpuTextureAsset
  | TextureGeneratorAsset
  | EquirectAsset
  | SamplerAsset
  | MaterialAsset
  | SceneAsset
  | SkeletonAsset
  | import('./core-contracts.js').ClothAsset
  | import('./core-contracts.js').FleshAsset
  | SkinAsset
  | AnimationClip
  | AnimationGraph
  | AudioClipAsset
  | SubsurfaceProfileAsset
  | IesProfileAsset
  | FontAsset
  | RenderPipelineAsset
  | TilesetAsset
  | VideoAsset
  | ParticleEffectAsset
  | TerrainAsset
  | NavigationMeshAsset
  | WorldAsset
  | WaterBodyAsset
  | WaterZoneAsset
  | WaterWaveSetAsset
  | WaterSimulationRecipeAsset;

/** Optional per-tile collision source in normalized cell coordinates. Runtime physics
 * consumption is not installed by the Tileset render owner. */
export type TilesetTileCollider =
  | { readonly type: 'none' }
  | { readonly type: 'rect'; readonly rect: readonly [number, number, number, number] }
  | { readonly type: 'polygon'; readonly points: readonly (readonly [number, number])[] };

/** Pixel rectangle in one atlas; atlasIndex defaults to zero. */
export interface TilesetRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly atlasIndex?: number;
}

/** A tile id is its index + 1; zero is an empty Tilemap cell. Width/height default
 * to one cell and lie in (0, 64]. Pivots default to 0.5 and lie in [0, 1]. The
 * pivot stays in atlas-local coordinates through Tiled flips and diagonal rotation. */
export interface TilesetTileEntry {
  readonly regionIndex: number;
  readonly widthCells?: number;
  readonly heightCells?: number;
  readonly pivotX?: number;
  readonly pivotY?: number;
  readonly collider?: TilesetTileCollider;
}

export interface TilesetAtlasSize {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
}

/** Shared runtime tile definitions. Admission validates geometry and links atlas
 * references. Updating this asset changes runtime drawing without rebinding any
 * Tilemap entity or touching its author cells. */
export interface TilesetAsset {
  readonly kind: 'tileset';
  /** Source GUIDs become texture handles belonging to this asset owner. */
  readonly atlases: readonly (AssetGuid | string | AssetHandle<'texture'>)[];
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly columns: number;
  readonly rows: number;
  /** Exact dimensions per atlas; otherwise columns*tileWidth by rows*tileHeight. */
  readonly atlasSizes?: readonly TilesetAtlasSize[];
  readonly regions: readonly TilesetRegion[];
  readonly tiles: readonly TilesetTileEntry[];
}
