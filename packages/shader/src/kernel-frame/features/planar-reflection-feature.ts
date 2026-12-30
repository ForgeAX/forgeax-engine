import {
  PLANAR_DEPTH_PREFILTER_WGSL,
  PLANAR_MIP_DOWNSAMPLE_WGSL,
} from '../../kernel/features-wgsl/planar-reflection.js';
import type { FrameRecorder } from '../command-stream.js';

export { PLANAR_DEPTH_PREFILTER_WGSL, PLANAR_MIP_DOWNSAMPLE_WGSL };

// Planar Reflection KernelRenderFeature on KernelRenderGraph:
//   - Inline mode (`inlineBinding: true` or `targets.extras['planar-reflection-inline']`):
//     retires the full-res HDR copy overlay completely (inline `samplePlanarReflection` in
//     Forward PBR & Deferred Lighting samples Group 2 slots 26..27 directly, zero GBuffer
//     requirement in Forward mode) and supports pure raster mip-chain downsampling.
//   - Legacy overlay mode (`inlineBinding: false`):
//     lazily compiles the MSAA depth shader ONLY when `supportsMsaaDepth && depthSampleCount > 1`
//     (preventing WebGL2 eager `texture_depth_multisampled_2d` crashes), reads
//     `targets.resolvedDepth ?? targets.sceneDepth`, and composites into scene HDR color.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import {
  PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL,
  PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL,
  PLANAR_REFLECTION_COMPOSITE_WGSL,
} from '../../embedded-wgsl.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import { fogModeToCode } from '../shared-shaders.js';
import type { KernelStandardFogInput, KernelStandardPipelineFrame } from '../types.js';

/** Extras signal set when Group 2 slots 26..27 handle inline planar reflection shading. */
const PLANAR_REFLECTION_INLINE_EXTRA_SLOT = 'planar-reflection-inline';

export { PLANAR_REFLECTION_INLINE_EXTRA_SLOT as PLANAR_REFLECTION_INLINE_EXTRA_KEY };

/**
 * Pure raster bilinear 2x mip-chain downsample shader for planar reflection captures.
 * Uses zero compute or storage bindings so it executes identically on WebGPU and WebGL2.
 */

export interface PlanarReflectionKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxRoughness?: number | undefined;
  readonly intensity?: number | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /**
   * When `true`, inline planar reflection bindings (`Group 2 slots 26..27`) own reflection
   * shading in Forward PBR and Deferred Lighting; retires the full-res HDR copy overlay.
   */
  readonly inlineBinding?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface PlanarReflectionRuntimeParams {
  readonly textureId: TextureId | undefined;
  readonly reflectedViewProj: Float32Array;
  readonly planeNormal: readonly [number, number, number];
  readonly planeDistance: number;
  readonly distortion: number;
  readonly distanceFadeStartM: number;
  readonly distanceFadeEndM: number;
  readonly angleFadeStartDegrees: number;
  readonly angleFadeEndDegrees: number;
  readonly mipLevelCount?: number | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly exposure?: number | undefined;
  readonly intensity?: number | undefined;
  readonly maxRoughness?: number | undefined;
}

export interface PlanarReflectionKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setReflection(params: PlanarReflectionRuntimeParams | undefined): void;
  /** Toggles inline Group 2 binding mode (retires the legacy full-res HDR copy overlay). */
  setInlineBinding(active: boolean): void;
  /** Returns `true` when the legacy full-res HDR copy overlay is retired in favor of inline bindings. */
  isInlineBindingActive(): boolean;
  dispose(): void;
}

export interface PlanarPrefilterMipGenDesc {
  readonly textureId: TextureId;
  readonly mipLevelCount: number;
  readonly format?: GPUTextureFormat | undefined;
}

/**
 * Records sequential 13-tap Jimenez prefilter downsample passes (`level - 1 -> level`)
 * directly onto a `FrameRecorder` for a mipmapped planar reflection capture texture.
 */
