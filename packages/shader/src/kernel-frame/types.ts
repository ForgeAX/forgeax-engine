import type { SurfaceV1PreambleSwitches } from '../embedded-wgsl.js';
import type { ExtendedTextureSlotName, KernelShadingModel } from './standard-material-contract.js';

// Device-agnostic Standard 3D PBR pipeline & scene renderer contract over RenderKernel + KernelRenderGraph.
// Executes identically across Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn,
// and Browser WebGL2 WASM closure (WasmWgpuRenderKernel) with zero TS RhiDevice dependency.

import type { KernelVisibleSurfaceData } from './deferred-visible-surface.js';
import type {
  FrameRecorder,
  KernelColorTargetDesc,
  KernelCustomMaterialLayoutEntry,
  KernelDepthStencilDesc,
  KernelMeshVertexStreamDesc,
  KernelSamplerDesc,
} from './kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  CullId,
  DynamicTextureId,
  KernelError,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureFormatCode,
  TextureId,
  TextureOrTempId,
} from './kernel-primitives.js';
import type { KernelSceneObjectInput } from './scene-objects.js';

export type KernelResourceKey = string | number;

/** Closed output-transform tone curve vocabulary aligned with `@forgeax/engine-render`. */
export type KernelTonemapMode =
  | 'filmic'
  | 'aces'
  | 'agx'
  | 'reinhard'
  | 'reinhard-extended'
  | 'neutral'
  | 'none'
  | 'linear'
  | 'cineon';

export type KernelStandardAutoExposureMode = 'manual' | 'auto';

export interface KernelStandardAutoExposureInput {
  readonly mode: KernelStandardAutoExposureMode;
  readonly fallback?: number | undefined;
  readonly compensationEv?: number | undefined;
  readonly minBrightness?: number | undefined;
  readonly maxBrightness?: number | undefined;
  readonly rates?: readonly [number, number] | undefined;
}

export type KernelPrimitiveTopology =
  | 'triangle-list'
  | 'triangle-strip'
  | 'line-list'
  | 'line-strip'
  | 'point-list';

export interface KernelStandardSubmeshInput {
  readonly firstIndex?: number | undefined;
  readonly indexCount?: number | undefined;
  readonly baseVertex?: number | undefined;
  readonly firstVertex?: number | undefined;
  readonly vertexCount?: number | undefined;
}

export interface KernelStandardMeshInput {
  /** WebGL2 keeps the standard interleaved rows at byte zero, then one optional UV buffer view. */
  readonly uniformUvTail?:
    | { readonly data: Float32Array; readonly stream: KernelMeshVertexStreamDesc }
    | undefined;
  readonly key: KernelResourceKey;
  /**
   * Packed 12-float interleaved vertices: pos(3) + normal(3) + uv(2) + tangent(4) = 48 bytes/vertex,
   * Uniform single-weight rows use 12 floats followed by four joint bytes (13 words).
   * OR 20-float skinned vertices (`skinned: true`): + joints(4) + weights(4) = 80 bytes/vertex.
   */
  readonly vertices: Float32Array;
  /** Explicit vertex count when `splitVertexData` is supplied without interleaved `vertices`. */
  readonly vertexCount?: number | undefined;
  readonly skinned?: boolean | undefined;
  /** Internal proof from the complete, canonical, pre-normalization asset stream. */
  readonly singleJointMax?: number | undefined;
  /** Optional custom float stride per vertex (defaults to 20 when skinned, 12 otherwise). */
  readonly vertexStrideFloats?: number | undefined;
  /** Optional split static vertex buffer bytes (position/normal+tangent/uv[/color]) for 4-BGL split streams. */
  readonly splitVertexData?: Float32Array | undefined;
  /** Stream descriptors matching `splitVertexData` (contiguous ranges in a single dedicated buffer). */
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[] | undefined;
  readonly indices?: Uint16Array | Uint32Array | undefined;
  readonly topology?: KernelPrimitiveTopology | undefined;
  readonly submeshes?: readonly KernelStandardSubmeshInput[] | undefined;
  readonly boundsMin?: readonly [number, number, number] | undefined;
  readonly boundsMax?: readonly [number, number, number] | undefined;
  /** Optional cooked offline MeshCardLayout artifact (bypasses runtime GPU VB/IB readback & voxel build). */
  readonly cardLayout?:
    | {
        readonly bounds: {
          readonly min: readonly [number, number, number];
          readonly max: readonly [number, number, number];
        };
        readonly cards: readonly {
          readonly origin: readonly [number, number, number];
          readonly u: readonly [number, number, number];
          readonly v: readonly [number, number, number];
          readonly n: readonly [number, number, number];
          readonly width: number;
          readonly height: number;
          readonly depth: number;
          readonly isSplitLayer?: boolean | undefined;
        }[];
        readonly mostlyTwoSided?: boolean | undefined;
      }
    | undefined;
  readonly label?: string | undefined;
}

export interface KernelStandardTextureInput {
  readonly key: KernelResourceKey;
  readonly width: number;
  readonly height: number;
  /** Legacy RGBA8 pixel bytes (retained for compatibility; prefer `data` + `format`). */
  readonly rgbaBytes?: Uint8Array | undefined;
  /** Raw typed-array pixel or mip-major block-compressed bytes matching `format`. */
  readonly data?: ArrayBufferView | undefined;
  /** Explicit kernel texture format code or WebGPU format string (defaults to RGBA8 or RGBA8_SRGB based on `srgb`). */
  readonly format?: TextureFormatCode | GPUTextureFormat | undefined;
  readonly srgb?: boolean | undefined;
  readonly mipLevelCount?: number | undefined;
  readonly arrayLayerCount?: number | undefined;
  readonly dimension?: '2d' | '3d' | undefined;
  readonly textureBindingViewDimension?: 'cube' | undefined;
  /** When true and `mipLevelCount > 1`, generates GPU mip chain before sampling. */
  readonly generateMips?: boolean | undefined;
  /** Optional alpha-cutout coverage threshold in `(0, 1)` preserved across generated GPU mips. */
  readonly alphaCoverageThreshold?: number | undefined;
  /** When true on a 6-layer RGBA16F cubemap, run native GGX PMREM + irradiance prefiltering. */
  readonly prefilterEnvCubemap?: boolean | undefined;
  /** Optional Gaussian pre-blur sigma applied before PMREM prefiltering (radians). */
  readonly prefilterBlurSigma?: number | undefined;
  readonly label?: string | undefined;
}

