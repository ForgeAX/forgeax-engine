import type { GpuTextureAsset, TextureGeneratorAsset } from './texture/generator.js';
// Asset union contracts.

import type { AnimationClip, AnimationGraph } from './animation-contracts.js';
import type { AudioClipAsset } from './asset.js';
import type { FontAsset } from './font-contracts.js';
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
  | VideoAsset
  | ParticleEffectAsset
  | TerrainAsset
  | NavigationMeshAsset
  | WorldAsset
  | WaterBodyAsset
  | WaterZoneAsset
  | WaterWaveSetAsset
  | WaterSimulationRecipeAsset;