export function recordPlanarPrefilterMipPasses(
  rec: FrameRecorder,
  shaderId: ShaderProgramId,
  samplerId: SamplerId,
  desc: PlanarPrefilterMipGenDesc,
  labelId?: number,
): void {
  const levels = Math.max(1, desc.mipLevelCount | 0);
  for (let level = 1; level < levels; level++) {
    const bgId = rec
      .beginBindingSet()
      .bindTextureView(0, desc.textureId, { baseMipLevel: level - 1, mipLevelCount: 1 })
      .bindSampler(1, samplerId)
      .finish();
    rec.beginRenderPass({
      ...(labelId !== undefined ? { labelId } : {}),
      colorAttachments: [
        {
          texture: desc.textureId,
          mipLevel: level,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
      ],
    });
    rec.drawFullscreen(shaderId, bgId);
    rec.endRenderPass();
  }
}

export interface InstallPlanarMipPassesOptions {
  readonly prefix?: string | undefined;
  readonly target: KernelGraphTextureHandle;
  readonly mipLevelCount: number;
  readonly shaderId: ShaderProgramId;
  readonly samplerId: SamplerId;
}

/**
 * Registers the pure-raster bilinear downsample shader used for planar reflection mip chains.
 * Works identically on WebGPU and WebGL2 (zero compute or storage dependencies).
 */
export function createPlanarMipDownsampleShader(
  assets: KernelAssetApi,
  format: GPUTextureFormat = 'rgba16float',
  label = 'kernel.planar-reflection.mip-downsample',
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code: PLANAR_MIP_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [format],
    label,
  });
}

/**
 * Emits sequential pure-raster bilinear downsample passes (`level - 1 -> level`) for a mipmapped
 * planar reflection capture texture. Every pass reads mip `level - 1` and writes mip `level`,
 * avoiding WebGL2 feedback loops and compute dependencies.
 */