export interface KernelTextureRegionUpdateInput {
  readonly data: Uint8Array;
  readonly offset?: number | undefined;
  readonly bytesPerRow: number;
  readonly rowsPerImage?: number | undefined;
  readonly origin: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

/**
 * Explicit outcome of resolving a shader descriptor for a concrete render pass
 * (aligned with `TryGetShaders` / `LazilyInitShaders` separation).
 */
export type PassShaderResolutionStatus =
  | 'not-needed'
  | 'ready'
  | 'unavailable'
  | 'fallback'
  | 'error';

export interface PassShaderResolution {
  readonly status: PassShaderResolutionStatus;
  /** Valid compiled program id (`> 0`) for `'ready'` or `'fallback'`; `undefined` otherwise (never `0`). */
  readonly shaderId: ShaderProgramId | undefined;
  readonly error?: KernelError | undefined;
}

export type PassShaderResolver = (key: KernelResourceKey) => PassShaderResolution;
/** G-buffer shaders of one custom queue, one per layout of the pass. */
export interface KernelCustomDeferredGbufferShaders {
  readonly shaderKey?: KernelResourceKey | undefined;
  readonly shaderId?: ShaderProgramId | undefined;
  readonly fullSssShaderKey?: KernelResourceKey | undefined;
  readonly fullSssShaderId?: ShaderProgramId | undefined;
  readonly compactShaderKey?: KernelResourceKey | undefined;
  readonly compactShaderId?: ShaderProgramId | undefined;
}

export interface KernelCustomDeferredGbufferQueue extends KernelCustomDeferredGbufferShaders {
  readonly queue: number;
  /** The shaders for a pass that also writes the scene-temporal target. */
  readonly temporal?: KernelCustomDeferredGbufferShaders | undefined;
  readonly screenShadowShaderKey?: KernelResourceKey | undefined;
  readonly screenShadowShaderId?: ShaderProgramId | undefined;
  readonly skinned?: boolean | undefined;
}

export interface DynamicGiCustomHitExtraBinding {
  readonly binding: number;
  readonly sourceGroup1Binding: number;
}

export interface DynamicGiCustomHitMaterialEntry {
  readonly materialId: number;
  readonly evalShaderKey?: KernelResourceKey | undefined;
  readonly evalShaderId?: ShaderProgramId | undefined;
  readonly extraBindings: readonly DynamicGiCustomHitExtraBinding[];
  readonly wpoDeformShaderKey?: KernelResourceKey | undefined;
  readonly wpoDeformShaderId?: ShaderProgramId | undefined;
}

export interface KernelStandardCustomShaderOptions {
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
  readonly computeEntryPoint?: string | undefined;
  readonly skinned?: boolean | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly blendMode?:
    | 'alpha'
    | 'premultiplied'
    | 'additive'
    | 'multiply'
    | 'subtractive'
    | undefined;
  readonly blendState?: GPUBlendState | undefined;
  readonly alphaToCoverage?: boolean | undefined;
  readonly cullMode?: 'back' | 'front' | 'none' | undefined;
  readonly colorFormats?: readonly GPUTextureFormat[] | undefined;
  readonly colorTargets?: readonly KernelColorTargetDesc[] | undefined;
  readonly colorWrite?: boolean | undefined;
  readonly depthStencil?: KernelDepthStencilDesc | undefined;
  readonly primitiveTopology?: KernelPrimitiveTopology | undefined;
  readonly layoutFamilyId?: number | undefined;
  readonly vertexBufferLayouts?: readonly GPUVertexBufferLayout[] | undefined;
  readonly prewarmDepthOnly?: boolean | undefined;
  readonly lazy?: boolean | undefined;
  /**
   * The shader that replaces this one in a G-buffer pass that also writes the scene-temporal
   * target: the same program with that target appended to `colorFormats`. The renderer
   * registers it under `key` when such a pass first draws this shader, so `build` runs once.
   */
  readonly temporalVariant?:
    | {
        readonly key: KernelResourceKey;
        readonly build: () => {
          readonly code: string;
          readonly options: KernelStandardCustomShaderOptions;
        };
      }
    | undefined;
  /** Optional custom `group(1)` layout entries (`binding >= 1`) replacing the fixed 5-texture PBR slots. */
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  /** Optional WebGL2 / uniform-fallback (`!supportsScene4Bgl`) custom surface program hook. */
  readonly uniformFallbackSurface?: KernelUniformFallbackSurfaceSpec | undefined;
  readonly label?: string | undefined;
}

export interface KernelUniformFallbackSurfaceTexture {
  readonly name: string;
  readonly wgslType?: string | undefined;
  readonly sampleType?: 'float' | 'unfilterable-float' | undefined;
  readonly cubeView?: boolean | undefined;
}

export interface KernelUniformFallbackSurfaceSpec {
  readonly meshUvChannels?: readonly number[] | undefined;
  readonly key: string;
  readonly extraVec4Count: number;
  readonly helperWgsl: string;
  readonly fsSurfaceWgsl: string;
  readonly vsDeformWgsl?: string | undefined;
  readonly vsExtraVaryingsWgsl?: string | undefined;
  readonly extraVaryings?: readonly { readonly name: string; readonly type: string }[] | undefined;
  readonly fsFinishLightingWgsl?: string | undefined;
  readonly unlit?: boolean | undefined;
  readonly customTextures?: readonly KernelUniformFallbackSurfaceTexture[] | undefined;
}

export type KernelStandardMaterialCustomBinding =
  | {
      readonly binding: number;
      readonly kind: 'texture';
      readonly textureKey?: KernelResourceKey | undefined;
      readonly textureId?: TextureId | undefined;
      readonly cubeView?: boolean | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'external-texture';
      /** Id set through `setExternalTexture` on a kernel that owns its WebGPU device. */
      readonly externalId?: number | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'sampler';
      readonly samplerKey?: KernelResourceKey | undefined;
      readonly samplerId?: SamplerId | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'buffer';
      readonly bufferId?: BufferId | undefined;
      readonly offset?: number | undefined;
      readonly size?: number | undefined;
    };

export interface KernelExtendedTextureSlotInput {
  readonly textureKey?: KernelResourceKey | undefined;
  readonly textureId?: TextureId | undefined;
  readonly samplerKey?: KernelResourceKey | undefined;
  readonly samplerId?: SamplerId | undefined;
  readonly sampler?: KernelSamplerDesc | undefined;
  readonly uvChannel?: number | undefined;
  readonly offset?: readonly [number, number] | undefined;
  readonly scale?: readonly [number, number] | undefined;
  readonly uvScale?: readonly [number, number] | undefined;
  readonly rotation?: number | undefined;
  readonly scroll?: readonly [number, number] | undefined;
  readonly flipY?: boolean | undefined;
  readonly channel?: number | undefined;
}

export interface KernelSurfaceMaterialInput {
  readonly shadingModel?: KernelShadingModel | undefined;
  readonly clearcoatEnabled?: boolean | undefined;
  readonly clearcoatNormalScale?: readonly [number, number] | number | undefined;
  readonly iridescence?: number | undefined;
  readonly iridescenceIor?: number | undefined;
  readonly iridescenceThicknessMin?: number | undefined;
  readonly iridescenceThicknessMax?: number | undefined;
  readonly anisotropyStrength?: number | undefined;
  readonly clothWeight?: number | undefined;
  readonly subsurfaceColor?: readonly [number, number, number] | undefined;
  readonly subsurfaceOpacity?: number | undefined;
  readonly compactSubsurfaceProfileId?: number | undefined;
  readonly diffuseTransmission?: number | undefined;
  readonly diffuseTransmissionColor?: readonly [number, number, number] | undefined;
  readonly twoSidedFoliage?: boolean | undefined;
  readonly hairBacklit?: number | undefined;
  readonly eyeIrisRegion?: readonly [number, number, number] | undefined;
  readonly eyeIrisDepth?: number | undefined;
  readonly thinTransmittanceColor?: readonly [number, number, number] | undefined;
  readonly thinSurfaceCoverage?: number | undefined;
  readonly thinCoatingOpacity?: number | undefined;
  readonly thinTranslucentStage?: 'filter' | 'radiance' | undefined;
  readonly multiplicativeBlend?: boolean | undefined;
  readonly alphaModeSemantic?: 'preserve' | 'opaque' | 'premultiplied' | undefined;
  readonly phongShininess?: number | undefined;
  readonly phongSpecularColor?: readonly [number, number, number] | undefined;
  readonly lightMapIntensity?: number | undefined;
  readonly displacementMode?: 0 | 1 | undefined;
  readonly displacementScale?: number | undefined;
  readonly displacementBias?: number | undefined;
  readonly distanceReferencePosition?: readonly [number, number, number] | undefined;
  readonly distanceNear?: number | undefined;
  readonly distanceFar?: number | undefined;
  readonly depthPacking?: 'basic' | 'rgba' | undefined;
  readonly triplanar?:
    | boolean
    | { readonly space?: 'world' | 'object'; readonly scale?: number; readonly sharpness?: number }
    | undefined;
  readonly parallax?: boolean | { readonly scale?: number; readonly bias?: number } | undefined;
  readonly normalMapSpace?: 'tangent' | 'object' | undefined;
  readonly shadowAlphaMode?: 'default' | 'texture' | 'opaque' | undefined;
  readonly shadowCullMode?: GPUCullMode | undefined;
  readonly blendState?: GPUBlendState | undefined;
  readonly colorWrite?: boolean | undefined;
  readonly depthStencil?: KernelDepthStencilDesc | undefined;
  readonly environmentBrdfApprox?: boolean | undefined;
  readonly directMultiscattering?: 'approx' | 'lut' | 'none' | undefined;
  readonly directMultiscatteringLut?: boolean | undefined;
  readonly tangentFrame32?: boolean | undefined;
  readonly subsurfaceCompactProfileId?: number | undefined;
  readonly standardReusesOcclusionFromMR?: boolean | undefined;
  readonly flipYSlotMask?: number | undefined;
  readonly bumpTextureKey?: KernelResourceKey | undefined;
  readonly metallicTextureKey?: KernelResourceKey | undefined;
  readonly roughnessTextureKey?: KernelResourceKey | undefined;
  readonly alphaTextureKey?: KernelResourceKey | undefined;
  readonly displacementTextureKey?: KernelResourceKey | undefined;
  readonly lightMapTextureKey?: KernelResourceKey | undefined;
  readonly clearcoatTextureKey?: KernelResourceKey | undefined;
  readonly clearcoatRoughnessTextureKey?: KernelResourceKey | undefined;
  readonly clearcoatNormalTextureKey?: KernelResourceKey | undefined;
  readonly sheenColorTextureKey?: KernelResourceKey | undefined;
  readonly sheenRoughnessTextureKey?: KernelResourceKey | undefined;
  readonly iridescenceTextureKey?: KernelResourceKey | undefined;
  readonly iridescenceThicknessTextureKey?: KernelResourceKey | undefined;
  readonly anisotropyTextureKey?: KernelResourceKey | undefined;
  readonly specularTextureKey?: KernelResourceKey | undefined;
  readonly specularColorTextureKey?: KernelResourceKey | undefined;
  readonly transmissionTextureKey?: KernelResourceKey | undefined;
  readonly thicknessTextureKey?: KernelResourceKey | undefined;
  readonly diffuseTransmissionTextureKey?: KernelResourceKey | undefined;
  readonly diffuseTransmissionColorTextureKey?: KernelResourceKey | undefined;
  readonly scatterMaskTextureKey?: KernelResourceKey | undefined;
  readonly gradientMapTextureKey?: KernelResourceKey | undefined;
  readonly matcapTextureKey?: KernelResourceKey | undefined;
  readonly brdfLutTextureKey?: KernelResourceKey | undefined;
  readonly directDfgLutTextureKey?: KernelResourceKey | undefined;
  readonly extendedMaps?:
    | Partial<Record<ExtendedTextureSlotName, KernelExtendedTextureSlotInput>>
    | undefined;
  readonly surfaceModuleWgsl?: string | undefined;
  readonly visibilitySurfaceSpec?:
    | import('./visibility-buffer/vb-controller.js').VisibilityCustomSurfaceExtraSpec
    | undefined;
  readonly surfaceSwitches?: SurfaceV1PreambleSwitches | undefined;
  readonly vertexStreamMask?: number | undefined;
  readonly customVelocityShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferCompactShaderKey?: KernelResourceKey | undefined;
  readonly key: KernelResourceKey;
  /** Linear RGBA base color factor [r, g, b, a]. */
  readonly baseColor: readonly [number, number, number, number];
  readonly roughness?: number | undefined;
  readonly metallic?: number | undefined;
  readonly emissive?: readonly [number, number, number] | undefined;
  readonly normalScale?: number | undefined;
  readonly normalScaleY?: number | undefined;
  readonly specularIntensity?: number | undefined;
  readonly specularColor?: readonly [number, number, number] | undefined;
  readonly bumpScale?: number | undefined;
  readonly hasBumpMap?: boolean | undefined;
  readonly hasAlphaTexture?: boolean | undefined;
  readonly alphaTextureChannel?: number | undefined;
  readonly occlusionStrength?: number | undefined;
  readonly envMapIntensity?: number | undefined;
  readonly clearcoat?: number | undefined;
  readonly clearcoatRoughness?: number | undefined;
  readonly sheen?: number | undefined;
  readonly sheenColor?: readonly [number, number, number] | undefined;
  /** Burley subsurface scattering RGB profile shape in millimetres `[0..12]`. */
  readonly subsurfaceProfileMm?: readonly [number, number, number] | undefined;
  /** Burley subsurface scattering per-material weight mask `[0..1]` (`<= 0.1` disables diffusion). */
  readonly subsurfaceScatterMask?: number | undefined;
  readonly sheenRoughness?: number | undefined;
  readonly ior?: number | undefined;
  readonly transmission?: number | undefined;
  readonly thickness?: number | undefined;
  readonly attenuationColor?: readonly [number, number, number] | undefined;
  readonly attenuationDistance?: number | undefined;
  readonly dispersion?: number | undefined;
  readonly transmissionTextureScale?: number | undefined;
  /** @deprecated Unused; `transmission0.w` stores chromatic `dispersion`. */
  readonly thicknessTextureScale?: number | undefined;
  readonly anisotropy?: number | undefined;
  readonly anisotropyRotation?: number | undefined;
  readonly alphaMode?: 'opaque' | 'mask' | 'blend' | undefined;
  readonly alphaCutoff?: number | undefined;
  readonly queue?: number | undefined;
  readonly transparent?: boolean | undefined;
  readonly doubleSided?: boolean | undefined;
  readonly baseColorTextureKey?: KernelResourceKey | undefined;
  readonly albedoTextureKey?: KernelResourceKey | undefined;
  readonly gradientMapKey?: KernelResourceKey | undefined;
  readonly normalTextureKey?: KernelResourceKey | undefined;
  readonly metallicRoughnessTextureKey?: KernelResourceKey | undefined;
  readonly emissiveTextureKey?: KernelResourceKey | undefined;
  readonly occlusionTextureKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL WGSL shader key registered via `registerCustomShader`. */
  readonly customShaderKey?: KernelResourceKey | undefined;
  /** Authored rigid Surface V1 hook with no fragment discard or alpha test. */
  readonly rigidOpaqueSurface?: true | undefined;
  /** The compiled surface uses the Standard-only layout even when blending or alpha testing. */
  readonly customStandardPbrOnly?: true | undefined;
  /** Optional custom 4-BGL depth-only shadow shader key (e.g. TSL `positionNode` / `alphaTestNode`). */
  readonly customShadowShaderKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL G-Buffer MRT shader key so TSL materials emit true albedo/normal/MR. */
  readonly customGBufferShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferShaderKey?: KernelResourceKey | undefined;
  readonly compactDeferredShaderKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL DynamicGi Surface Cache Card Capture MRT shader key (`albedo`, `normal`, `emissive`). */
  readonly customCardCaptureShaderKey?: KernelResourceKey | undefined;
  /** Optional lazy `@compute` (`cs_eval_hit_surface`) shader key for DynamicGi HWRT Custom Surface Hit Lighting. */
  readonly customRtHitEvalShaderKey?: KernelResourceKey | undefined;
  /** Extra group(1) -> group(0) bindings required by `customRtHitEvalShaderKey`. */
  readonly customRtHitEvalExtraBindings?: readonly DynamicGiCustomHitExtraBinding[] | undefined;
  /** Optional lazy `@compute` (`cs_rt_wpo_deform`) shader key for Custom Surface RT WPO deformation. */
  readonly customRtWpoDeformShaderKey?: KernelResourceKey | undefined;
  /** True when the material explicitly declares a forward pass with no deferred/GBuffer pass. */
  readonly forwardOnlyInDeferred?: boolean | undefined;
  /** Optional custom depth prepass shader key (Reverse-Z) for forward screen-shadow prepass. */
  readonly customDepthPrepassShaderKey?: KernelResourceKey | undefined;
  /** Optional custom forward screen-shadow receiver shader key (`fs_forward_sun_shadow`). */
  readonly customScreenShadowShaderKey?: KernelResourceKey | undefined;
  readonly label?: string | undefined;
}

export interface KernelStandardMaterialInput extends KernelSurfaceMaterialInput {
  /** The forward program consumes a projected sun mask in the regular scene layout. */
  readonly sceneSunReceiver?: boolean;
  /** Retain fragment discard for material bindings reused across externally selected clipping views. */
  readonly preserveFragmentDiscard?: boolean | undefined;
  readonly additive?: boolean | undefined;
  readonly blendMode?: 'none' | 'alpha' | 'premultiplied' | 'additive' | 'multiply' | undefined;
  readonly unlit?: boolean | undefined;
  readonly fog?: boolean | undefined;
  /** When false and camera `honorMaterialToneMapped` is enabled, direct-output inline tonemapping & exposure are skipped for this material. */
  readonly toneMapped?: boolean | undefined;
  readonly vertexColors?: boolean | undefined;
  /** When true alongside `vertexColors`, read linear RGBA colors from inline 1-slot interleaved `tangent.w > 1.5` instead of a split vertex stream at slot 1. */
  readonly interleavedVertexColors?: boolean | undefined;
  readonly specularAa?: boolean | undefined;
  readonly mobileBrdf?: boolean | undefined;
  readonly flatShading?: boolean | undefined;
  /** When false, backfaces preserve authored/transferred vertex normals (e.g. bent canopy foliage normals). Defaults to true. */
  readonly twoSidedNormalFlip?: boolean | undefined;
  readonly alphaHash?: boolean | undefined;
  readonly clippingPlanes?: readonly (readonly [number, number, number, number])[] | undefined;
  readonly clippingIntersection?: boolean | undefined;
  readonly clipShadows?: boolean | undefined;
  readonly alphaToCoverage?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly noBlending?: boolean | undefined;
  /** When true, single-mesh negative-determinant mirroring flipped cullMode instead of frontFace, so fragment `front_facing` is inverted. */
  readonly mirroredFrontFace?: boolean | undefined;
  /** Explicit hardware front-face winding (`'cw'` sets `RENDER_STATE_FRONT_FACE_CW` without colliding with `mirroredFrontFace`). */
  readonly frontFace?: 'ccw' | 'cw' | undefined;
  /** Per-material stencil reference value (`0..255`) emitted via `PHYS_SET_STENCIL_REF` without splitting PSO cache entries. */
  readonly stencilRef?: number | undefined;
  readonly depthWrite?: boolean | undefined;
  readonly depthTest?: boolean | undefined;
  readonly depthCompare?: GPUCompareFunction | undefined;
  readonly depthBias?: number | undefined;
  readonly depthBiasSlopeScale?: number | undefined;
  readonly depthBiasClamp?: number | undefined;
  readonly cullMode?: 'back' | 'front' | 'none' | undefined;
  /** 2D affine UV matrix `[m00, m10, m01, m11, m20, m21]` matching Three.js `Texture.matrix`. */
  readonly uvTransform?: readonly [number, number, number, number, number, number] | undefined;
  /** When true, binds the GPU skinning 4-BGL shader (`group(2) binding(4)` joint palette). */
  readonly skinned?: boolean | undefined;
  readonly primitiveTopology?: KernelPrimitiveTopology | undefined;
  /** Optional explicit sampler key registered via `ensureSampler`. */
  readonly samplerKey?: KernelResourceKey | undefined;
  /** Flip V coordinate (1 - uv.y) when sampling a top-left GPU RenderTarget as baseColorTexture. */
  readonly flipYBaseColor?: boolean | undefined;
  /** Optional custom 4-BGL WGSL shader key registered via `registerCustomShader`. */
  readonly customShaderKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL depth-only shadow shader key (e.g. TSL `positionNode` / `alphaTestNode`). */
  readonly customShadowShaderKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL G-Buffer MRT shader key so TSL materials emit true albedo/normal/MR. */
  readonly customGBufferShaderKey?: KernelResourceKey | undefined;
  readonly customDeferredGbufferShaderKey?: KernelResourceKey | undefined;
  readonly compactDeferredShaderKey?: KernelResourceKey | undefined;
  /** Optional custom 4-BGL DynamicGi Surface Cache Card Capture MRT shader key (`albedo`, `normal`, `emissive`). */
  readonly customCardCaptureShaderKey?: KernelResourceKey | undefined;
  /** Optional lazy `@compute` (`cs_eval_hit_surface`) shader key for DynamicGi HWRT Custom Surface Hit Lighting. */
  readonly customRtHitEvalShaderKey?: KernelResourceKey | undefined;
  /** Extra group(1) -> group(0) bindings required by `customRtHitEvalShaderKey`. */
  readonly customRtHitEvalExtraBindings?: readonly DynamicGiCustomHitExtraBinding[] | undefined;
  /** Optional lazy `@compute` (`cs_rt_wpo_deform`) shader key for Custom Surface RT WPO deformation. */
  readonly customRtWpoDeformShaderKey?: KernelResourceKey | undefined;
  /** True when the material explicitly declares a forward pass with no deferred/GBuffer pass. */
  readonly forwardOnlyInDeferred?: boolean | undefined;
  /** Optional custom depth prepass shader key (Reverse-Z) for forward screen-shadow prepass. */
  readonly customDepthPrepassShaderKey?: KernelResourceKey | undefined;
  /** Optional custom forward screen-shadow receiver shader key (`fs_forward_sun_shadow`). */
  readonly customScreenShadowShaderKey?: KernelResourceKey | undefined;
  /** Optional extra material uniform floats appended after the standard 24-float header (e.g. TSL NodeMaterial uniforms). */
  readonly extraParams?: Float32Array | undefined;
  /** Optional custom `group(1)` resource bindings matching the custom shader's `customMaterialLayout`. */
  readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  readonly label?: string | undefined;
}

export interface KernelStandardSkylightInput {
  readonly skyColor: readonly [number, number, number];
  readonly groundColor?: readonly [number, number, number] | undefined;
  readonly intensity?: number | undefined;
  /** Optional world-space normalized sky hemisphere axis direction (defaults to [0, 1, 0]). */
  readonly direction?: readonly [number, number, number] | undefined;
  /** When true, skylight contributes diffuse irradiance only (no solid-sky specular IBL), matching Three.js AmbientLight / HemisphereLight. */
  readonly irradianceOnly?: boolean | undefined;
}

export interface KernelStandardLightProbeInput {
  readonly position: readonly [number, number, number];
  readonly radius: number;
  /** 27 floats (9 RGB L2 SH bands of cosine-convolved diffuse irradiance). */
  readonly irradiance: Float32Array | readonly number[];
}

export interface KernelStandardFogInput {
  /** Pairs the analytic and uniform volume ranges only for the same ECS owner. */
  readonly sourceEntity?: number | undefined;
  readonly mode: 'none' | 'exp' | 'exp2' | 'linear';
  readonly color: readonly [number, number, number];
  readonly density?: number | undefined;
  readonly heightFalloff?: number | undefined;
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly startDistance?: number | undefined;
  readonly maxOpacity?: number | undefined;
  readonly cutoffDistance?: number | undefined;
  readonly directionalInscatteringLuminance?: readonly [number, number, number] | undefined;
  readonly directionalInscatteringExponent?: number | undefined;
  readonly directionalInscatteringStartDistance?: number | undefined;
}

export interface KernelStandardAtmosphereAerialInput {
  /** Unit direction pointing TOWARD the sun. */
  readonly sunDirection: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  readonly sunIntensity: number;
  readonly mieAnisotropy: number;
  readonly planetRadius: number;
  readonly atmosphereHeight: number;
  readonly rayleighScattering: readonly [number, number, number];
  readonly rayleighScaleHeight: number;
  readonly mieScattering: number;
  readonly mieAbsorption: number;
  readonly mieScaleHeight: number;
  readonly absorption: readonly [number, number, number];
  readonly absorptionPeakHeight: number;
  readonly absorptionHalfWidth: number;
  readonly multipleScattering: number;
  readonly exposureScale: number;
  readonly aerialPerspectiveDistanceScale: number;
  readonly aerialPerspectiveStartDepth?: number | undefined;
  readonly skyLuminanceFactor?: readonly [number, number, number] | undefined;
  readonly fastMode?: boolean | undefined;
  readonly skyAtmosphereAffectsHeightFog?: boolean | undefined;
  readonly heightFogContribution?: number | undefined;
  /** Optional ground-reference minimum light elevation clamp in degrees (default `-90`). */
  readonly transmittanceMinLightElevationDegrees?: number | undefined;
  /** Optional precomputed ground-level RGB solar transmittance for surface lighting. */
  readonly groundSolarTransmittance?: readonly [number, number, number] | undefined;
  /** Optional index of the atmosphere-selected sun light in `lights` (resolved automatically if omitted). */
  readonly sunLightIndex?: number | undefined;
}

export interface KernelStandardSkyboxInput {
  readonly zenithColor: readonly [number, number, number];
  readonly horizonColor: readonly [number, number, number];
  readonly groundColor?: readonly [number, number, number] | undefined;
  readonly intensity?: number | undefined;
}

export interface KernelStandardBloomInput {
  readonly enabled: boolean;
  readonly threshold?: number | undefined;
  readonly intensity?: number | undefined;
  readonly radius?: number | undefined;
  /** Bloom pyramid quality tier (`3` low, `4` medium, `5` high; default `5`). */
  readonly quality?: 3 | 4 | 5 | undefined;
  readonly gaussianTier?: 0 | 1 | 2 | 3 | undefined;
  /** Soft-knee threshold width for Karis prefilter (default `0.01`). */
  readonly smoothWidth?: number | undefined;
}

export interface KernelStandardAoInput {
  readonly enabled: boolean;
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly samples?: number | undefined;
}

export interface KernelStandardOutputEffectsInput {
  /** White-balance color temperature in Kelvin (default 6500 = D65 neutral). */
  readonly temperature?: number | undefined;
  /** White-balance green-magenta tint (default 0). */
  readonly tint?: number | undefined;
  /** Optional LDR shadow color tint offset `[r, g, b]` (default `[0, 0, 0]`). */
  readonly shadowTint?: readonly [number, number, number] | undefined;
  /** Optional LDR saturation multiplier (default 1.0). */
  readonly saturation?: number | undefined;
  /** Optional LDR S-curve contrast blend in `[0, 1]` (default 0.0). */
  readonly contrast?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly barrelDistortion?:
    | {
        readonly strength: number;
        readonly centerX: number;
        readonly centerY: number;
        readonly aspect: number;
        readonly radiusSquared: number;
      }
    | undefined;
  readonly colorLutStrength?: number | undefined;
  readonly colorLutSize?: number | undefined;
  /** When true, treat HDR color and tonemap output as straight alpha rather than premultiplied. */
  readonly straightAlphaOutput?: boolean | undefined;
  /** When true, propagate scene HDR alpha to the tonemapped output even when clearAlpha === 1. */
  readonly propagateAlpha?: boolean | undefined;
}

export interface KernelStandardLensFlareInput {
  readonly intensity: number;
  readonly threshold: number;
  readonly bokehSize: number;
  readonly tint: readonly [number, number, number];
  readonly ghostTints: readonly number[];
  readonly ghostScales: readonly number[];
  readonly portable?: boolean | undefined;
}

export interface KernelStandardMotionBlurObjectVelocity {
  readonly boundsUv: readonly [number, number, number, number];
  readonly velUv: readonly [number, number];
  readonly depthRange: readonly [number, number];
}

export interface KernelStandardMotionBlurInput {
  readonly shutterAngle: number;
  readonly maxRadiusPixels: number;
  readonly sampleCount: number;
  readonly targetFps: number;
  readonly deltaSeconds: number;
  readonly prevViewProj?: Float32Array | undefined;
  readonly movingObjects?: readonly KernelStandardMotionBlurObjectVelocity[] | undefined;
}

export interface KernelStandardCameraInput {
  /** Column-major WebGPU [0, 1] NDC view-projection matrix (16 floats). */
  readonly viewProj: Float32Array;
  /** Optional column-major view matrix (world-to-camera, 16 floats) for view-space normals and clustered local-light culling. */
  readonly view?: Float32Array | undefined;
  /** Optional column-major projection matrix (16 floats) for native screen-space AO and clustered local-light culling (derived from `viewProj * inv(view)` when omitted). */
  readonly proj?: Float32Array | undefined;
  readonly position: readonly [number, number, number];
  /** Optional unjittered view-projection matrix used by temporal reprojection & HWRT when TemporalUpscaler/TAA jitter is active. */
  readonly unjitteredViewProj?: Float32Array | undefined;
  /** Optional subpixel NDC jitter `[jxNdc, jyNdc]` currently baked into `viewProj`/`proj`. */
  readonly jitterNdc?: readonly [number, number] | undefined;
  /** Optional camera frustum planes & optics for rotation-invariant texel-snapped CSM fitting. */
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly fov?: number | undefined;
  readonly aspect?: number | undefined;
  readonly projection?: 'perspective' | 'orthographic' | undefined;
  readonly orthoHalfWidth?: number | undefined;
  readonly orthoHalfHeight?: number | undefined;
  readonly localExposure?: import('./local-exposure.js').LocalExposureSettings | undefined;
  /** Optional GPU histogram auto-exposure specification (legacy or eye adaptation). */
  readonly autoExposure?: KernelStandardAutoExposureInput | undefined;
  readonly clearColor?: readonly [number, number, number, number] | undefined;
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly exposure?: number | undefined;
  /** Optional physical pre-exposure override when an upstream debug view forces `tonemap: 'none'` and `exposure: 1`. */
  readonly preExposureHint?: number | undefined;
  readonly whitePoint?: number | undefined;
  /** Filmic when omitted. The explicit 'none' value bypasses tone mapping. */
  readonly tonemap?: KernelTonemapMode | undefined;
  /** Forward the camera post-processing state for Filmic output quantization. */
  readonly postProcessing?: boolean | undefined;
  /** When true, direct-output inline tonemapping honors per-material `toneMapped === false` (e.g. Three.js `renderer.contextNode`). */
  readonly honorMaterialToneMapped?: boolean | undefined;
  /** Optional explicit SDR display gamma. Zero keeps the standard sRGB transfer. */
  readonly outputGamma?: number | undefined;
  /** Effective display output gamut for the tonemap/output pass (default `'srgb'`). */
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
  /** Apply UNORM8 triangular dither on display output (default `true`). */
  readonly outputDither?: boolean | undefined;
  /** Standard output shader contract (`'standard-output-v2'` default). */
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  /** Premultiply encoded output RGB by alpha (`StandardOutputV2Params.bloom.w`). */
  readonly premultipliedAlpha?: boolean | undefined;
  /** Optional negative texture mip bias (`ViewUniform.view_flags.z`, WebGL2 `shadow_pcss_params.w`). */
  readonly surfaceMipBias?: number | undefined;
  /** Optional Bloom quality tier (`3 | 4 | 5`) when not specified on `camera.bloom`. */
  readonly bloomQuality?: 3 | 4 | 5 | undefined;
  /** Optional Bloom prefilter soft-knee width when not specified on `camera.bloom`. */
  readonly bloomSmoothWidth?: number | undefined;
  /** Optional post-FXAA contrast-adaptive sharpen strength in `[0, 1]`. */
  readonly sharpen?: number | undefined;
  readonly cullMask?: number | undefined;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly scissor?: readonly [number, number, number, number] | undefined;
  /** Optional world-space clipping plane `[nx, ny, nz, d]` discarding fragments where `dot(p, n) + d < 0`. */
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  /** Optional second world-space clipping plane `[nx, ny, nz, d]`. */
  readonly clippingPlane1?: readonly [number, number, number, number] | undefined;
  /** Optional extended world-space view clipping planes (up to 6 total; planes 2..5 pack into `clip_planes_ext`). */
  readonly clippingPlanes?: readonly (readonly [number, number, number, number])[] | undefined;
  /** Optional solar angular source radius (radians) packed into `translated_world_origin.w`. */
  readonly sunSourceRadius?: number | undefined;
  /** CPU world-to-render translation in `translated_world_origin.xyz`. The render eye is absolute eye + translation. */
  readonly preViewTranslation?: readonly [number, number, number] | undefined;
  /** When true and two clipping planes are active, clips only the intersection (`c0 && c1`) instead of union (`c0 || c1`). */
  readonly clipIntersection?: boolean | undefined;
  /** When true with active clipping planes, disables back-face culling on opaque closed meshes and shades interior back faces with the plane cap normal. */
  readonly clipCaps?: boolean | undefined;
  /** When false, camera clipping planes do not clip directional shadow casters (default true). */
  readonly clipShadows?: boolean | undefined;
  /** When true (planar reflection capture), analytic height fog starts at the clipping/mirror plane intersection instead of the mirrored camera eye. */
  readonly fogStartsAtMirror?: boolean | undefined;
  /** PrefilterPlanarReflectionPS parameters (depth-aware vertical Gaussian prefilter on planar capture). */
  readonly planarPrefilter?:
    | {
        readonly planeNormal: readonly [number, number, number];
        readonly planeDistance: number;
        readonly prefilterRoughness: number;
        readonly prefilterRoughnessDistance: number;
      }
    | undefined;
  /** Render-profile veto for screen-space contact shadows (`false` disables contact shadows without mutating light components). */
  readonly contactShadows?: boolean | undefined;
  /** Multisample anti-aliasing count for the built-in HDR scene pass (`1` or `4`). */
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardAoInput | undefined;
  readonly bloom?: KernelStandardBloomInput | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: KernelStandardOutputEffectsInput | undefined;
  /** Optional 3D color grading LUT texture bound to `binding(3)` of the output pass. */
  readonly colorLutTextureId?: TextureId | undefined;
  /** Optional number of explicit transparent queue buckets starting at queue 3000 (for custom transparentSort). */
  readonly transparentQueueCount?: number | undefined;
  /** When true, allocates a transmission backdrop copy texture for transmissive physical materials. */
  readonly hasTransmission?: boolean | undefined;
  /** When true, generates scene-color backdrop mip levels for roughness-driven refraction blur. */
  readonly hasRoughTransmission?: boolean | undefined;
  /** Count of transparent buckets rendered before the first transmission backdrop copy. */
  readonly transmissionPreEnd?: number | undefined;
  /** End bucket index (exclusive) of double-sided transmission back-face draws before the second backdrop copy. */
  readonly transmissionBackEnd?: number | undefined;
  /** Optional stable per-camera identity key isolating temporal history slots across multi-camera views. */
  readonly viewHistoryKey?: string | undefined;
  /** Optional camera history generation counter; changes invalidate only this camera's temporal history. */
  readonly historyVersion?: number | undefined;
  /** When true, an active LOD crossfade transition is present so temporal resolve avoids cross-level smearing. */
  readonly hasLodTransition?: boolean | undefined;
  /** When true, skips ambient occlusion modulation (e.g. unlit-only scenes). */
  readonly skipAmbientOcclusion?: boolean | undefined;
  /** When true, skips temporal history accumulation/advancement (e.g. offscreen reflection captures). */
  readonly skipTemporal?: boolean | undefined;
  /** When true, skips transparent and transmissive passes (e.g. opaque+sky reflection probe captures). */
  readonly skipTransparent?: boolean | undefined;
  /** Post-opaque interior surface reactivity in `[0.05, 0.85]` (`BlendFinal = 0.25` -> `1 - 0.75/0.95` for animated waves, `0.05` for static 0-wave mirrors). */
  readonly postOpaqueReactivity?: number | undefined;
  /** Optional barrel distortion warp strength (`0` = disabled). */
  readonly barrelDistortionStrength?: number | undefined;
  /** Optional full barrel distortion mapping (`strength`, `centerX`, `centerY`, `radiusSquared`). */
  readonly barrelDistortion?:
    | {
        readonly strength: number;
        readonly centerX: number;
        readonly centerY: number;
        readonly radiusSquared: number;
      }
    | undefined;
  /** Optional lens attenuation in scene-linear HDR or after the display curve. */
  readonly lensEffects?:
    | {
        readonly vignetteIntensity: number;
        readonly vignetteCosineFourth?: boolean | undefined;
        readonly vignetteRadius: number;
        readonly vignetteSoftness: number;
        readonly vignetteColor: readonly [number, number, number];
      }
    | undefined;
  /** Optional image-based LensFlare glare chain (prefilter -> bokeh -> 8-ghost composite fused into tonemap). */
  readonly lensFlare?: KernelStandardLensFlareInput | undefined;
  /** Optional linear-HDR shutter Motion Blur configuration and per-frame reprojection/object velocity data. */
  readonly motionBlur?: KernelStandardMotionBlurInput | undefined;
  /** Optional physical thin-lens Depth of Field parameters (packed 64-byte UBO + side/extent metadata). */
  readonly depthOfField?: KernelStandardDepthOfFieldInput | undefined;
}

export interface KernelStandardDepthOfFieldInput {
  readonly blurSide: 'both' | 'near' | 'far';
  readonly quality: 'low' | 'medium' | 'high';
  readonly focusDistance: number;
  readonly fStop: number;
  readonly sensorHeight: number;
  readonly focalLength: number;
  readonly maxRadiusPixels: number;
  readonly near: number;
  readonly far: number;
  /** Pre-packed 64-byte DoF parameter UBO matching `DepthOfFieldParams` in `@forgeax/engine-shader`. */
  readonly uboBytes: Uint8Array;
}

export interface KernelStandardLightInput {
  /** -1 excludes a directional from atmosphere selection. The brightest in each slot wins. */
  readonly atmosphereSunLightIndex?: number | undefined;
  readonly volumetricScatteringIntensity?: number | undefined;
  /** Only the selected atmosphere sun may opt into world-position integration. */
  readonly perPixelAtmosphereTransmittance?: boolean | undefined;
  /** Full ECS handle of a spot opting into volume shadows. Light ids are view-local. */
  readonly volumetricShadowEntity?: number | undefined;
  /** Stable ECS identity, independent of the packed light index. */
  readonly lightEntityId?: number | undefined;
  readonly lightShaftOcclusion?: boolean | undefined;
  readonly occlusionMaskDarkness?: number | undefined;
  readonly occlusionDepthRange?: number | undefined;
  readonly lightShaftBloom?: boolean | undefined;
  readonly bloomScale?: number | undefined;
  readonly bloomThreshold?: number | undefined;
  readonly bloomMaxBrightness?: number | undefined;
  readonly bloomTint?: readonly [number, number, number] | undefined;
  readonly lightShaftOverrideDirection?: readonly [number, number, number] | undefined;
  readonly id: number;
  readonly kind: 'directional' | 'point' | 'spot' | 'rect';
  readonly position?: readonly [number, number, number] | undefined;
  readonly direction?: readonly [number, number, number] | undefined;
  /** Optional world-space unit half-height axis `[hx, hy, hz, halfHeightLen]` for `kind: 'rect'`. */
  readonly rectHalfHeight?: readonly [number, number, number, number] | undefined;
  /** Optional world-space attenuation range for bounded `kind === 'rect'` lights (since `range` carries `halfWidth`). */
  readonly rectRange?: number | undefined;
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range?: number | undefined;
  readonly outerConeCos?: number | undefined;
  readonly innerConeCos?: number | undefined;
  readonly decay?: number | undefined;
  readonly castShadow?: boolean | undefined;
  readonly cascadeCount?: number | undefined;
  readonly cascadeBlend?: number | undefined;
  readonly splitLambda?: number | undefined;
  readonly shadowNear?: number | undefined;
  readonly shadowDistance?: number | undefined;
  readonly shadowTarget?: readonly [number, number, number] | undefined;
  readonly shadowViewProj?: Float32Array | undefined;
  readonly shadowLayerMask?: number | undefined;
  /** Optional per-cascade light view-projection matrices (up to 4) for directional CSM. */
  readonly shadowCascadeVps?: readonly Float32Array[] | undefined;
  /** Optional per-cascade world-space light camera positions (up to 4) for directional CSM culling. */
  readonly shadowCascadePositions?: readonly (readonly [number, number, number])[] | undefined;
  /** Optional per-cascade camera-distance split thresholds (up to 4) written to `u_view.cascade_splits`. */
  readonly shadowCascadeSplits?: readonly number[] | undefined;
  /** Optional per-cascade culling layer masks (up to 4) for directional CSM. */
  readonly shadowCascadeLayerMasks?: readonly number[] | undefined;
  readonly shadowIntensity?: number | undefined;
  /** Requested per-tile shadow map resolution in pixels (e.g. `2048` for large-frustum sun CSM; clamped to `[256, 2048]`). */
  readonly shadowMapSize?: number | undefined;
  /** Depth bias added to Reverse-Z `shadow_ndc.z` before shadow comparison (maps Three.js `shadow.bias` via `-shadow.bias`; defaults to `0.00001`). */
  readonly shadowBias?: number | undefined;
  /** World-space receiver normal offset in meters (maps Three.js `shadow.normalBias`; defaults to `0`, where VSM `'receiverPlane'` applies automatic camera-distance normal bias and positive values act as a floor, while `'constant'` uses the exact value). */
  readonly shadowNormalBias?: number | undefined;
  /** Directional shadow filter profile code (`1=pcf1`, `2=pcf3`, `3=pcf5`, `4=pcssMedium`, `5=pcssHigh`, `6=pcfVogel`, `7=pcfSoft`, `8=pcfMobile3`). */
  readonly shadowFilter?: number | undefined;
  /** Directional shadow bias mode (`'receiverPlane'` default or `'constant'`). */
  readonly shadowBiasMode?: 'receiverPlane' | 'constant' | undefined;
  /** Screen-space contact shadow ray length in world meters (`> 0` enables Forward contact shadows). */
  readonly contactShadowLength?: number | undefined;
  /** Unsigned 32-bit lighting channel bitmask matched against object receiver masks (defaults to `0xffffffff`). */
  readonly lightingChannels?: number | undefined;
  /** `IndirectLightingIntensity` scale applied in DynamicGi Surface Cache and Hit Lighting (defaults to `1.0`; `0` disables GI contribution). */
  readonly indirectLightingIntensity?: number | undefined;
  /** Optional world-space half-axis vector (`sourceLength * 0.5 * axis`) for Point/Spot tube specular (Karis 2013). */
  readonly sourceHalfAxis?: readonly [number, number, number] | undefined;
  /** Optional sphere radius in metres for Point/Spot representative-point specular (Karis 2013; defaults to `0`). */
  readonly sourceRadius?: number | undefined;
  /** Angular diameter in degrees for sun disc, BRDF specular, and soft shadow penumbra. */
  readonly sourceAngle?: number | undefined;
  /** Derived directional light half-angle in radians for soft penumbra / capsule shadows. */
  readonly shadowAngularRadius?: number | undefined;
  /** Optional directional PCSS maximum penumbra radius in shadow-map texels. */
  readonly shadowMaxPenumbraTexels?: number | undefined;
  /** When explicitly `false`, disables static shadow atlas caching across unchanged frames. */
  readonly staticShadowCache?: boolean | undefined;
  /** When `true`, updates far CSM cascades (`c > 0`) on a `2^c` staggered cadence when content changes without matrix movement. */
  readonly staggerCascades?: boolean | undefined;
}

export interface KernelStandardSpotShadowState {
  readonly lightIndex: number;
  readonly localSlot: number;
  readonly atlasSlot: number;
}

export interface KernelStandardPointShadowState {
  readonly lightIndex: number;
  readonly baseSlot: number;
  readonly position: readonly [number, number, number];
  readonly near: number;
  readonly far: number;
  readonly volumetricShadowEntity?: number | undefined;
}

export interface KernelStandardShadowAtlasState {
  readonly textureId: TextureId;
  readonly cascadeCount: number;
  readonly atlasDim: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly atlasCols: number;
  readonly atlasRows: number;
  readonly vps: readonly Float32Array[];
  readonly spotShadows?: readonly KernelStandardSpotShadowState[] | undefined;
  readonly pointShadow?: KernelStandardPointShadowState | undefined;
  readonly pointShadows?: readonly KernelStandardPointShadowState[] | undefined;
  /** Typed CSM `depth32float` `2d-array` texture ID (`layers = max(2, cascadeCount)`). */
  readonly csmTextureId?: TextureId | undefined;
  /** Typed Spot `depth32float` `2d-array` texture ID (`layers = max(2, spotCount)`). */
  readonly spotTextureId?: TextureId | undefined;
  /** Lazy typed Point `depth32float` `cube-array` texture ID (`layers = 24`, 4 cubes x 6 faces). */
  readonly pointTextureId?: TextureId | undefined;
  readonly csmArrayLayers?: number | undefined;
  readonly spotArrayLayers?: number | undefined;
  readonly pointCubeArrayLayers?: number | undefined;
  readonly spotVps?: readonly Float32Array[] | undefined;
  readonly pointVps?: readonly Float32Array[] | undefined;
}

export interface KernelStandardRenderObjectInput extends KernelSceneObjectInput {
  readonly worldMatrix: Float32Array;
  readonly tint?: readonly [number, number, number, number] | undefined;
  readonly skinSlot?: number | undefined;
  /** Optional named skin palette key registered via `setSkinPalette(skinKey, matrices)`. */
  readonly skinKey?: KernelResourceKey | undefined;
  readonly skinInLocalSpace?: boolean | undefined;
  /** Alias for `skinInLocalSpace` (left-multiplies blended vertex by `worldMatrix`). */
  readonly skinAffinePoint?: boolean | undefined;
  readonly queue?: number | undefined;
  readonly drawParams?:
    | readonly [number, number, number, number, number, number, number, number]
    | undefined;
  /** Unsigned 32-bit lighting channel receiver bitmask (defaults to `0xffffffff`). */
  readonly lightingChannels?: number | undefined;
  /** Signed screen-door LOD crossfade threshold in `[-1, 1]` (`0` = no crossfade; positive = outgoing, negative = incoming). */
  readonly lodFade?: number | undefined;
  /** Optional GPU instanced draw count (`> 1` emits `OP_SET_INSTANCES` with local 0-based `params1.x` instance indices). */
  readonly instanceCount?: number | undefined;
  /** Optional generic per-batch scalar written to `OP_SET_INSTANCES` `paramY` (e.g. first tile index in a shared storage buffer). */
  readonly instanceParamY?: number | undefined;
}

/** Custom non-4BGL mesh draw executed inside the opaque or transparent pass (e.g., Three.js ShaderMaterial). */
export interface KernelStandardCustomDrawTexture {
  readonly slot: number;
  readonly textureId: TextureOrTempId;
  readonly samplerSlot?: number | undefined;
  readonly samplerId?: SamplerId | undefined;
  readonly depthAspect?: boolean | undefined;
  readonly cubeView?: boolean | undefined;
}

export interface KernelStandardCustomDraw {
  readonly shader: ShaderProgramId;
  readonly meshId: MeshId;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly firstIndex: number;
  readonly renderOrder?: number | undefined;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly instanceCount?: number | undefined;
  readonly firstInstance?: number | undefined;
  readonly instanceBufferId?: BufferId | undefined;
  readonly renderStateBits?: number | undefined;
  readonly vertexLayoutId?: number | undefined;
  readonly uniformSlot?: number | undefined;
  readonly uniformBytes?: Uint8Array | undefined;
  readonly textures?: readonly KernelStandardCustomDrawTexture[] | undefined;
}

/** Custom non-4BGL mesh draw executed inside the shadow depth pass per cascade (e.g., instanced foliage). */
export interface KernelStandardCustomShadowDraw {
  readonly shader: ShaderProgramId;
  readonly meshId: MeshId;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly firstIndex: number;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly instanceCount?: number | undefined;
  readonly firstInstance?: number | undefined;
  readonly instanceBufferId?: BufferId | undefined;
  readonly worldMatrix: ArrayLike<number>;
  readonly params?: readonly [number, number, number, number] | undefined;
  readonly textures?: readonly KernelStandardCustomDrawTexture[] | undefined;
}

export interface KernelStandardSnapshotCopy {
  readonly dstTextureId: TextureId;
  readonly srcX: number;
  readonly srcY: number;
  readonly dstX?: number | undefined;
  readonly dstY?: number | undefined;
  readonly width: number;
  readonly height: number;
}

export interface KernelStandardExtraReadback {
  readonly textureId: TextureId;
  readonly ticketId: number;
  readonly format: GPUTextureFormat;
  readonly mipLevel?: number | undefined;
  readonly arrayLayer?: number | undefined;
}

export interface KernelStandardPlanarCaptureInput {
  readonly width: number;
  readonly height: number;
  readonly outputTextureId: TextureId;
  readonly outputFormat: GPUTextureFormat;
  readonly camera: KernelStandardCameraInput;
  readonly clearColor?: readonly [number, number, number, number] | undefined;
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly generateMipmaps?: boolean | undefined;
  readonly hasTransparent?: boolean | undefined;
}

/**
 * The cloud layer's Beer shadow map as surfaces read it: an orthographic projection from a plane
 * above the layer, looking along the light. Bound through `setCloudShadowMap`.
 */
export interface KernelStandardCloudShadow {
  readonly texture: TextureId;
  /** The second light's projection when both maps occupy one surface atlas. */
  readonly second?: KernelStandardCloudShadow;
  /** A point of the light plane the map is centred on. */
  readonly origin: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  /** Unit direction from a surface toward the light the layer shadows. */
  readonly directionToLight: readonly [number, number, number];
  /** Lateral full width of the map in meters. */
  readonly extentMeters: number;
  /** Depth range below the light plane in meters. */
  readonly depthMeters: number;
  /** 0 leaves surfaces unshadowed, 1 applies the full Beer factor. */
  readonly strength: number;
}

/** Gives the cloud shadow a view reads, for that view's camera position; undefined for none. */
export type KernelStandardCloudShadowSource = (
  cameraPosition: readonly [number, number, number],
  index?: 0 | 1 | 2,
) => KernelStandardCloudShadow | undefined;

export type ForwardPrepassPolicy = 'auto' | boolean;

/** Unified screen-space ambient occlusion parameters shared by Forward and Deferred paths. */
export interface KernelScreenAoInput {
  readonly enabled: boolean;
  readonly method?: 'ssao' | 'gtao' | undefined;
  readonly radius?: number | undefined;
  readonly intensity?: number | undefined;
  readonly power?: number | undefined;
  readonly bias?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly radiusInWorldSpace?: boolean | undefined;
  readonly mipBlend?: number | undefined;
  readonly mipScale?: number | undefined;
  readonly mipThreshold?: number | undefined;
  readonly mipLevelFactor?: number | undefined;
  readonly levels?: 0 | 1 | 2 | 3 | undefined;
  readonly falloffEnd?: number | undefined;
  readonly thicknessBlend?: number | undefined;
  readonly numAngles?: number | undefined;
  readonly filterWidth?: number | undefined;
  readonly qualityPermutation?: number | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly temporalFilter?: boolean | undefined;
  readonly temporalBlendWeight?: number | undefined;
  readonly downsample?: boolean | undefined;
  readonly useNormals?: boolean | undefined;
  readonly execution?: 'compute' | 'fragment' | undefined;
}

export interface KernelStandardFrameInput {
  readonly width: number;
  readonly height: number;
  readonly camera: KernelStandardCameraInput;
  readonly elapsedSeconds?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly ambientColor?: readonly [number, number, number] | undefined;
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  /** Optional 2D screen-space background texture sampled in place of clear color. */
  readonly backgroundTextureId?: TextureId | undefined;
  /** Optional 6-layer cubemap texture sampled as a 3D environment skybox along camera rays. */
  readonly backgroundCubeTextureId?: TextureId | undefined;
  /** Optional row-major 3x3 inverse rotation matrix (`R^T`) applied to skybox lookup directions. */
  readonly backgroundRotationRows?:
    | readonly [number, number, number, number, number, number, number, number, number]
    | undefined;
  /** Optional skybox blurriness in `[0, 1]` mapped to cubemap mip level (defaults to 0). */
  readonly backgroundBlurriness?: number | undefined;
  /** Mip level count of `backgroundCubeTextureId` for blurriness mip selection. */
  readonly backgroundCubeMipCount?: number | undefined;
  /** True when `backgroundCubeTextureId` uses prefiltered PMREM mip layout (last mip = irradiance). */
  readonly backgroundCubePrefiltered?: boolean | undefined;
  /** Optional linear intensity multiplier for background textures (defaults to 1.0). */
  readonly backgroundIntensity?: number | undefined;
  /** Optional 6-layer cubemap texture bound to `group(2) binding(5)` for PBR specular IBL. */
  readonly envCubeTextureId?: TextureId | undefined;
  /** Authoritative lighting source that produced `envCubeTextureId` (or owns skylight selection). */
  readonly envCubeSource?: 'physical-atmosphere' | 'specified-equirect' | undefined;
  /** Linear light color for the physical IBL capture only. Consumers sample the tinted cube. */
  readonly envCubeTint?: readonly [number, number, number] | undefined;
  /** Specular IBL intensity multiplier (defaults to 1.0 when `envCubeTextureId` is set). */
  readonly envCubeIntensity?: number | undefined;
  /** Mip level count of `envCubeTextureId` for roughness-driven specular reflection lod. */
  readonly envCubeMipCount?: number | undefined;
  /**
   * True when `envCubeTextureId` is prefiltered with GGX specular mips `0..(mipCount-2)` and
   * cosine-weighted Lambertian diffuse irradiance `E(N)/pi` in mip `mipCount - 1`.
   */
  readonly envCubePrefiltered?: boolean | undefined;
  /** True when `envCubeTextureId` uses OpenGL-authored Y-inverted cubemap faces (e.g. `atmosphere-sky.ibl`). */
  readonly envCubeYInverted?: boolean | undefined;
  /** Optional quaternion `[x, y, z, w]` rotating environment IBL sampling directions (`Skylight.sourceCubemapAngle`). */
  readonly envCubeRotation?: readonly [number, number, number, number] | undefined;
  /** Optional 2D CubeUV PMREM atlas derived from the active equirect environment for `forgeax_pbr::pmrem` consumers. */
  readonly envPrefilter2dTextureId?: TextureId | undefined;
  /** Optional L2 `SkyShPolynomial` (28 floats) derived from the active equirect irradiance cubemap. */
  readonly envSkySh?: Float32Array | undefined;
  /** Optional physical atmosphere aerial-perspective parameters for transparent/blended surfaces. */
  readonly atmosphereAerial?: KernelStandardAtmosphereAerialInput | undefined;
  /** When true, skips drawing retained 4-BGL scene objects (used for custom-draw-only passes like FullScreenQuad). */
  readonly skipScene4BglDraw?: boolean | undefined;
  /** Skip scene/post passes and only run `after-post` composite/overlay passes (e.g. held multi-camera views). */
  readonly compositeOnly?: boolean | undefined;
  /** When true on Forward path, renders skybox, opaque, and transparent in one direct swapchain pass with inline tonemap/sRGB and depth/stencil discard. */
  readonly directOutput?: boolean | undefined;
  /**
   * With `directOutput: true`: renders into a transient LDR color target sized to `(width, height)`
   * and finishes with a lightweight `standard-present-copy` blit onto the physical swapchain.
   * Required whenever the 3D render extent `(width, height)` differs from the swapchain surface
   * dimensions (e.g. mobile HiDPI dynamic resolution scale) so color and depth attachments match.
   */
  readonly directNeedsPresentBlit?: boolean | undefined;
  /**
   * Mobile Forward defaults to auto. True requests early depth even without a reader,
   * false suppresses it and its dependent effects. Direct and external depth targets
   * keep their own depth contract.
   */
  readonly forwardPrepass?: ForwardPrepassPolicy | undefined;
  /** When true, the main opaque draw list's instance-row slots are this frame's occlusion candidates. */
  readonly occlusionCandidates?: boolean | undefined;
  /**
   * With `occlusionCandidates`: asked when the main opaque list is recorded; true draws it
   * indirectly from rows that an occlusion pass has compacted earlier in this frame.
   */
  readonly occlusionIndirect?: (() => boolean) | undefined;
  /** Optional stencil reference value; when defined, allocates a `depth24plus-stencil8` scene depth buffer. */
  readonly stencilRef?: number | undefined;
  readonly lights: readonly KernelStandardLightInput[];
  /** Optional ECS local diffuse SH9 LightProbes blended with Skylight/IBL diffuse irradiance. */
  readonly lightProbes?: readonly KernelStandardLightProbeInput[] | undefined;
  readonly objects: readonly KernelStandardRenderObjectInput[];
  /** Optional ticket ID to queue a GPU texture readback of the final presented image. */
  readonly readbackTicketId?: number | undefined;
  /** Optional ticket ID to queue a GPU readback of the pre-tonemap `linear-hdr` (`rgba16float`) target. */
  readonly hdrReadbackTicketId?: number | undefined;
  /** Optional ticket ID to queue a GPU readback of the post-tonemap `linear-ldr` (`rgba16float`) target. */
  readonly ldrReadbackTicketId?: number | undefined;
  /** Optional ticket ID to queue a GPU readback of the deferred `visible-surface` (`rgba32uint`) target. */
  readonly visibleSurfaceReadbackTicketId?: number | undefined;
  /** Optional pre-tonemap HDR region snapshot copies into caller-owned `rgba16float` targets. */
  readonly snapshotCopies?: readonly KernelStandardSnapshotCopy[] | undefined;
  /** Optional extra GPU texture readbacks (e.g. offscreen RenderTarget readback tickets). */
  readonly extraReadbacks?: readonly KernelStandardExtraReadback[] | undefined;
  /** Optional external texture target (e.g., offscreen RenderTarget) instead of swapchain/headless transient. */
  readonly outputTextureId?: TextureOrTempId | undefined;
  /** Optional multi-render-target (MRT) color output textures (overrides `outputTextureId` when length >= 1). */
  readonly outputTextureIds?: readonly TextureOrTempId[] | undefined;
  /** Explicit formats matching `outputTextureIds` or `outputTextureId` when rendering directly to targets. */
  readonly outputTextureFormats?: readonly GPUTextureFormat[] | undefined;
  /** Optional target array layer (e.g., cubemap face `0..5`) when rendering directly to a layered color target. */
  readonly outputColorLayer?: number | undefined;
  /** Optional target mip level when rendering directly into a mipmapped color target. */
  readonly outputColorMipLevel?: number | undefined;
  /** Optional persistent external depth texture (e.g., `RenderTarget.depthTexture` or partial-clear depth). */
  readonly outputDepthTextureId?: TextureOrTempId | undefined;
  /** Optional external texture IDs whose GPU mip chains are generated immediately after rendering this frame. */
  readonly postMipGenTextureIds?: readonly TextureId[] | undefined;
  /** Optional planar reflection captures whose mip chains are prefiltered via 13-tap Gaussian/tent downsample. */
  readonly postPrefilterMipGens?:
    | readonly {
        readonly textureId: TextureId;
        readonly mipLevelCount: number;
        readonly format?: GPUTextureFormat | undefined;
      }[]
    | undefined;
  /** Optional same-frame planar reflection capture sub-passes executed before the main scene pass. */
  readonly planarCaptures?: readonly KernelStandardPlanarCaptureInput[] | undefined;
  /**
   * Revision counter advancing whenever shadow-casting geometry/transforms/skins change.
   * When unchanged along with shadow light parameters, the cached shadow atlas is reused without re-rasterizing.
   */
  readonly shadowCastersRevision?: number | undefined;
  /** When true, reuse the cached shadow atlas without re-rasterizing even if transforms/revisions changed (e.g., `shadowMap.autoUpdate = false`). */
  readonly skipShadowRender?: boolean | undefined;
  /** Optional scene-wide override shader mode ('normal' | 'depth') or custom shader key. */
  readonly overrideMode?: 'normal' | 'depth' | undefined;
  /** When true, runs an optional 4-attachment MRT G-Buffer pass exposing normal, diffuseColor, metalness/roughness to post features. */
  readonly mrtGBuffer?: boolean | undefined;
  /** When true, executes the packed Deferred GBuffer (`fs_gbuffer`) + Deferred Lighting (`fs_standard_deferred`) pipeline. */
  readonly deferredPath?: boolean | undefined;
  /** Optional deferred screen-space ambient occlusion parameters (runs SSAO or GTAO before deferred lighting). */
  readonly deferredAo?: KernelScreenAoInput | undefined;
  /** Optional deferred screen-space reflection parameters (runs HZB `ssr-trace` -> `ssr-temporal` -> `ssr-reflection-mip` -> `ssr-compose`). */
  readonly deferredSsr?:
    | {
        readonly enabled: boolean;
        readonly maxDistance?: number | undefined;
        readonly thickness?: number | undefined;
        readonly maxRoughness?: number | undefined;
        readonly resolutionScale?: number | undefined;
      }
    | undefined;
  /** Geometry submission lane for deferred GBuffer (`'direct'` emits `drawIndexed`; default `'automatic'` emits `drawIndexedIndirect`). */
  readonly geometryLane?: 'automatic' | 'direct' | undefined;
  /**
   * When true on compute+indirect capable devices (with `geometryLane !== 'direct'` and 1x depth),
   * enables two-phase Reverse-Z HZB GPU occlusion + frustum culling on opaque/G-Buffer passes.
   * Cleanly falls back to single-pass direct rendering on WebGL2 or compute-less backends.
   */
  readonly occlusionCulling?: boolean | undefined;
  /** Optional deferred visible-surface (rgba32uint + temporal rgba16float) payload. */
  readonly visibleSurface?: KernelVisibleSurfaceData | undefined;
  /** When true on deferred `deferredPath`, allocates the 24 B/px compact 4-target Default GBuffer (`gbuffer-a..d`, 4x `r32uint` + `deferred-scene-color`). */
  readonly compactGbuffer?: boolean | undefined;
  /** When true alongside `compactGbuffer`, retains auxiliary context/receiver targets for explicit 32-bit lighting channels. */
  readonly compactGbufferChannels?: boolean | undefined;
  /** Opt-in GPU-Driven Cluster LOD cut selection, compaction, and paired indirect draw submission. */
  readonly clusterLod?:
    | boolean
    | import('./cluster-lod/cluster-lod-types.js').ClusterLodFrameOptions
    | undefined;
  /** Emits per-emitted-triangle Cluster LOD debug metadata & auxiliary vis-id raster pass (`0` cost when false). */
  readonly clusterLodDebug?: boolean | undefined;
  /** Emits full-scene per-pixel `[objectId, pathCode]` routing raster pass (`0` cost when false/omitted). */
  readonly geometryRoutingDebug?: boolean | undefined;
  /** Optional readback ticket ID for the on-demand `geometry-routing-id` (`rg32uint`) target. */
  readonly geometryRoutingReadbackTicketId?: number | undefined;
  /** Opt-in WebGPU two-level Virtual Shadow Map with a shared dirty-page cache, exclusive with directional CSM (`0` cost when false/omitted). */
  readonly virtualShadowMap?:
    | boolean
    | import('./virtual-shadow-map/vsm-types.js').VirtualShadowMapOptions
    | undefined;
  /** Opt-in Visibility Buffer rasterization, material binning, and compute Compact GBuffer shading. */
  readonly visibilityBuffer?: boolean | undefined;
  /** Optional compute shading mode (`'surface'` default or `'fixed-value'` deterministic binning verification). */
  readonly visibilityBufferShadeMode?:
    | import('./visibility-buffer/vb-types.js').VisibilityBufferShadeMode
    | undefined;
  /** Optional diagnostic override forcing manual-index (`vertex_index / 3u`) visibility rasterization even when `primitive-index` is available. */
  readonly visibilityForceManualIndexRaster?: boolean | undefined;
  readonly visibilityMultiView?: boolean | undefined;
  /** Optional verification readback ticket IDs for `visibility-hit`, `visibility-mask`, and `gbuffer-a..d`. */
  readonly visibilityHitReadbackTicketId?: number | undefined;
  readonly visibilityMaskReadbackTicketId?: number | undefined;
  readonly visibilityGbufferReadbackTickets?: readonly [number, number, number, number] | undefined;
  /** When true, applies the projected directional shadow receiver (5x5 Gather PCF + overblur squaring). */
  readonly projectedDirectionalShadow?: boolean | undefined;
  /** When true (and GPU exposes rayQuery + scene TLAS), traces primary directional shadow via HWRT compute passes. */
  readonly hwrtDirectionalShadow?: boolean | undefined;
  /** Optional forward screen-space shadow projection configuration (depth prepass + screen mask + `fs_forward_sun_shadow`). */
  readonly forwardScreenShadow?:
    | {
        readonly enabled: boolean;
        readonly ambientOcclusion?: boolean | undefined;
        readonly aoRadius?: number | undefined;
        readonly aoBias?: number | undefined;
        readonly aoIntensity?: number | undefined;
        readonly aoStrength?: number | undefined;
        readonly gatherSpot?: boolean | undefined;
        readonly viewFade?: boolean | undefined;
        readonly pointShadowsPublished?: boolean | undefined;
        readonly lightEntities?: readonly (number | undefined)[] | undefined;
      }
    | undefined;
  /** Normal encoding written to the G-Buffer normal target (`'view'` default, `'view-packed'` `[0..1]`, or `'world'`). */
  readonly gbufferNormalMode?: 'view' | 'view-packed' | 'world' | undefined;
  /** Optional scene-domain render resolution scale in `[0.5, 1.0]` for temporal upscaling (TemporalUpscaler). */
  readonly renderScale?: number | undefined;
  readonly fixedSceneScale?: boolean | undefined;
  /** Optional custom 3D mesh draws (e.g., ShaderMaterial) executed in the opaque pass. */
  readonly customOpaqueDraws?: readonly KernelStandardCustomDraw[] | undefined;
  /** Optional custom 3D mesh draws (e.g., ShaderMaterial) executed in the transparent pass. */
  readonly customTransparentDraws?: readonly KernelStandardCustomDraw[] | undefined;
  /** Optional custom 3D mesh draws executed in the shadow depth pass per cascade. */
  readonly customShadowDraws?: readonly KernelStandardCustomShadowDraw[] | undefined;
  /** When true, copies/resolves the opaque scene depth into a readable `depth32float` snapshot before transparent draws. */
  readonly needOpaqueDepthSnapshot?: boolean | undefined;
  /** When true, copies the opaque scene color buffer into a readable snapshot before transparent draws. */
  readonly needOpaqueColorSnapshot?: boolean | undefined;
  /** When true, executes single-layer-medium paired MSAA resolve passes when MSAA is active. */
  readonly hasSingleLayerMedium?: boolean | undefined;
  /** When true, emits a dedicated `water-slw-inner-color` raster pass (queue 2550) sharing main depth. */
  readonly hasWaterSlw?: boolean | undefined;
  /** When true, the camera is submerged beneath a Single-Layer Water surface; transparents render before Water SLW. */
  readonly waterUnderwater?: boolean | undefined;
  /** Near plane overlaps the water wave envelope, independently of camera submersion. */
  readonly waterPossiblyIntersecting?: boolean | undefined;
  /** Active 3D froxel volumetric fog maximum distance (> 0 enables inline 3D sampling on SLW/transparents/OIT). */
  readonly volumetricFogMaxDist?: number | undefined;
  /** Maximum local lights admitted into the clustered lighting grid (defaults to 1024). */
  readonly maxLocalLights?: number | undefined;
  /** Optional clustered lighting froxel grid dimensions (defaults to 16x9x24). */
  readonly clusterGrid?: { readonly x: number; readonly y: number; readonly z: number } | undefined;
  /** Optional per-frame override for Forward scene HDR format (`'rg11b10ufloat'` vs `'rgba16float'`). */
  readonly sceneHdrFormat?: 'rgba16float' | 'rg11b10ufloat' | undefined;
  /** Optional Forward inline-history SSR configuration (single-sample depth prepass + HZB + ping-pong history). */
  readonly forwardInlineSsr?:
    | {
        readonly enabled: boolean;
        readonly maxDistance: number;
        readonly thickness: number;
        readonly maxRoughness: number;
        readonly historyVersion?: number | undefined;
      }
    | undefined;
  /** SSAO evaluation scale relative to the internal scene. Visibility is resolved at scene size. */
  readonly forwardSsaoScale?: number | undefined;
  /** Optional Forward pre-opaque screen-space AO configuration (`ssao` or `gtao`). */
  readonly forwardFullDepthSsao?:
    | (KernelScreenAoInput & {
        readonly radius: number;
        readonly bias: number;
        readonly intensity: number;
      })
    | undefined;
  /** Explicit override for the fused Forward screen pass route (`'auto'` picks Route A vs Route B). */
  readonly forwardScreenRoute?: 'auto' | 'none' | 'route-a' | 'route-b' | undefined;
  /** True when opaque draws include `Material.fog === false` meshes requiring `main` -> fog -> `main-unfogged` split. */
  readonly unfoggedOpaque?: boolean | undefined;
  /** Enable real ECS PBR Weighted Blended OIT (`standard-oit-accumulate` + `standard-oit-composite`). */
  readonly oitEnabled?: boolean | undefined;
  /** Optional negative surface texture mip bias (e.g. TemporalUpscaler DRS `-log2(1/renderScale)`). */
  readonly surfaceMipBias?: number | undefined;
  /** Override UNORM8 display dither (`true` default). */
  readonly outputDither?: boolean | undefined;
  /** Override Standard Output contract (`'standard-output-v2'` default). */
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  /** Override premultiplied alpha display encoding. */
  readonly premultipliedAlpha?: boolean | undefined;
  /** Arbitrary user payload forwarded into installed `KernelRenderFeature` callbacks. */
  readonly userData?: unknown;
}

/**
 * Frame input for callers that already authored & committed `FXK1 SceneDelta` directly into the
 * `RenderKernel` (e.g., `ThreeDirectSceneSink`), eliminating redundant object diffing.
 */
export interface KernelStandardExternalSceneFrameInput
  extends Omit<KernelStandardFrameInput, 'objects'> {
  readonly hasTransparent: boolean;
  readonly skinnedObjectCount?: number | undefined;
  /** Required only when `kernel.supportsScene4Bgl` is false (WebGL2 uniform fallback). */
  readonly fallbackDraws?: readonly KernelUniformFallbackDraw[] | undefined;
}

/**
 * Frame input for multi-frontend composite frames where one or more `KernelSceneSource`s
 * (e.g. Native ECS + Three.js Direct) have already committed their partitioned `FXK1 SceneDelta`s
 * into the shared `KernelStandardSceneRenderer`.
 */
export interface KernelStandardCompositeFrameInput
  extends Omit<KernelStandardFrameInput, 'objects'> {
  readonly hasTransparent?: boolean | undefined;
  readonly skinnedObjectCount?: number | undefined;
  readonly fallbackDraws?: readonly KernelUniformFallbackDraw[] | undefined;
}

/**
 * Incremental frame delta input when the caller (e.g. ForgeAX ECS change-detection queries)
 * already knows exactly which entities spawned, despawned, changed metadata, or moved.
 */
export interface KernelStandardIncrementalFrameInput
  extends Omit<KernelStandardFrameInput, 'objects'> {
  /** Newly spawned or metadata-changed entities (mesh/material/visibility/flags). */
  readonly upserts?: readonly KernelStandardRenderObjectInput[] | undefined;
  /** Entity IDs despawned or removed since the previous frame. */
  readonly removedEntityIds?: readonly number[] | undefined;
  /** Entity IDs whose 4x4 world matrix changed (`dirtyTransformCount` entries). */
  readonly dirtyTransformEntityIds?: ArrayLike<number> | undefined;
  /** Packed column-major 4x4 matrices (`dirtyTransformCount * 16` floats). */
  readonly dirtyTransformMatrices?: Float32Array | undefined;
  readonly dirtyTransformCount?: number | undefined;
}

export interface KernelStandardWitnessFrameResult {
  readonly receipt: import('./kernel-interfaces.js').FrameSubmitReceipt;
  readonly image: import('./kernel-interfaces.js').KernelReadbackResult;
}

export interface KernelStandardRendererOptions {
  readonly shadowMapSize?: number | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** When true, final output writes to a transient readback-capable texture rather than swapchain. */
  readonly headless?: boolean | undefined;
  readonly defaultClearColor?: readonly [number, number, number, number] | undefined;
  readonly defaultAmbientColor?: readonly [number, number, number] | undefined;
  /** Alpha convention for `setUiOverlayRgba` pixels (`'premultiplied'` default; `'straight'` for Blitz/ECS RGBA). */
  readonly uiOverlayAlphaMode?: 'premultiplied' | 'straight' | undefined;
  /** When true, retains CPU asset inputs for lossless `recover()` replay after GPU device loss. */
  readonly retainForRecovery?: boolean | undefined;
  /** Optional WGSL override for the `forgeax_pbr::specular_aa` module in built-in PBR/G-Buffer shaders. */
  readonly specularAaWgsl?: string | undefined;
  /** Optional WGSL override for `environmentMultiScattering` in built-in PBR shaders. */
  readonly environmentMultiScatteringWgsl?: string | undefined;
  /** Controls whether the Forward opaque path runs a `vs_position_only` depth prepass (default `true`). */
  readonly forwardPositionOnlyDepth?: boolean | undefined;
  /** Maximum byte budget for the optional persistent static shadow depth atlas (defaults to 64 MiB). */
  readonly staticShadowBudgetBytes?: number | undefined;
}

export interface KernelStandardSceneStats {
  readonly localExposure?: import('./local-exposure.js').LocalExposureStatus;
  readonly supportsScene4Bgl: boolean;
  readonly graphCompilations: number;
  readonly graphCacheHits: number;
  readonly installedFeatureCount: number;
  readonly objectCount: number;
  readonly meshCount: number;
  readonly materialCount: number;
  readonly textureCount: number;
  readonly samplerCount: number;
  readonly customShaderCount?: number;
  readonly framesSubmitted: number;
  readonly sceneRevision: number;
  readonly shadowCacheHits: number;
  readonly shadowCacheMisses: number;
  readonly shadowStaticLayerHits?: number;
  readonly shadowStaticLayerRebuilds?: number;
  readonly shadowSkippedSlots?: number;
  readonly lastDirtyTransformCount: number;
  readonly lastUpsertCount: number;
  readonly lastRemoveCount: number;
}

export type UniformPbrVariantKind =
  | 'opaque'
  | 'transparent'
  | 'instanced'
  | 'opaque-skinned'
  | 'opaque-single-matrix'
  | 'transparent-skinned'
  | 'line-list'
  | 'line-strip'
  | 'points'
  | 'forward-screen'
  | 'forward-screen-skinned'
  | 'forward-screen-instanced';

export type UniformPbrOitVariantKind =
  | 'oit'
  | 'oit-premul'
  | 'skinned-oit'
  | 'instanced-oit'
  | 'unlit-oit';

/** Serializable part of a Standard parent. Draws never carry its device programs. */
export interface StandardMaterialLayout {
  readonly textureMask: number;
  readonly boundTextureMask: number;
}

/** Resolved draw item used on the WebGL2 / GLES uniform-buffer fallback path (when `supportsScene4Bgl == false`). */
export interface KernelUniformFallbackDraw {
  readonly uniformLayers?: import('./uniform-material-layers.js').UniformMaterialLayers | undefined;
  readonly uniformUvStream?:
    | import('./kernel-interfaces.js').KernelMeshVertexStreamDesc
    | undefined;
  readonly specularAa?: boolean | undefined;
  readonly mobileBrdf?: boolean | undefined;
  readonly uniformStandardOnly?: boolean | undefined;
  readonly standardLayout?: StandardMaterialLayout | undefined;
  readonly layerMask?: number | undefined;
  readonly lightingChannels?: number | undefined;
  readonly entityOrder?: number | undefined;
  readonly meshId: MeshId;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly firstIndex: number;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly transparent: boolean;
  readonly additive?: boolean | undefined;
  readonly blendMode?: KernelStandardMaterialInput['blendMode'];
  readonly premultipliedAlpha?: boolean | undefined;
  readonly mirroredFrontFace?: boolean | undefined;
  readonly masked?: boolean | undefined;
  readonly alphaCutoff?: number | undefined;
  readonly doubleSided?: boolean | undefined;
  readonly cullMode?: 'back' | 'front' | 'none' | undefined;
  readonly depthWrite?: boolean | undefined;
  readonly depthTest?: boolean | undefined;
  readonly depthCompare?: GPUCompareFunction | undefined;
  readonly depthBias?: number | undefined;
  readonly depthBiasSlopeScale?: number | undefined;
  readonly depthBiasClamp?: number | undefined;
  readonly depthBiasShaderId?: ShaderProgramId | undefined;
  readonly customSurface?: KernelUniformFallbackSurfaceSpec | undefined;
  readonly customParams?: Float32Array | undefined;
  readonly customBindingTexIds?: readonly (TextureId | undefined)[] | undefined;
  readonly unlit?: boolean | undefined;
  readonly fog?: boolean | undefined;
  readonly toneMapped?: boolean | undefined;
  readonly vertexColors?: boolean | undefined;
  /** When true alongside `vertexColors`, read linear RGBA colors from inline 1-slot interleaved `tangent.w > 1.5` instead of a split vertex stream at slot 1. */
  readonly interleavedVertexColors?: boolean | undefined;
  readonly flatShading?: boolean | undefined;
  /** When false, backfaces preserve authored/transferred vertex normals (e.g. bent canopy foliage normals). Defaults to true. */
  readonly twoSidedNormalFlip?: boolean | undefined;
  readonly flipYBaseColor?: boolean | undefined;
  readonly primitiveTopology?: KernelPrimitiveTopology | undefined;
  readonly baseColor: readonly [number, number, number, number];
  readonly tint?: readonly [number, number, number, number] | undefined;
  readonly emissive: readonly [number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly normalScale?: number | undefined;
  readonly normalScaleY?: number | undefined;
  readonly specularIntensity?: number | undefined;
  readonly specularColor?: readonly [number, number, number] | undefined;
  readonly bumpScale?: number | undefined;
  readonly hasBumpMap?: boolean | undefined;
  readonly hasAlphaTexture?: boolean | undefined;
  readonly alphaTextureChannel?: number | undefined;
  readonly occlusionStrength?: number | undefined;
  readonly envMapIntensity?: number | undefined;
  readonly uvTransform?: readonly [number, number, number, number, number, number] | undefined;
  readonly worldMatrix: Float32Array;
  readonly castShadow?: boolean | undefined;
  readonly receiveShadow?: boolean | undefined;
  readonly baseColorTexId: TextureId | undefined;
  readonly normalTexId?: TextureId | undefined;
  readonly metallicRoughnessTexId?: TextureId | undefined;
  readonly emissiveTexId?: TextureId | undefined;
  readonly occlusionTexId?: TextureId | undefined;
  readonly samplerId?: SamplerId | undefined;
  readonly skinned?: boolean | undefined;
  readonly skinJoints?: Float32Array | undefined;
  /** Retained draws must observe vertex replacement, external overrides and palette changes. */
  readonly skinMesh?:
    | {
        readonly singleJointMax?: number | undefined;
        readonly hasExternalVb?: boolean | undefined;
        readonly vertexStrideBytes?: number | undefined;
      }
    | undefined;
  readonly skinPalette?: { readonly linearJointCount?: number | undefined } | undefined;
  readonly skinInLocalSpace?: boolean | undefined;
  readonly transmission?: number | undefined;
  readonly decal?: boolean | undefined;
  readonly alphaToCoverage?: boolean | undefined;
  readonly oitEligible?: boolean | undefined;
  readonly oitPremultiplied?: boolean | undefined;
  readonly alphaHash?: boolean | undefined;
  readonly clearcoat?: number | undefined;
  readonly clearcoatRoughness?: number | undefined;
  readonly sheen?: number | undefined;
  readonly sheenColor?: readonly [number, number, number] | undefined;
  readonly sheenRoughness?: number | undefined;
  readonly ior?: number | undefined;
  readonly anisotropy?: number | undefined;
  readonly anisotropyRotation?: number | undefined;
  readonly iridescence?: number | undefined;
  readonly iridescenceIor?: number | undefined;
  readonly iridescenceThicknessMin?: number | undefined;
  readonly iridescenceThicknessMax?: number | undefined;
  readonly clothWeight?: number | undefined;
  readonly shadingModel?: KernelShadingModel | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly clippingPlanes?: readonly (readonly [number, number, number, number])[] | undefined;
  readonly clippingIntersection?: boolean | undefined;
}

/** Unknown material values keep the shared, fully dynamic response. */
export type UniformShading = Partial<
  Pick<
    KernelUniformFallbackDraw,
    'specularAa' | 'mobileBrdf' | 'uniformLayers' | 'metallic' | 'skinMesh'
  >
>;

/** Per-frame context passed to every built-in pass and installed `KernelRenderFeature`. */
export interface KernelVisibleTranslucencyCounts {
  /** Frustum-visible standard transparent rows (non-SLW). */
  readonly standardTransparentCount: number;
  /** Frustum-visible Single-Layer Water rows (`queue === 2550`). */
  readonly waterSlwCount: number;
  /** Custom transparent draws submitted outside scene rows (`input.customTransparentDraws`). */
  readonly customTransparentCount: number;
  /** True when standard transparent visibility cannot be bounded to zero (external/unbounded). */
  readonly standardTransparentConservative?: boolean | undefined;
  /** True when SLW visibility cannot be bounded to zero (external/unbounded). */
  readonly waterSlwConservative?: boolean | undefined;
}

/**
 * `ShouldRenderTranslucency` per-view predicate: returns `false` only when single-pass
 * visibility proves zero standard transparent rows AND zero `customTransparentDraws`.
 */
export function shouldRenderStandardTransparentPass(
  frame: Pick<
    KernelStandardPipelineFrame,
    'hasTransparent' | 'visibleTranslucencyCounts' | 'customTransparentDraws'
  >,
): boolean {
  const customLen = frame.customTransparentDraws?.length ?? 0;
  if (customLen > 0) return true;
  if (!frame.hasTransparent) return false;
  const counts = frame.visibleTranslucencyCounts;
  if (counts === undefined) return true;
  if (counts.standardTransparentConservative === true) return true;
  return counts.standardTransparentCount > 0 || counts.customTransparentCount > 0;
}

/**
 * OIT pass predicate: gates weighted-blended OIT accumulate+composite together so
 * empty standard transparent frames skip both passes without leaving orphaned clears.
 */
export function shouldRenderStandardOitPass(
  frame: Pick<KernelStandardPipelineFrame, 'hasTransparent' | 'visibleTranslucencyCounts'>,
): boolean {
  if (!frame.hasTransparent) return false;
  const counts = frame.visibleTranslucencyCounts;
  if (counts === undefined) return true;
  if (counts.standardTransparentConservative === true) return true;
  return counts.standardTransparentCount > 0;
}

/**
 * `ShouldRenderSingleLayerWater` predicate: kept strictly separate from standard
 * translucency so empty standard transparent never skips SLW and SLW-only scenes never skip SLW.
 */
export function shouldRenderWaterSlwPass(
  frame: Pick<KernelStandardPipelineFrame, 'visibleTranslucencyCounts'>,
  topologyHasWaterSlw: boolean,
): boolean {
  if (!topologyHasWaterSlw) return false;
  const counts = frame.visibleTranslucencyCounts;
  if (counts === undefined) return true;
  if (counts.waterSlwConservative === true) return true;
  return counts.waterSlwCount > 0;
}

export interface KernelStandardPipelineFrame {
  readonly width: number;
  readonly height: number;
  readonly camera: KernelStandardCameraInput;
  readonly skybox: KernelStandardSkyboxInput | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly clearColor: readonly [number, number, number, number];
  readonly viewUniformOffset: number;
  readonly viewUniformLength: number;
  readonly unjitteredViewUniformOffset?: number | undefined;
  readonly unjitteredViewUniformLength?: number | undefined;
  readonly mainCullId: CullId;
  readonly shadowCullIds: readonly CullId[];
  readonly cascadeCount: number;
  readonly shadowMapSize: number;
  readonly shadowAtlasCols: number;
  readonly shadowAtlasRows: number;
  readonly shadowTileDim: number;
  readonly dirCascadeCount?: number | undefined;
  readonly pointShadows?: readonly KernelStandardPointShadowState[] | undefined;
  readonly spotShadowSlots?:
    | readonly {
        readonly lightIndex: number;
        readonly slot: number;
        readonly volumetricShadowEntity?: number | undefined;
      }[]
    | undefined;
  readonly hasShadowLight: boolean;
  /** True when the shadow depth pass must re-rasterize this frame; false when reusing the cached shadow atlas. */
  readonly renderShadowPass: boolean;
  /** Bitmask of shadow atlas slots that require rasterization this frame (`0` = full cache hit). */
  readonly shadowDirtySlotMask?: number | undefined;
  /** Bitmask of shadow atlas slots whose static shadow layer must re-rasterize this frame. */
  readonly shadowStaticDirtySlotMask?: number | undefined;
  /** True when split static/dynamic shadow caching is active this frame. */
  readonly shadowUseStaticLayer?: boolean | undefined;
  /** True when all active shadow slots are dirty (`loadOp: 'clear'` fast path). */
  readonly shadowClearFullAtlas?: boolean | undefined;
  /** True when all active static shadow slots are dirty (`loadOp: 'clear'` fast path). */
  readonly shadowClearFullStaticAtlas?: boolean | undefined;
  /** Persistent shadow depth texture ID bound across cached and fresh shadow passes. */
  readonly cachedShadowTextureId: TextureId | undefined;
  /** Persistent static shadow depth texture ID when split static/dynamic caching is active. */
  readonly cachedStaticShadowTextureId?: TextureId | undefined;
  /** Persistent single-tile primary directional shadow depth texture ID (tiled atlas tile 0). */
  readonly cachedPrimaryShadowTextureId: TextureId | undefined;
  /** Persistent dummy r8unorm color target matched to `cachedPrimaryShadowTextureId`. */
  readonly cachedPrimaryShadowDummyTextureId?: TextureId | undefined;
  /** Persistent Reverse-Z CSM `depth32float` `2d-array` texture ID (`layers = max(2, cascadeCount)`). */
  readonly csmShadowTextureId?: TextureId | undefined;
  /** Persistent Reverse-Z Spot `depth32float` `2d-array` texture ID (`layers = max(2, spotCount)`). */
  readonly spotShadowTextureId?: TextureId | undefined;
  /** Persistent lazy Reverse-Z Point `depth32float` `cube-array` texture ID (`layers = 24`, gated on `supportsCubeArrayDepth`). */
  readonly pointShadowTextureId?: TextureId | undefined;
  readonly csmArrayLayers?: number | undefined;
  readonly spotArrayLayers?: number | undefined;
  readonly pointCubeArrayLayers?: number | undefined;
  readonly csmShadowTileDim?: number | undefined;
  readonly spotShadowTileDim?: number | undefined;
  readonly pointShadowTileDim?: number | undefined;
  readonly csmDirtyLayerMask?: number | undefined;
  readonly spotDirtyLayerMask?: number | undefined;
  readonly pointDirtyLayerMask?: number | undefined;
  readonly csmShadowVps?: readonly Float32Array[] | undefined;
  readonly spotShadowVps?: readonly Float32Array[] | undefined;
  readonly pointShadowVps?: readonly Float32Array[] | undefined;
  readonly csmShadowCullIds?: readonly CullId[] | undefined;
  readonly spotShadowCullIds?: readonly CullId[] | undefined;
  readonly pointShadowCullIds?: readonly CullId[] | undefined;
  readonly csmShadowViewUboBytes?: readonly Uint8Array[] | undefined;
  readonly spotShadowViewUboBytes?: readonly Uint8Array[] | undefined;
  readonly pointShadowViewUboBytes?: readonly Uint8Array[] | undefined;
  readonly cascadeSplits?: Float32Array | undefined;
  /** Uploaded Heitz 64x64 `rgba16float` LTC Lambert LUT texture ID. */
  readonly ltcLambertTextureId?: TextureId | undefined;
  /** Uploaded Heitz 64x64 `rgba16float` LTC GGX LUT texture ID. */
  readonly ltcGgxTextureId?: TextureId | undefined;
  /** Active inline planar reflection texture ID (`0` when unbound). */
  readonly planarReflectionTextureId?: TextureId | 0 | undefined;
  /** Active inline planar reflection 112-byte uniform buffer ID (`0` when unbound). */
  readonly planarReflectionUniformBufferId?: BufferId | 0 | undefined;
  readonly planarDepthPrefilterShader?: ShaderProgramId | 0 | undefined;
  readonly planarDepthPrefilterUboBytes?: Uint8Array | undefined;
  readonly defaultSpotShadowTextureId?: TextureId | undefined;
  readonly defaultPlanarReflectionTextureId?: TextureId | undefined;
  readonly defaultPlanarReflectionUniformBufferId?: BufferId | undefined;
  /** Static neutral 256-byte `[1, 0, 0.18, 0]` `StandardOutputCandidate` UBO used when AE is inactive. */
  readonly neutralAutoExposureCandidateBuf?: BufferId | undefined;
  readonly supportsCubeArrayDepth?: boolean | undefined;
  readonly float16Filterable?: boolean | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  /** Resolved fused Forward screen pass route for this frame. */
  readonly forwardScreenRoute?: 'none' | 'route-a' | 'route-b' | undefined;
  /** True when external `addOpaqueFogPasses` owns opaque fog this frame. */
  readonly externalOpaqueFog?: boolean | undefined;
  /** True when Forward opaque draws split into `main` -> fog -> `main-unfogged`. */
  readonly unfoggedOpaque?: boolean | undefined;
  /** Active negative texture mip bias (`ViewUniform.view_flags.z`, WebGL2 `shadow_pcss_params.w`). */
  readonly surfaceMipBias?: number | undefined;
  /** Active Weighted Blended OIT state for this frame. */
  readonly oitEnabled?: boolean | undefined;
  readonly hasOitDraws?: boolean | undefined;
  readonly oitFallbackDraws?: readonly KernelUniformFallbackDraw[] | undefined;
  readonly sortedTransparentFallbackDraws?: readonly KernelUniformFallbackDraw[] | undefined;
  /** Persistent readable opaque scene depth snapshot bound to transparent materials sampling viewport depth. */
  readonly cachedOpaqueDepthTextureId: TextureId | undefined;
  /** Persistent readable opaque scene color snapshot bound to transparent materials sampling viewport color. */
  readonly cachedOpaqueColorTextureId: TextureId | undefined;
  /** Persistent labeled single-sample scene depth (`standard-scene-depth`) when depth-velocity temporal routing is active. */
  readonly cachedSceneDepthTextureId?: TextureId | undefined;
  /** Persistent non-aliased temporal scene-data target (`standard-scene-temporal`) for deferred + TAA/TemporalUpscaler. */
  readonly deferredSceneDataTextureId?: TextureId | undefined;
  /** Persistent labeled deferred visible-surface (`visible-surface`, rgba32uint) target. */
  readonly deferredVisibleSurfaceTextureId?: TextureId | undefined;
  /** Persistent labeled barrel-distortion output (`standard-barrel-distortion`) target. */
  readonly barrelDistortionTextureId?: TextureId | undefined;
  /** Whether temporal anti-aliasing (TAA/TemporalUpscaler) is active for this frame. */
  readonly temporalActive?: boolean | undefined;
  /** Monotonic per-frame counter for temporal kernel rotation when `temporalActive` is true. */
  readonly temporalFrameIndex?: number | undefined;
  readonly hasTransparent: boolean;
  /**
   * Per-view visible translucency counts separated into standard transparent vs Single-Layer Water
   * (`queue === 2550`), emitted by the single culling/draw-list pass.
   */
  readonly visibleTranslucencyCounts?: KernelVisibleTranslucencyCounts | undefined;
  readonly skinnedObjectCount: number;
  readonly supportsScene4Bgl: boolean;
  /** True when the main Forward opaque pass loads a prepass-primed depth buffer (`DRAW_FLAG_SEEDED_DEPTH`). */
  readonly seededDepth?: boolean | undefined;
  readonly independentSkinDepth?: boolean | undefined;
  /** True when the prepass that primed `mainDepth` executed 4-BGL alpha-mask/clipping discard (safe for EZPMM non-discard BasePass override). */
  readonly seededMaskedPrepass?: boolean | undefined;
  /** True when any registered standard material uses `alphaToCoverage: true` (disables EZPMM non-discard override). */
  readonly hasAlphaToCoverage?: boolean | undefined;
  readonly postSampler: SamplerId;
  readonly defaultMaterialSampler: SamplerId;
  readonly defaultShadowSampler: SamplerId;
  readonly uniformPerPixelSun?: boolean | undefined;
  /** True only when the packed VP and cube mode prove the common perspective IBL path. */
  readonly uniformPrefilteredPerspective?: boolean | undefined;
  /** Only the owner of the packed scene uniform can prove direct encoding is disabled. */
  readonly uniformSceneColorOnly?: boolean | undefined;
  readonly uniformShadowGatherSampler?: SamplerId | undefined;
  readonly shaders: {
    readonly shadow: ShaderProgramId;
    readonly shadowMasked: ShaderProgramId;
    readonly skinnedShadow: ShaderProgramId;
    readonly skinnedShadowOpaque?: ShaderProgramId | undefined;
    readonly shadowReflected?: ShaderProgramId | undefined;
    readonly shadowMaskedReflected?: ShaderProgramId | undefined;
    readonly skinnedShadowReflected?: ShaderProgramId | undefined;
    readonly skinnedShadowOpaqueReflected?: ShaderProgramId | undefined;
    readonly depthPrepass: ShaderProgramId;
    readonly depthPrepassSkinned: ShaderProgramId;
    readonly depthPositionOnly: ShaderProgramId;
    readonly depthPrepassMasked: ShaderProgramId;
    readonly depthPrepassMaskedSkinned: ShaderProgramId;
    readonly forwardScreenShadowReceiver: ShaderProgramId;
    readonly forwardShadowDirR8: ShaderProgramId;
    readonly forwardShadowDirRgba: ShaderProgramId;
    readonly fallbackShadowDepth: ShaderProgramId;
    readonly fallbackShadowDepthInstanced: ShaderProgramId;
    readonly fallbackShadowDepthSkinned: ShaderProgramId;
    readonly fallbackShadowSingleWeight?: ShaderProgramId | undefined;
    readonly fallbackShadowMaskedSingleWeight?: ShaderProgramId | undefined;
    readonly fallbackPrepassSingleWeight?: ShaderProgramId | undefined;
    readonly fallbackPrepassMaskedSingleWeight?: ShaderProgramId | undefined;
    readonly fallbackShadowDepthMasked?: ShaderProgramId | undefined;
    readonly fallbackShadowDepthMaskedSkinned?: ShaderProgramId | undefined;
    readonly fallbackDepthPrepass: ShaderProgramId;
    readonly fallbackDepthPrepassInstanced: ShaderProgramId;
    readonly fallbackDepthPrepassSkinned: ShaderProgramId;
    readonly fallbackDepthPrepassMasked?: ShaderProgramId | undefined;
    readonly fallbackDepthPrepassMaskedSkinned?: ShaderProgramId | undefined;
    readonly contactShadowMask: ShaderProgramId;
    readonly hwrtDirShadowTrace: ShaderProgramId;
    readonly hwrtDirShadowFilter: ShaderProgramId;
    readonly uniformPbrOpaque: ShaderProgramId;
    readonly uniformPbrInstanced: ShaderProgramId;
    readonly uniformPbrTransparent: ShaderProgramId;
    readonly uniformPbrOpaqueSkinned: ShaderProgramId;
    readonly uniformPbrTransparentSkinned: ShaderProgramId;
    readonly uniformPbrLineList: ShaderProgramId;
    readonly uniformPbrLineStrip: ShaderProgramId;
    readonly uniformPbrPoints: ShaderProgramId;
    readonly uniformPbrForwardScreen?: ShaderProgramId | undefined;
    readonly uniformPbrForwardScreenSkinned?: ShaderProgramId | undefined;
    readonly uniformPbrForwardScreenInstanced?: ShaderProgramId | undefined;
    readonly uniformPbrOit?: ShaderProgramId | undefined;
    readonly uniformPbrOitPremultiplied?: ShaderProgramId | undefined;
    readonly uniformPbrSkinnedOit?: ShaderProgramId | undefined;
    readonly uniformPbrInstancedOit?: ShaderProgramId | undefined;
    readonly uniformUnlitOit?: ShaderProgramId | undefined;
    readonly skybox: ShaderProgramId;
    readonly envBackground: ShaderProgramId;
    readonly envBackgroundCube: ShaderProgramId;
    readonly skyboxDepth?: ShaderProgramId | undefined;
    readonly envBackgroundDepth?: ShaderProgramId | undefined;
    readonly envBackgroundCubeDepth?: ShaderProgramId | undefined;
    readonly normalOverride: ShaderProgramId;
    readonly depthOverride: ShaderProgramId;
    readonly pbrForwardSunShadow: ShaderProgramId;
    readonly pbrForwardSunShadowSkinned?: ShaderProgramId | undefined;
    readonly pbrForwardScreen?: ShaderProgramId | undefined;
    readonly pbrForwardScreenSkinned?: ShaderProgramId | undefined;
    readonly pbrForwardScreenOpaque?: ShaderProgramId | undefined;
    readonly pbrForwardScreenOpaqueSkinned?: ShaderProgramId | undefined;
    readonly pbrOit?: ShaderProgramId | undefined;
    readonly pbrOitPremultiplied?: ShaderProgramId | undefined;
    readonly skinnedPbrOit?: ShaderProgramId | undefined;
    readonly skinnedPbrOitPremultiplied?: ShaderProgramId | undefined;
    readonly oitComposite?: ShaderProgramId | undefined;
    readonly oitCompositeMsaa?: ShaderProgramId | undefined;
    readonly pbrForwardOpaque: ShaderProgramId;
    readonly pbrOpaque?: ShaderProgramId | undefined;
    readonly skinnedPbrOpaque?: ShaderProgramId | undefined;
    readonly sceneDataTemporal: ShaderProgramId;
    readonly sceneDataTemporalMsaa?: ShaderProgramId | undefined;
    readonly gbuffer: ShaderProgramId;
    readonly gbufferSkinned: ShaderProgramId;
    readonly gbufferCompact: ShaderProgramId;
    readonly gbufferCompactSkinned: ShaderProgramId;
    readonly gbufferDecal: ShaderProgramId;
    readonly gbufferDecalSkinned: ShaderProgramId;
    readonly gbufferCompactDecal: ShaderProgramId;
    readonly gbufferCompactDecalSkinned: ShaderProgramId;
    readonly deferredGbuffer: ShaderProgramId;
    readonly deferredGbufferSkinned: ShaderProgramId;
    readonly deferredGbufferUntextured: ShaderProgramId;
    readonly deferredGbufferUntexturedSkinned: ShaderProgramId;
    readonly deferredGbufferSss?: ShaderProgramId | undefined;
    readonly deferredGbufferSssSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferSssUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferSssUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferTemporal: ShaderProgramId;
    readonly deferredGbufferTemporalSkinned: ShaderProgramId;
    readonly deferredGbufferTemporalUntextured: ShaderProgramId;
    readonly deferredGbufferTemporalUntexturedSkinned: ShaderProgramId;
    readonly deferredGbufferTemporalSss?: ShaderProgramId | undefined;
    readonly deferredGbufferTemporalSssSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferTemporalSssUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferTemporalSssUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompact: ShaderProgramId;
    readonly deferredGbufferCompactSkinned: ShaderProgramId;
    readonly deferredGbufferCompactUntextured: ShaderProgramId;
    readonly deferredGbufferCompactUntexturedSkinned: ShaderProgramId;
    readonly deferredGbufferCompactSss?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactSssSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactSssUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactSssUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannels?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactTemporal?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactTemporalSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactTemporalUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactTemporalUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsTemporal?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsTemporalSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsTemporalUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferCompactChannelsTemporalUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurface?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceUntextured?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceUntexturedSkinned?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceOpaque?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceUntexturedOpaque?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceSkinnedOpaque?: ShaderProgramId | undefined;
    readonly deferredGbufferVisibleSurfaceUntexturedSkinnedOpaque?: ShaderProgramId | undefined;
    readonly deferredForwardOnlyGbufferCompact?: ShaderProgramId | undefined;
    readonly deferredForwardOnlyGbufferCompactSkinned?: ShaderProgramId | undefined;
    readonly deferredForwardOnlyGbufferFull?: ShaderProgramId | undefined;
    readonly deferredForwardOnlyGbufferFullSkinned?: ShaderProgramId | undefined;
    readonly deferredLightingVsm: ShaderProgramId;
    readonly deferredLightingVsmReflections: ShaderProgramId;
    readonly deferredLightingVsmSubsurface: ShaderProgramId;
    readonly deferredLightingVsmReflectionsSubsurface: ShaderProgramId;
    readonly deferredLighting: ShaderProgramId;
    readonly deferredLightingReflections: ShaderProgramId;
    readonly deferredLightingSubsurface?: ShaderProgramId | undefined;
    readonly deferredLightingReflectionsSubsurface?: ShaderProgramId | undefined;
    readonly deferredLightingSingleLight?: ShaderProgramId | undefined;
    readonly deferredLightingSingleLightSubsurface?: ShaderProgramId | undefined;
    readonly deferredLightingSingleLightVsm?: ShaderProgramId | undefined;
    readonly deferredLightingSingleLightVsmSubsurface?: ShaderProgramId | undefined;
    readonly ssaoFullDepth: ShaderProgramId;
    readonly hzbSeed: ShaderProgramId;
    readonly hzbSeedMsaa?: ShaderProgramId | undefined;
    readonly hzbReduce: ShaderProgramId;
    readonly ssrHistoryCopy: ShaderProgramId;
    readonly depthResolveMsaa: ShaderProgramId;
    readonly depthResolveMsaaSurface?: ShaderProgramId | undefined;
    readonly depthCopyColorless?: ShaderProgramId | undefined;
    readonly waterSlwReactivity?: ShaderProgramId | undefined;
    readonly mediumMsaaPairedResolve: ShaderProgramId;
    readonly mediumMsaaPairedResolveWithDepth: ShaderProgramId;
    readonly shadowTileExtract: ShaderProgramId;
    readonly shadowTileClear?: ShaderProgramId | undefined;
    readonly bloomPrefilter?: ShaderProgramId | undefined;
    readonly bloomExtractH: ShaderProgramId;
    readonly bloomBlurH?: ShaderProgramId | undefined;
    readonly bloomBlurV: ShaderProgramId;
    readonly bloomGaussianH?: ShaderProgramId | undefined;
    readonly bloomGaussianV?: ShaderProgramId | undefined;
    readonly bloomDownsampleHigh?: ShaderProgramId | undefined;
    readonly bloomComposite?: ShaderProgramId | undefined;
    readonly bloomDownsample4: ShaderProgramId;
    readonly bloomDownsampleRaster?: ShaderProgramId | undefined;
    readonly tonemapLdr: ShaderProgramId;
    readonly tonemapLinearLdr: ShaderProgramId;
    readonly tonemapOutput: ShaderProgramId;
    readonly fxaaOutput: ShaderProgramId;
    readonly presentBlitOutput: ShaderProgramId;
    readonly presentBlitHdr: ShaderProgramId;
    readonly debugLines: ShaderProgramId;
    readonly uiOverlayOutput: ShaderProgramId;
    readonly uiLayerOutput: ShaderProgramId;
  };
  readonly defaultWhiteTexture: TextureId;
  readonly defaultFlatNormalTexture: TextureId;
  readonly defaultShadowTexture: TextureId;
  readonly defaultEnvCubeTexture: TextureId;
  readonly sceneLightModifiers?:
    | import('./kernel-interfaces.js').KernelSceneLightModifierIds
    | undefined;
  readonly sceneLightFunctionAtlas?:
    | { readonly atlas: TextureId; readonly info: BufferId }
    | undefined;
  readonly cloudShadow?: KernelStandardCloudShadow | undefined;
  readonly hasContactShadow: boolean;
  readonly hasShadowClipping: boolean;
  readonly hasMaterialClipping?: boolean | undefined;
  readonly hasAlphaHash: boolean;
  readonly hasLodFade?: boolean | undefined;
  readonly contactShadowUboBytes: Uint8Array;
  readonly hwrtDirShadowUboBytes: Uint8Array;
  readonly colorLutTextureId: TextureId;
  readonly fallbackSceneUboBytes: Uint8Array;
  readonly fallbackSkinTexId: DynamicTextureId | undefined;
  readonly fallbackSkinOffsets: readonly number[];
  readonly fallbackClusterTexId: DynamicTextureId | undefined;
  /** Same per-view sampled table as uniform Forward, requested only by volume consumers. */
  readonly volumeLightGrid?:
    | import('./cluster-lighting.js').KernelClusterFallbackTextureMeta
    | undefined;
  readonly ssrHistoryReadId: TextureId | 0;
  readonly ssrHistoryWriteId: TextureId | 0;
  readonly backgroundTextureId: TextureId | undefined;
  readonly backgroundUboBytes: Uint8Array;
  readonly backgroundCubeTextureId: TextureId | undefined;
  readonly backgroundCubeUboBytes: Uint8Array;
  readonly envCubeTextureId: TextureId | undefined;
  readonly envCubeSource?: 'physical-atmosphere' | 'specified-equirect' | undefined;
  /** Linear light color for the physical IBL capture only. Consumers sample the tinted cube. */
  readonly envCubeTint?: readonly [number, number, number] | undefined;
  readonly envCubeIntensity?: number | undefined;
  readonly envCubeMipCount?: number | undefined;
  readonly envCubePrefiltered?: boolean | undefined;
  readonly envCubeYInverted?: boolean | undefined;
  readonly envCubeRotation?: readonly [number, number, number, number] | undefined;
  readonly envPrefilter2dTextureId?: TextureId | undefined;
  readonly envSkySh?: Float32Array | undefined;
  readonly atmosphereAerial?: KernelStandardAtmosphereAerialInput | undefined;
  readonly skipScene4BglDraw: boolean;
  readonly hasTexturedMaterial?: boolean | undefined;
  readonly deferredAoConfig?: KernelScreenAoInput | undefined;
  readonly forwardAoConfig?:
    | (Omit<KernelScreenAoInput, 'enabled'> & {
        readonly enabled?: boolean | undefined;
        readonly sampleCount?: number | undefined;
        readonly thickness?: number | undefined;
      })
    | undefined;
  readonly deferredSsrConfig?: KernelStandardFrameInput['deferredSsr'] | undefined;
  readonly compositeOnly: boolean;
  readonly geometryLane?: 'automatic' | 'direct' | undefined;
  readonly encodeDirectRowIndirectDraws?:
    | ((
        pass: import('./kernel-interfaces.js').KernelGraphRasterEncoder,
        opts: import('./direct-row-indirect.js').DirectRowIndirectDrawOptions,
      ) => boolean)
    | undefined;
  readonly occlusionCandidates: boolean;
  readonly occlusionIndirect: (() => boolean) | undefined;
  readonly stencilRef: number | undefined;
  readonly sampleCount: 1 | 4;
  readonly uiOverlayTexId: DynamicTextureId | undefined;
  readonly uiOverlayActive: boolean;
  readonly debugLineBuffer: BufferId | undefined;
  readonly debugLineVertexCount: number;
  readonly readbackTicketId: number | undefined;
  readonly hdrReadbackTicketId: number | undefined;
  readonly ldrReadbackTicketId: number | undefined;
  readonly visibleSurfaceReadbackTicketId?: number | undefined;
  readonly clusterLodPlans?:
    | readonly import('./cluster-lod/cluster-lod-controller.js').ClusterLodPreparedViewPlan[]
    | undefined;
  readonly clusterLodMainPlan?:
    | import('./cluster-lod/cluster-lod-controller.js').ClusterLodPreparedViewPlan
    | undefined;
  readonly clusterLodShadowPlans?:
    | ReadonlyMap<
        string,
        import('./cluster-lod/cluster-lod-controller.js').ClusterLodPreparedViewPlan
      >
    | undefined;
  readonly clusterLodDebugActive?: boolean | undefined;
  readonly geometryRoutingPlan?:
    | import('./cluster-lod/geometry-routing-debug.js').PreparedGeometryRoutingPlan
    | undefined;
  readonly geometryRoutingReadbackTicketId?: number | undefined;
  readonly visibilityBufferPlan?:
    | import('./visibility-buffer/vb-controller.js').PreparedVisibilityViewPlan
    | undefined;
  readonly virtualShadowMapPlan?:
    | import('./virtual-shadow-map/vsm-controller.js').PreparedVirtualShadowMapPlan
    | undefined;
  readonly visibilityHitReadbackTicketId?: number | undefined;
  readonly visibilityMaskReadbackTicketId?: number | undefined;
  readonly visibilityGbufferReadbackTickets?: readonly [number, number, number, number] | undefined;
  readonly snapshotCopies?: readonly KernelStandardSnapshotCopy[] | undefined;
  readonly extraReadbacks?: readonly KernelStandardExtraReadback[] | undefined;
  readonly outputTextureId: TextureOrTempId | undefined;
  readonly outputTextureIds: readonly TextureOrTempId[];
  readonly outputColorLayer: number;
  readonly outputColorMipLevel: number;
  readonly outputDepthTextureId: TextureOrTempId | undefined;
  readonly clearColorOp: 'clear' | 'load';
  readonly clearDepthOp: 'clear' | 'load';
  readonly overrideShaderId: ShaderProgramId | 0;
  readonly customOpaqueDraws: readonly KernelStandardCustomDraw[];
  readonly customTransparentDraws: readonly KernelStandardCustomDraw[];
  readonly customShadowDraws: readonly KernelStandardCustomShadowDraw[];
  /** Explicit pass-time shader resolver for lazy custom pass descriptors. */
  readonly resolveShaderForPass?: PassShaderResolver | undefined;
  readonly customShadowQueues: readonly {
    readonly forwardOnlyInDeferred?: boolean | undefined;
    readonly skinned?: boolean | undefined;
    readonly queue: number;
    readonly shaderKey?: KernelResourceKey | undefined;
    readonly shaderId?: ShaderProgramId | undefined;
    readonly defaultShadowFallback?: 'masked' | 'skinned' | undefined;
    readonly depthPrepassShaderKey?: KernelResourceKey | undefined;
    readonly depthPrepassShaderId?: ShaderProgramId | undefined;
    readonly screenShadowShaderKey?: KernelResourceKey | undefined;
    readonly screenShadowShaderId?: ShaderProgramId | undefined;
    readonly masked?: boolean | undefined;
  }[];
  readonly forwardScreenShadow?:
    | import('./forward-screen-shadow.js').ForwardScreenShadowConfig
    | undefined;
  readonly forwardShadowProjUboBytes?: Uint8Array | undefined;
  readonly forwardShadowSpotVps?: readonly Float32Array[] | undefined;
  readonly forwardShadowCameraReflected?: boolean | undefined;
  readonly getForwardShadowPunctualShader?:
    | ((
        vertexEntry: 'vs_punctual' | 'vs_point_volume' | 'vs_spot_volume',
        fragmentEntry:
          | 'fs_point'
          | 'fs_point_basic'
          | 'fs_spot'
          | 'fs_spot_compact'
          | 'fs_spot_gather',
        writeMask: number,
        cullMode: 'front' | 'back' | 'none',
        depthCompare: 'always' | 'greater-equal',
        depthFormat?: GPUTextureFormat,
      ) => ShaderProgramId)
    | undefined;
  readonly getTransmissionMipDownsampleShader?:
    | ((format: GPUTextureFormat) => ShaderProgramId | undefined)
    | undefined;
  readonly customDeferredGbufferQueues: readonly KernelCustomDeferredGbufferQueue[];
  readonly customScreenShadowQueues?:
    | readonly {
        readonly queue: number;
        readonly screenShadowShaderKey?: KernelResourceKey | undefined;
        readonly screenShadowShaderId?: ShaderProgramId | undefined;
        readonly skinned?: boolean | undefined;
      }[]
    | undefined;
  readonly customGBufferQueues?:
    | readonly {
        readonly queue: number;
        readonly shaderKey?: KernelResourceKey | undefined;
        readonly shaderId?: ShaderProgramId | undefined;
        readonly skinned?: boolean | undefined;
      }[]
    | undefined;
  readonly customCardCaptureQueues?:
    | readonly {
        readonly queue: number;
        readonly shaderKey?: KernelResourceKey | undefined;
        readonly shaderId?: ShaderProgramId | undefined;
      }[]
    | undefined;
  readonly customHitEvalMaterials?: readonly DynamicGiCustomHitMaterialEntry[] | undefined;
  readonly waterSlwDynamicGiPrepassShaderKey?: KernelResourceKey | undefined;
  readonly waterSlwDynamicGiPrepassShaderId?: ShaderProgramId | undefined;
  readonly dynamicGiOpaqueIndirectActive?: boolean | undefined;
  readonly waterUnderwater?: boolean | undefined;
  readonly volumetricFogMaxDist?: number | undefined;
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
  readonly fallbackLightDir: readonly [number, number, number];
  readonly fallbackLightColorIntensity: readonly [number, number, number, number];
  readonly fallbackAmbient: readonly [number, number, number, number];
  readonly fallbackFog0: readonly [number, number, number, number];
  readonly fallbackFog1: readonly [number, number, number, number];
  readonly cascadeVps: readonly Float32Array[];
  readonly cascadeViewUboBytes: readonly Uint8Array[];
  readonly skyboxUboBytes: Uint8Array;
  readonly aoUboBytes: Uint8Array;
  readonly bloomUboBytes: Uint8Array;
  readonly bloomPrefilterUboBytes?: Uint8Array | undefined;
  readonly bloomQuality?: 3 | 4 | 5 | undefined;
  readonly bloomBlurUboBytes: readonly Uint8Array[];
  readonly bloomBlurHorizUboBytes?: readonly Uint8Array[] | undefined;
  readonly bloomBlurVertUboBytes?: readonly Uint8Array[] | undefined;
  readonly bloomFormat?: GPUTextureFormat | undefined;
  readonly tonemapUboBytes: Uint8Array;
  readonly standardOutputV2GradeUboBytes?: Uint8Array | undefined;
  readonly standardOutputV2EncodeUboBytes?: Uint8Array | undefined;
  readonly standardOutputV2FinalUboBytes?: Uint8Array | undefined;
  readonly getFilmicLut?: ((transfer?: 'srgb' | 'gamma22') => TextureId | undefined) | undefined;
  readonly getForwardDfgLut?: (() => TextureId | undefined) | undefined;
  readonly getStandardOutputV2Shader?:
    | ((
        entryPoint: import('../standard-output-source.js').StandardOutputV2EntryPoint,
        format: GPUTextureFormat,
        packedToneMode?: number,
      ) => ShaderProgramId)
    | undefined;
  readonly getPresentBlitMsaaShader?: ((format: GPUTextureFormat) => ShaderProgramId) | undefined;
  readonly getDeferredGbufferOpaqueShader?:
    | ((
        compact: boolean,
        withTemporal: boolean,
        useCompactChannels: boolean,
        hasSubsurfaceContext: boolean,
        skinned: boolean,
        textured: boolean,
      ) => ShaderProgramId)
    | undefined;
  /** True when at least one `kind === 'rect'` light is active on the frame (gates WebGL2 LTC LUT bindings 24..25). */
  readonly hasRectAreaLights?: boolean | undefined;
  /** The scene binding owner can prove that both local capture resources are empty. */
  readonly hasSceneReflectionBindings?: boolean | undefined;
  /** Actual CSM receiver algorithm, independent of material and shadow bias. */
  readonly forwardShadowFilter?: number | undefined;
  /** Primary directional cascades only. Other lights can occupy adjacent atlas slots. */
  readonly forwardPrimaryCascades?: number | undefined;
  /** Source row whose directional cascades are bound in this view. */
  readonly primaryShadowLightIndex?: number | undefined;
  readonly simpleMobileView?: boolean | undefined;
  /** The counts used to build this view's directional and local index spans. */
  readonly forwardLightCounts?:
    | (Pick<
        import('./cluster-lighting.js').KernelClusterLightingStats,
        'directionalCount' | 'admittedLocalLights'
      > &
        Partial<
          Pick<
            import('./cluster-lighting.js').KernelClusterLightingStats,
            'droppedLocalLights' | 'droppedClusterEntries'
          >
        >)
    | undefined;
  readonly getUniformPbrShader?:
    | ((
        kind: UniformPbrVariantKind,
        featureFlags: number,
        textureMask?: number,
        filter?: number,
        standardOnly?: boolean,
        flatShading?: boolean,
        defaultOpaque?: boolean,
        shading?: UniformShading,
      ) => ShaderProgramId)
    | undefined;
  readonly getUniformPbrOitShader?:
    | ((
        kind: UniformPbrOitVariantKind,
        featureFlags: number,
        singleWeightVertices?: boolean,
      ) => ShaderProgramId)
    | undefined;
  readonly getFallbackBiasedShader?:
    | ((
        draw: KernelUniformFallbackDraw,
        featureFlags: number,
        routeB?: boolean,
        filter?: number,
      ) => ShaderProgramId)
    | undefined;
  readonly getBloomDownsampleComputeShader?: ((quality: 3 | 4 | 5) => ShaderProgramId) | undefined;
  readonly outputDither?: boolean | undefined;
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly fxaaUboBytes: Uint8Array;
  readonly localExposure?: import('./local-exposure.js').LocalExposureHandles | undefined;
  readonly lensPost: import('./lens-post.js').LensPostFrameHandles;
  readonly motionBlur: import('./motion-blur.js').MotionBlurFrameHandles;
  /** Mutable scratch slot storing the shadow map binding set created after the shadow pass. */
  shadowBindSet: BindingSetId | 0;
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly skylight?: KernelStandardSkylightInput | undefined;
  readonly gbufferNormalMode?: 'view' | 'view-packed' | 'world' | undefined;
  readonly renderScale?: number | undefined;
  readonly fixedSceneScale?: boolean | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  /** View.PreExposure scalar applied to HDR SceneColor this frame (defaults to 1.0). */
  readonly preExposure?: number | undefined;
  /** Reciprocal of `preExposure` (`1.0 / preExposure`, defaults to 1.0). */
  readonly oneOverPreExposure?: number | undefined;
  /** Previous submitted frame's `preExposure` (defaults to `preExposure`). */
  readonly prevPreExposure?: number | undefined;
  /** `preExposure / prevPreExposure` multiplier to bring previous-frame pre-exposed history into current pre-exposure space. */
  readonly prevSceneColorPreExposureCorrection?: number | undefined;
  readonly userData: unknown;
  /** Low-level escape hatch if a feature needs to record directly onto the frame recorder. */
  readonly recorder?: FrameRecorder | undefined;
}

export interface KernelStandardLightShaftsProfile {
  readonly enabled: boolean;
  readonly downSampleFactor: number;
  readonly blurPasses: number;
  readonly numSamples: number;
  readonly firstPassDistance: number;
}

export interface KernelLightShaftConsumers {
  readonly atmosphere: boolean;
  readonly analyticFog: boolean;
  readonly volumetricFog: boolean;
}

interface ShaftInspection {
  readonly status: 'active' | 'skipped';
  readonly skipReason:
    | 'disabled'
    | 'profile-disabled'
    | 'no-scattering-consumer'
    | 'unsupported-view'
    | 'behind-camera'
    | null;
  readonly extent: { readonly width: number; readonly height: number };
  readonly format: GPUTextureFormat;
  readonly passNames: readonly string[];
  readonly estimatedTransientBytes: number;
}

export interface KernelLightShaftOcclusionInspection extends ShaftInspection {
  readonly lightEntityId: number | null;
  readonly consumers: KernelLightShaftConsumers;
}

export interface KernelLightShaftBloomInspection extends ShaftInspection {
  readonly activeLightCount: number;
  readonly exposureSource: 'auto' | 'manual';
}