export function installPlanarMipPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallPlanarMipPassesOptions,
): Result<number, KernelError> {
  const levels = Math.max(1, options.mipLevelCount | 0);
  if (levels <= 1) return ok(0);
  const prefix = options.prefix ?? 'planar-mip';
  let emitted = 0;
  for (let level = 1; level < levels; level++) {
    const srcView = builder.view(options.target, {
      baseMipLevel: level - 1,
      mipLevelCount: 1,
      baseArrayLayer: 0,
    });
    const dstView = builder.view(options.target, {
      baseMipLevel: level,
      mipLevelCount: 1,
      baseArrayLayer: 0,
    });
    let bgId = 0;
    const passRes = builder.addRasterPass(`${prefix}.mip-${level}`, {
      reads: [srcView],
      colorAttachments: [
        { target: dstView, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare: (_frame, res) => {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, srcView);
        b.bindSampler(1, options.samplerId);
        bgId = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(options.shaderId, bgId as BindingSetId);
      },
    });
    if (!passRes.ok) return passRes;
    emitted += 1;
  }
  return ok(emitted);
}

type CompositeShaderVariant = 'standard' | 'msaa' | 'packed' | 'packed-compact';

const FULL_PACKED_GBUF_DECODE_WGSL = `  let n_dims = vec2<i32>(textureDimensions(t_normal_packed, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let packed_n = textureLoad(t_normal_packed, np, 0).rg;
  if (!standardGBufferValid(packed_n)) {
    return base_col;
  }
  let nr = decodeStandardGBufferNormal(packed_n);
  let world_n = nr.xyz;
  let roughness = saturate(nr.w);
  let a_dims = vec2<i32>(textureDimensions(t_gbuf_albedo, 0));
  let ap = clamp(vec2<i32>(in.uv * vec2<f32>(a_dims)), vec2<i32>(0), a_dims - vec2<i32>(1));
  let albedo_metallic = decodeStandardReflectance(textureLoad(t_gbuf_albedo, ap, 0).r);
  let albedo = albedo_metallic.rgb;
  let metallic = saturate(albedo_metallic.a);
  let s_dims = vec2<i32>(textureDimensions(t_gbuf_specular, 0));
  let sp = clamp(vec2<i32>(in.uv * vec2<f32>(s_dims)), vec2<i32>(0), s_dims - vec2<i32>(1));
  let refl_dec = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(t_gbuf_specular, sp, 0).r, packed_n);
  let surface_f0 = refl_dec.response.rgb;`;

const COMPACT_PACKED_GBUF_DECODE_WGSL = `  let n_dims = vec2<i32>(textureDimensions(t_normal_packed, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let gb_a = textureLoad(t_normal_packed, np, 0).r;
  let s_dims = vec2<i32>(textureDimensions(t_gbuf_specular, 0));
  let sp = clamp(vec2<i32>(in.uv * vec2<f32>(s_dims)), vec2<i32>(0), s_dims - vec2<i32>(1));
  let gb_b = textureLoad(t_gbuf_specular, sp, 0).r;
  if (gb_a == 0u || !compactGBufferLit(gb_b)) {
    return base_col;
  }
  let world_n = decodeStandardGBufferNormal(vec2<u32>(gb_a, 0u)).xyz;
  let gb_b_unorm = unpack4x8unorm(gb_b);
  let metallic = saturate(gb_b_unorm.x);
  let dielectric_f0 = gb_b_unorm.y * 0.08;
  let roughness = saturate(gb_b_unorm.z);
  let a_dims = vec2<i32>(textureDimensions(t_gbuf_albedo, 0));
  let ap = clamp(vec2<i32>(in.uv * vec2<f32>(a_dims)), vec2<i32>(0), a_dims - vec2<i32>(1));
  let gb_c = textureLoad(t_gbuf_albedo, ap, 0).r;
  let albedo = decodeCompactBaseColor(unpack4x8unorm(gb_c).rgb);
  let surface_f0 = mix(vec3<f32>(dielectric_f0), albedo, metallic);`;

function buildCompactPackedPlanarCompositeWgsl(): string {
  if (!PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL.includes(FULL_PACKED_GBUF_DECODE_WGSL)) {
    throw new Error(
      'PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL missing expected packed GBuffer decode block',
    );
  }
  return PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL.replace(
    FULL_PACKED_GBUF_DECODE_WGSL,
    COMPACT_PACKED_GBUF_DECODE_WGSL,
  );
}

let cachedCompactPackedPlanarWgsl: string | undefined;
function getCompactPackedPlanarCompositeWgsl(): string {
  cachedCompactPackedPlanarWgsl ??= buildCompactPackedPlanarCompositeWgsl();
  return cachedCompactPackedPlanarWgsl;
}

function packPlanarUniformBuffer(
  uboF32: Float32Array,
  p: PlanarReflectionRuntimeParams | undefined,
  defaultIntensity: number,
  defaultMaxRoughness: number,
): void {
  if (p === undefined || p.textureId === undefined) {
    uboF32.fill(0, 52, 80);
    return;
  }
  const nLen = Math.hypot(p.planeNormal[0], p.planeNormal[1], p.planeNormal[2]) || 1;
  uboF32[52] = p.planeNormal[0] / nLen;
  uboF32[53] = p.planeNormal[1] / nLen;
  uboF32[54] = p.planeNormal[2] / nLen;
  uboF32[55] = p.planeDistance / nLen;
  uboF32[56] = Math.max(0, p.distanceFadeStartM);
  uboF32[57] = Math.max(uboF32[56] + 1e-4, p.distanceFadeEndM);
  uboF32[58] = Math.cos((Math.max(0, Math.min(90, p.angleFadeEndDegrees)) * Math.PI) / 180);
  uboF32[59] = Math.cos((Math.max(0, Math.min(90, p.angleFadeStartDegrees)) * Math.PI) / 180);
  uboF32[60] = Math.max(0, p.distortion);
  uboF32[61] = p.intensity ?? defaultIntensity;
  uboF32[62] = p.maxRoughness ?? defaultMaxRoughness;
  uboF32[63] = 1.0;
  uboF32[64] = Math.max(1, p.mipLevelCount ?? 1);
  uboF32[65] = p.exposure ?? 1.0;
  uboF32[66] = 0;
  uboF32[67] = 0;
  const fog = p.fog;
  uboF32[68] = fog?.color[0] ?? 0;
  uboF32[69] = fog?.color[1] ?? 0;
  uboF32[70] = fog?.color[2] ?? 0;
  uboF32[71] = fogModeToCode(fog?.mode);
  uboF32[72] = fog?.density ?? 0.02;
  uboF32[73] = fog?.heightFalloff ?? 0;
  uboF32[74] = fog?.near ?? 10;
  uboF32[75] = fog?.far ?? 100;
  uboF32[76] = fog?.maxOpacity ?? 1;
  uboF32[77] = 0;
  uboF32[78] = 0;
  uboF32[79] = 0;
}

function resolvePlanarOverlayTargets(
  targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
):
  | {
      readonly usePacked: boolean;
      readonly isCompactPacked: boolean;
      readonly depthTex: KernelGraphTextureHandle;
      readonly tex3: KernelGraphTextureHandle;
      readonly tex4: KernelGraphTextureHandle;
      readonly tex7: KernelGraphTextureHandle;
    }
  | undefined {
  const extras = targets.extras;
  const depthTex = targets.resolvedDepth ?? targets.sceneDepth;
  if (depthTex === undefined || extras === undefined) return undefined;
  if (
    extras.deferredGbufNormalPacked !== undefined &&
    extras.deferredGbufAlbedo !== undefined &&
    extras.deferredGbufSpecular !== undefined
  ) {
    return {
      usePacked: true,
      isCompactPacked: extras.deferredGbufNormalPacked.format === 'r32uint',
      depthTex,
      tex3: extras.deferredGbufNormalPacked,
      tex4: extras.deferredGbufAlbedo,
      tex7: extras.deferredGbufSpecular,
    };
  }
  const gbufMetalRough = extras.gbufMetalRough ?? extras.gbufRoughness;
  if (
    extras.gbufNormal !== undefined &&
    gbufMetalRough !== undefined &&
    extras.gbufDiffuse !== undefined
  ) {
    return {
      usePacked: false,
      isCompactPacked: false,
      depthTex,
      tex3: extras.gbufNormal,
      tex4: gbufMetalRough,
      tex7: extras.gbufDiffuse,
    };
  }
  return undefined;
}

function selectPlanarOverlayVariant(
  usePacked: boolean,
  isCompactPacked: boolean,
  supportsMsaaDepth: boolean,
  depthSampleCount: number,
): CompositeShaderVariant {
  if (usePacked) return isCompactPacked ? 'packed-compact' : 'packed';
  return supportsMsaaDepth && depthSampleCount > 1 ? 'msaa' : 'standard';
}

function writePlanarOverlayFrameUbo(
  uboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  p: PlanarReflectionRuntimeParams | undefined,
  invVpScratch: Float32Array,
  invViewScratch: Float32Array,
  identityMat: Float32Array,
  defaultIntensity: number,
  defaultMaxRoughness: number,
): void {
  kernelMat4Invert(frame.camera.viewProj, invVpScratch);
  if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
    kernelMat4Invert(frame.camera.view, invViewScratch);
  } else {
    invViewScratch.set(identityMat);
  }
  uboF32.set(invVpScratch, 0);
  uboF32.set(invViewScratch, 16);
  uboF32.set(p !== undefined ? p.reflectedViewProj : identityMat, 32);
  uboF32[48] = frame.camera.position[0];
  uboF32[49] = frame.camera.position[1];
  uboF32[50] = frame.camera.position[2];
  uboF32[51] =
    frame.gbufferNormalMode === 'view-packed' ? 1 : frame.gbufferNormalMode === 'world' ? 2 : 0;
  packPlanarUniformBuffer(uboF32, p, defaultIntensity, defaultMaxRoughness);
}

/**
 * Creates a Planar Reflection `KernelRenderFeature` over `KernelRenderGraph`.
 *
 * When `inlineBinding` is active (`options.inlineBinding === true` or
 * `targets.extras['planar-reflection-inline']`), the full-res HDR copy overlay is retired
 * because Forward PBR and Deferred Lighting sample Group 2 slots 26..27 directly.
 *
 * In legacy overlay mode, the MSAA depth shader (`PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL`) is
 * compiled strictly lazily only when `supportsMsaaDepth && depthSampleCount > 1` so WebGL2
 * never crashes on `texture_depth_multisampled_2d`.
 */
export function createPlanarReflectionKernelFeature(
  assets: KernelAssetApi,
  options: PlanarReflectionKernelFeatureOptions = {},
): Result<PlanarReflectionKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.planar-reflection';
  const supportsMsaaDepth = options.supportsMsaaDepth !== false;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const linearSampler: SamplerId = samplerRes.value;
  const compiledShaders = new Map<CompositeShaderVariant, ShaderProgramId>();

  const ensureCompositeShader = (
    variant: CompositeShaderVariant,
  ): Result<ShaderProgramId, KernelError> => {
    const cached = compiledShaders.get(variant);
    if (cached !== undefined) return ok(cached);
    const code =
      variant === 'msaa'
        ? PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL
        : variant === 'packed-compact'
          ? getCompactPackedPlanarCompositeWgsl()
          : variant === 'packed'
            ? PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL
            : PLANAR_REFLECTION_COMPOSITE_WGSL;
    const suffix = variant === 'standard' ? 'composite' : `composite.${variant}`;
    const res = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: `${featureName}.${suffix}`,
    });
    if (res.ok) compiledShaders.set(variant, res.value);
    return res;
  };

  // 3 mat4 (48) + 8 vec4 (32) = 80 floats = 320 bytes
  const uboF32 = new Float32Array(80);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  let currentParams: PlanarReflectionRuntimeParams | undefined;
  let inlineBindingActive = options.inlineBinding === true;
  let disposed = false;
  const defaultIntensity = options.intensity ?? 1.0;
  const defaultMaxRoughness = options.maxRoughness ?? 0.65;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    after: [
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'dynamic-gi',
      'baked-field',
      'kernel.ssr',
    ],
    before: [
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      // Inline Group 2 slots 26..27 own reflection shading: retire full-res HDR copy overlay.
      if (
        inlineBindingActive ||
        targets.extras?.[PLANAR_REFLECTION_INLINE_EXTRA_SLOT] !== undefined
      ) {
        return ok(undefined);
      }

      const overlay = resolvePlanarOverlayTargets(targets);
      if (overlay === undefined) return ok(undefined);
      const variant = selectPlanarOverlayVariant(
        overlay.usePacked,
        overlay.isCompactPacked,
        supportsMsaaDepth,
        (overlay.depthTex as { readonly sampleCount?: number }).sampleCount ?? 1,
      );
      const shaderRes = ensureCompositeShader(variant);
      if (!shaderRes.ok) return shaderRes;
      const activeShader = shaderRes.value;

      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(overlay.depthTex, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor, depthView, overlay.tex3, overlay.tex4, overlay.tex7],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const p = currentParams;
          writePlanarOverlayFrameUbo(
            uboF32,
            frame,
            p,
            invVpScratch,
            invViewScratch,
            identityMat,
            defaultIntensity,
            defaultMaxRoughness,
          );
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, overlay.tex3);
          res.bindTexture(b, 4, overlay.tex4);
          if (p !== undefined && p.textureId !== undefined) {
            b.bindTexture(5, p.textureId);
          } else {
            res.bindTexture(b, 5, srcColor);
          }
          b.bindSampler(6, linearSampler);
          res.bindTexture(b, 7, overlay.tex7);
          bgId = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(activeShader, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setReflection(params) {
      currentParams = params;
    },
    setInlineBinding(active) {
      inlineBindingActive = active;
    },
    isInlineBindingActive() {
      return inlineBindingActive;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      currentParams = undefined;
      for (const sid of compiledShaders.values()) {
        assets.destroyShaderProgram(sid);
      }
      compiledShaders.clear();
      assets.destroySampler(linearSampler);
    },
  });
}
