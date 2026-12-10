// Authoritative HZB Screen-Space Reflections (SSR) on KernelRenderGraph.
// Consumes the single-authority WGSL stages from `@forgeax/engine-shader`
// (`ssr-ray.wgsl`, `ssr-trace.wgsl`, `ssr-temporal.wgsl`, `ssr-compose.wgsl`, `ssr-forward.wgsl`),
// supports both full (`standard-gbuffer/2`) and compact (`standard-gbuffer/4`) GBuffer layouts,
// provides a complete WebGL2 / non-compute `PORTABLE_FRAGMENT` Deferred SSR fallback with
// odd-mip scratch+copy alternation (zero feedback loops), publishes `secondary-reactivity` for
// Wave C TSR/TAA, preserves `hdrFormat` on half-res history (`CAP-P0-11`), supports deferred
// post-scene history capture / external `post-scene-color-half`, and keeps Forward Inline SSR
// (`#5615`) zero-GBuffer and infinite-Reverse-Z safe (`DTL-P0-6`).

import {
  KERNEL_SSR_VIEW_UBO_BYTES,
  SSR_COMPOSE_WGSL,
  SSR_FORWARD_HZB_MSAA_WGSL,
  SSR_FORWARD_HZB_WGSL,
  SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
  SSR_REFLECTION_MIP_COMPUTE_WGSL,
  SSR_TEMPORAL_COMPUTE_WGSL,
  SSR_TRACE_COMPUTE_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, TEXTURE_FORMAT_RGBA16_FLOAT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelGraphTextureViewHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import {
  addKernelDepthPyramidPasses,
  createKernelDepthPyramidShaders,
  destroyKernelDepthPyramidShaders,
  extractProjectionNearFar,
  FORWARD_INLINE_SSR_HZB_MIPS,
  isOddMipScratchLevel,
  type KernelDepthPyramidGraphOutput,
  SHARED_VIEW_HZB_EXTRA_KEY,
} from './depth-pyramid.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

const SSR_HISTORY_STORAGE_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING;
const SSR_HISTORY_RASTER_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;
const SSR_COLOR_HISTORY_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;

const SSR_TEMPORAL_PARAMS_BYTES = 32; // 8 words: historyValid(u32), maxWeight, depthThresh, normalThresh, currJitter(2), prevJitter(2)
const SSR_REFLECTION_MAX_MIPS = 4;

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Full GBuffer (`standard-gbuffer/2`) `@id(64003) standardSceneNormalLayout = 1u`. */
export const STANDARD_GBUFFER_V2_PIPELINE_CONSTANTS = Object.freeze({ 64003: 1 } as const);
/** Compact Default GBuffer (`standard-gbuffer/4`) `@id(64003) standardSceneNormalLayout = 2u`. */
export const STANDARD_GBUFFER_COMPACT_PIPELINE_CONSTANTS = Object.freeze({ 64003: 2 } as const);
/** Compact GBuffer B (`dielectricSpecular`) binding slot in `ssr-trace`. */
export const SSR_COMPACT_TRACE_MATERIAL_BINDING = 14;
/** Compact GBuffer B (`dielectricSpecular`) binding slot in `ssr-compose`. */
export const SSR_COMPACT_COMPOSE_MATERIAL_BINDING = 7;
/** Portable fragment `reflectionMipCount: uniform vec4<u32>` binding slot in `ssr-compose`. */
export const SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING = 6;
/** Canonical targets extra key for SSR secondary reactivity consumed by Wave C TSR/TAA. */
const SSR_SECONDARY_REACTIVITY_EXTRA_SLOT = 'secondary-reactivity' as const;

export { SSR_SECONDARY_REACTIVITY_EXTRA_SLOT as SSR_SECONDARY_REACTIVITY_EXTRA_KEY };

/** Alias targets extra key for SSR secondary reactivity consumed by Wave C TSR/TAA. */
const SSR_SECONDARY_REACTIVITY_ALIAS_SLOT = 'ssrSecondaryReactivity' as const;

export { SSR_SECONDARY_REACTIVITY_ALIAS_SLOT as SSR_SECONDARY_REACTIVITY_ALIAS_KEY };

/** Canonical targets extra key for external post-scene half-res linear HDR color. */
const POST_SCENE_COLOR_HALF_EXTRA_SLOT = 'post-scene-color-half' as const;

export { POST_SCENE_COLOR_HALF_EXTRA_SLOT as POST_SCENE_COLOR_HALF_EXTRA_KEY };

const SSR_FULLSCREEN_VS_WGSL = /* wgsl */ `
@vertex fn ssr_fullscreen(@builtin(vertex_index) index : u32) -> @builtin(position) vec4<f32> {
  let positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(positions[index], 0.0, 1.0);
}
`;

function toCompactSsrNormalLayout(wgsl: string): string {
  return wgsl.replace(
    'const standardSceneNormalLayout : u32 = 1u;',
    'const standardSceneNormalLayout : u32 = 2u;',
  );
}

function buildSsrTraceCompactComputeWgsl(): string {
  const withCompact = toCompactSsrNormalLayout(SSR_TRACE_COMPUTE_WGSL).replace(
    '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
    `@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n@group(0) @binding(${SSR_COMPACT_TRACE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;\n`,
  );
  return `${withCompact}
@compute @workgroup_size(8, 8, 1)
fn ssr_trace_compact(@builtin(global_invocation_id) globalId : vec3<u32>) {
  storeOpaqueSsrTrace(globalId, defaultGBufferB, true);
}
`;
}

function buildSsrTraceFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactSsrNormalLayout(SSR_TRACE_COMPUTE_WGSL) : SSR_TRACE_COMPUTE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
      `@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n@group(0) @binding(${SSR_COMPACT_TRACE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;\n`,
    );
  }
  wgsl = wgsl
    .replace(
      '@group(0) @binding(8) var traceOutput : texture_storage_2d<rgba16float, write>;\n',
      '',
    )
    .replace(
      '@group(0) @binding(9) var hitReactivityOutput : texture_storage_2d<r32float, write>;\n',
      '',
    );
  const cut = wgsl.indexOf('fn storeOpaqueSsrTrace(');
  const body = cut >= 0 ? wgsl.slice(0, cut) : wgsl;
  const fsEntry = compact
    ? `@fragment fn ssr_trace_fragment_compact(@builtin(position) position : vec4<f32>) -> SsrTraceOutput {\n  return evaluateSsrTrace(vec3<u32>(vec2<u32>(position.xy), 0u), defaultGBufferB, true);\n}`
    : `@fragment fn ssr_trace_fragment(@builtin(position) position : vec4<f32>) -> SsrTraceOutput {\n  return evaluateSsrTrace(vec3<u32>(vec2<u32>(position.xy), 0u), sceneNormal, false);\n}`;
  return `${body}\n${SSR_FULLSCREEN_VS_WGSL}\n${fsEntry}\n`;
}

function buildSsrTemporalFragmentWgsl(compact: boolean): string {
  let wgsl = compact
    ? toCompactSsrNormalLayout(SSR_TEMPORAL_COMPUTE_WGSL)
    : SSR_TEMPORAL_COMPUTE_WGSL;
  wgsl = wgsl
    .replace(
      '@group(0) @binding(9) var historyOutput : texture_storage_2d<rgba16float, write>;\n',
      '',
    )
    .replace(
      '@group(0) @binding(10) var resolvedOutput : texture_storage_2d<rgba16float, write>;\n',
      '',
    )
    .replace(
      '@group(0) @binding(11) var surfaceOutput : texture_storage_2d<rgba8unorm, write>;\n',
      '',
    );
  const cut = wgsl.indexOf('@compute @workgroup_size(8, 8, 1)\nfn ssr_temporal(');
  const body = cut >= 0 ? wgsl.slice(0, cut) : wgsl;
  return `${body}\n${SSR_FULLSCREEN_VS_WGSL}
@fragment fn ssr_temporal_fragment(@builtin(position) position : vec4<f32>) -> SsrTemporalOutput {
  return evaluateSsrTemporal(vec3<u32>(vec2<u32>(position.xy), 0u));
}
`;
}

function buildSsrReflectionMipFragmentWgsl(): string {
  const withoutStorage = SSR_REFLECTION_MIP_COMPUTE_WGSL.replace(
    '@group(0) @binding(1) var resolvedOutput : texture_storage_2d<rgba16float, write>;\n',
    '',
  );
  const cut = withoutStorage.indexOf('@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(');
  const body = cut >= 0 ? withoutStorage.slice(0, cut) : withoutStorage;
  return `${body}\n${SSR_FULLSCREEN_VS_WGSL}
@fragment fn ssr_reflection_mip_fragment(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = max(textureDimensions(currentTrace, 0) / vec2<u32>(2u), vec2<u32>(1u));
  return evaluateSsrReflectionMip(vec3<u32>(vec2<u32>(position.xy), 0u), size);
}
`;
}

function buildSsrComposeCompactWgsl(): string {
  const wgsl = toCompactSsrNormalLayout(SSR_COMPOSE_WGSL).replace(
    '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
    `@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n@group(0) @binding(${SSR_COMPACT_COMPOSE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;\n`,
  );
  return `${wgsl}
@fragment fn fs_ssr_compose_compact(in : ComposeVertex) -> @location(0) vec4<f32> {
  return evaluateSsrCompose(in, defaultGBufferB, true);
}
`;
}

function buildSsrComposeFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactSsrNormalLayout(SSR_COMPOSE_WGSL) : SSR_COMPOSE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
      `@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n@group(0) @binding(${SSR_COMPACT_COMPOSE_MATERIAL_BINDING}) var defaultGBufferB : texture_2d<u32>;\n`,
    );
  }
  wgsl = wgsl
    .replace(
      '@group(0) @binding(5) var<uniform> view : View;\n',
      `@group(0) @binding(5) var<uniform> view : View;\n@group(0) @binding(${SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING}) var<uniform> reflectionMipCount : vec4<u32>;\n`,
    )
    .replace('return textureNumLevels(radiance);', 'return max(reflectionMipCount.x, 1u);')
    .replace('@vertex fn vs_ssr_compose(', '@vertex fn vs_ssr_compose_fragment(')
    .replace('@fragment fn fs_ssr_compose(', '@fragment fn fs_ssr_compose_fragment(');
  if (compact) {
    wgsl = `${wgsl}\n@fragment fn fs_ssr_compose_fragment_compact(in : ComposeVertex) -> @location(0) vec4<f32> {\n  return evaluateSsrCompose(in, defaultGBufferB, true);\n}\n`;
  }
  return wgsl;
}

/** Compact GBuffer (`standard-gbuffer/4`) compute SSR trace WGSL (`ssr_trace_compact`, `@binding(14)`). */
export const SSR_TRACE_COMPACT_COMPUTE_WGSL = buildSsrTraceCompactComputeWgsl();
/** Portable WebGL2 / fragment SSR trace WGSL (`ssr_fullscreen` / `ssr_trace_fragment`, 2 MRTs). */
export const SSR_TRACE_FRAGMENT_WGSL = buildSsrTraceFragmentWgsl(false);
/** Compact GBuffer portable fragment SSR trace WGSL (`ssr_trace_fragment_compact`, `@binding(14)`). */
export const SSR_TRACE_FRAGMENT_COMPACT_WGSL = buildSsrTraceFragmentWgsl(true);
/** Compact GBuffer compute SSR temporal WGSL (`standardSceneNormalLayout = 2u`). */
export const SSR_TEMPORAL_COMPACT_COMPUTE_WGSL =
  toCompactSsrNormalLayout(SSR_TEMPORAL_COMPUTE_WGSL);
/** Portable WebGL2 / fragment SSR temporal WGSL (`ssr_temporal_fragment`, 3 MRTs). */
export const SSR_TEMPORAL_FRAGMENT_WGSL = buildSsrTemporalFragmentWgsl(false);
/** Compact GBuffer portable fragment SSR temporal WGSL (`ssr_temporal_fragment`, 3 MRTs). */
export const SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL = buildSsrTemporalFragmentWgsl(true);
/** Portable WebGL2 / fragment SSR reflection mip WGSL (`ssr_reflection_mip_fragment`). */
export const SSR_REFLECTION_MIP_FRAGMENT_WGSL = buildSsrReflectionMipFragmentWgsl();
/** Compact GBuffer native SSR compose WGSL (`fs_ssr_compose_compact`, `@binding(7)`). */
export const SSR_COMPOSE_COMPACT_WGSL = buildSsrComposeCompactWgsl();
/** Portable WebGL2 / fragment SSR compose WGSL (`vs_ssr_compose_fragment` / `fs_ssr_compose_fragment`, `@binding(6)`). */
export const SSR_COMPOSE_FRAGMENT_WGSL = buildSsrComposeFragmentWgsl(false);
/** Compact GBuffer portable fragment SSR compose WGSL (`fs_ssr_compose_fragment_compact`, `@binding(6)` + `@binding(7)`). */
export const SSR_COMPOSE_FRAGMENT_COMPACT_WGSL = buildSsrComposeFragmentWgsl(true);

export interface KernelDeferredSsrShaders {
  readonly hitColorDownsample: ShaderProgramId;
  readonly traceCompute: ShaderProgramId;
  readonly traceComputeCompact?: ShaderProgramId | undefined;
  readonly traceFragment?: ShaderProgramId | undefined;
  readonly traceFragmentCompact?: ShaderProgramId | undefined;
  readonly temporalCompute: ShaderProgramId;
  readonly temporalComputeCompact?: ShaderProgramId | undefined;
  readonly temporalFragment?: ShaderProgramId | undefined;
  readonly temporalFragmentCompact?: ShaderProgramId | undefined;
  readonly reflectionMipCompute: ShaderProgramId;
  readonly reflectionMipFragment?: ShaderProgramId | undefined;
  readonly composeAdditive: ShaderProgramId;
  readonly composeAdditiveCompact?: ShaderProgramId | undefined;
  readonly composeFragment?: ShaderProgramId | undefined;
  readonly composeFragmentCompact?: ShaderProgramId | undefined;
}

const SSR_ADDITIVE_BLEND_STATE: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

function registerComposeShader(
  assets: KernelAssetApi,
  code: string,
  vertexEntryPoint: string,
  fragmentEntryPoint: string,
  hdrFormat: GPUTextureFormat,
  label: string,
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code,
    vertexEntryPoint,
    fragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: [],
    colorTargets: [{ format: hdrFormat, blendState: SSR_ADDITIVE_BLEND_STATE }],
    label,
  });
}

function registerPortableFragmentSsrShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly hitColorDownsample: ShaderProgramId;
    readonly traceFragment: ShaderProgramId;
    readonly traceFragmentCompact: ShaderProgramId;
    readonly temporalFragment: ShaderProgramId;
    readonly temporalFragmentCompact: ShaderProgramId;
    readonly reflectionMipFragment: ShaderProgramId;
    readonly composeFragment: ShaderProgramId;
    readonly composeFragmentCompact: ShaderProgramId;
  },
  KernelError
> {
  const downRes = assets.registerShaderProgram({
    code: SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.ssr-hit-color-downsample',
  });
  if (!downRes.ok) return downRes;

  const traceFragRes = assets.registerShaderProgram({
    code: SSR_TRACE_FRAGMENT_WGSL,
    vertexEntryPoint: 'ssr_fullscreen',
    fragmentEntryPoint: 'ssr_trace_fragment',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float', 'r32float'],
    label: 'standard.ssr-trace-fragment',
  });
  if (!traceFragRes.ok) return traceFragRes;

  const traceFragCompactRes = assets.registerShaderProgram({
    code: SSR_TRACE_FRAGMENT_COMPACT_WGSL,
    vertexEntryPoint: 'ssr_fullscreen',
    fragmentEntryPoint: 'ssr_trace_fragment_compact',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float', 'r32float'],
    label: 'standard.ssr-trace-fragment-compact',
  });
  if (!traceFragCompactRes.ok) return traceFragCompactRes;

  const tempFragRes = assets.registerShaderProgram({
    code: SSR_TEMPORAL_FRAGMENT_WGSL,
    vertexEntryPoint: 'ssr_fullscreen',
    fragmentEntryPoint: 'ssr_temporal_fragment',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float', 'rgba8unorm', 'rgba16float'],
    label: 'standard.ssr-temporal-fragment',
  });
  if (!tempFragRes.ok) return tempFragRes;

  const tempFragCompactRes = assets.registerShaderProgram({
    code: SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL,
    vertexEntryPoint: 'ssr_fullscreen',
    fragmentEntryPoint: 'ssr_temporal_fragment',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float', 'rgba8unorm', 'rgba16float'],
    label: 'standard.ssr-temporal-fragment-compact',
  });
  if (!tempFragCompactRes.ok) return tempFragCompactRes;

  const mipFragRes = assets.registerShaderProgram({
    code: SSR_REFLECTION_MIP_FRAGMENT_WGSL,
    vertexEntryPoint: 'ssr_fullscreen',
    fragmentEntryPoint: 'ssr_reflection_mip_fragment',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'standard.ssr-reflection-mip-fragment',
  });
  if (!mipFragRes.ok) return mipFragRes;

  const compFragRes = registerComposeShader(
    assets,
    SSR_COMPOSE_FRAGMENT_WGSL,
    'vs_ssr_compose_fragment',
    'fs_ssr_compose_fragment',
    hdrFormat,
    'standard.ssr-compose-fragment',
  );
  if (!compFragRes.ok) return compFragRes;

  const compFragCompactRes = registerComposeShader(
    assets,
    SSR_COMPOSE_FRAGMENT_COMPACT_WGSL,
    'vs_ssr_compose_fragment',
    'fs_ssr_compose_fragment_compact',
    hdrFormat,
    'standard.ssr-compose-fragment-compact',
  );
  if (!compFragCompactRes.ok) return compFragCompactRes;

  return ok({
    hitColorDownsample: downRes.value,
    traceFragment: traceFragRes.value,
    traceFragmentCompact: traceFragCompactRes.value,
    temporalFragment: tempFragRes.value,
    temporalFragmentCompact: tempFragCompactRes.value,
    reflectionMipFragment: mipFragRes.value,
    composeFragment: compFragRes.value,
    composeFragmentCompact: compFragCompactRes.value,
  });
}

function registerComputeSsrShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly traceCompute: ShaderProgramId;
    readonly traceComputeCompact: ShaderProgramId;
    readonly temporalCompute: ShaderProgramId;
    readonly temporalComputeCompact: ShaderProgramId;
    readonly reflectionMipCompute: ShaderProgramId;
    readonly composeAdditive: ShaderProgramId;
    readonly composeAdditiveCompact: ShaderProgramId;
  },
  KernelError
> {
  const traceRes = assets.registerShaderProgram({
    code: SSR_TRACE_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_trace',
    layoutFamilyId: 0,
    label: 'standard.ssr-trace',
  });
  if (!traceRes.ok) return traceRes;

  const traceCompactRes = assets.registerShaderProgram({
    code: SSR_TRACE_COMPACT_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_trace_compact',
    layoutFamilyId: 0,
    label: 'standard.ssr-trace-compact',
  });
  if (!traceCompactRes.ok) return traceCompactRes;

  const tempRes = assets.registerShaderProgram({
    code: SSR_TEMPORAL_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_temporal',
    layoutFamilyId: 0,
    label: 'standard.ssr-temporal',
  });
  if (!tempRes.ok) return tempRes;

  const tempCompactRes = assets.registerShaderProgram({
    code: SSR_TEMPORAL_COMPACT_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_temporal',
    layoutFamilyId: 0,
    label: 'standard.ssr-temporal-compact',
  });
  if (!tempCompactRes.ok) return tempCompactRes;

  const mipRes = assets.registerShaderProgram({
    code: SSR_REFLECTION_MIP_COMPUTE_WGSL,
    computeEntryPoint: 'ssr_reflection_mip',
    layoutFamilyId: 0,
    label: 'standard.ssr-reflection-mip',
  });
  if (!mipRes.ok) return mipRes;

  const composeRes = registerComposeShader(
    assets,
    SSR_COMPOSE_WGSL,
    'vs_ssr_compose',
    'fs_ssr_compose',
    hdrFormat,
    'standard.ssr-compose',
  );
  if (!composeRes.ok) return composeRes;

  const composeCompactRes = registerComposeShader(
    assets,
    SSR_COMPOSE_COMPACT_WGSL,
    'vs_ssr_compose',
    'fs_ssr_compose_compact',
    hdrFormat,
    'standard.ssr-compose-compact',
  );
  if (!composeCompactRes.ok) return composeCompactRes;

  return ok({
    traceCompute: traceRes.value,
    traceComputeCompact: traceCompactRes.value,
    temporalCompute: tempRes.value,
    temporalComputeCompact: tempCompactRes.value,
    reflectionMipCompute: mipRes.value,
    composeAdditive: composeRes.value,
    composeAdditiveCompact: composeCompactRes.value,
  });
}

/**
 * Registers the authoritative deferred HZB SSR shader programs from `@forgeax/engine-shader`.
 * Always compiles the portable WebGL2 / non-compute `PORTABLE_FRAGMENT` fallback (`CAP-P1-2`);
 * compiles compute variants when `supportsCompute && supportsStorageTexture`.
 */
export function createKernelDeferredSsrShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  supportsCompute: boolean,
  supportsStorageTexture = supportsCompute,
): Result<KernelDeferredSsrShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  const fragRes = registerPortableFragmentSsrShaders(assets, hdrFormat);
  if (!fragRes.ok) return fragRes;
  const frag = fragRes.value;

  if (!supportsCompute || !supportsStorageTexture) {
    return ok({
      hitColorDownsample: frag.hitColorDownsample,
      traceCompute: zero,
      traceComputeCompact: zero,
      traceFragment: frag.traceFragment,
      traceFragmentCompact: frag.traceFragmentCompact,
      temporalCompute: zero,
      temporalComputeCompact: zero,
      temporalFragment: frag.temporalFragment,
      temporalFragmentCompact: frag.temporalFragmentCompact,
      reflectionMipCompute: zero,
      reflectionMipFragment: frag.reflectionMipFragment,
      composeAdditive: frag.composeFragment,
      composeAdditiveCompact: frag.composeFragmentCompact,
      composeFragment: frag.composeFragment,
      composeFragmentCompact: frag.composeFragmentCompact,
    });
  }

  const compRes = registerComputeSsrShaders(assets, hdrFormat);
  if (!compRes.ok) return compRes;
  return ok({
    hitColorDownsample: frag.hitColorDownsample,
    ...compRes.value,
    traceFragment: frag.traceFragment,
    traceFragmentCompact: frag.traceFragmentCompact,
    temporalFragment: frag.temporalFragment,
    temporalFragmentCompact: frag.temporalFragmentCompact,
    reflectionMipFragment: frag.reflectionMipFragment,
    composeFragment: frag.composeFragment,
    composeFragmentCompact: frag.composeFragmentCompact,
  });
}

/** Packs the 352-byte SSR View UBO with infinite-Reverse-Z-safe projection bounds (`DTL-P0-6`). */
export function packSsrViewUbo(
  outF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  invVpScratch: Float32Array,
  prevVp: Float32Array,
  prevCamPos: Float32Array,
  hasPrevCamera: boolean,
  sceneColorHistoryValid: boolean,
  viewW: number,
  viewH: number,
  traceScale: number,
  temporalPhase: number,
): void {
  const vp = frame.camera.viewProj;
  kernelMat4Invert(vp, invVpScratch);
  const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);

  outF32.set(vp, 0);
  outF32.set(invVpScratch, 16);
  outF32.set(hasPrevCamera ? prevVp : vp, 32);
  outF32.set(vp, 48);
  outF32[64] = near;
  outF32[65] = far;
  outF32[66] = isOrtho;
  outF32[67] = 0;
  outF32[68] = frame.camera.position[0];
  outF32[69] = frame.camera.position[1];
  outF32[70] = frame.camera.position[2];
  outF32[71] = viewW;
  outF32[72] = hasPrevCamera ? (prevCamPos[0] ?? 0) : frame.camera.position[0];
  outF32[73] = hasPrevCamera ? (prevCamPos[1] ?? 0) : frame.camera.position[1];
  outF32[74] = hasPrevCamera ? (prevCamPos[2] ?? 0) : frame.camera.position[2];
  outF32[75] = hasPrevCamera && sceneColorHistoryValid ? 1 : 0;
  const ssrCfg = frame.deferredSsrConfig;
  outF32[76] = Math.max(0.5, ssrCfg?.maxDistance ?? 24);
  outF32[77] = Math.max(0.01, ssrCfg?.thickness ?? 0.15);
  outF32[78] = Math.max(0.01, Math.min(1, ssrCfg?.maxRoughness ?? 0.55));
  outF32[79] = sceneColorHistoryValid ? 4 : 1;
  const multiRay = temporalPhase > 0;
  outF32[80] = traceScale;
  outF32[81] = multiRay ? 8 : 16;
  outF32[82] = multiRay ? 4 : 1;
  outF32[83] = temporalPhase;
  outF32[84] = viewH;
  outF32[85] = 0;
  outF32[86] = 0;
  outF32[87] = 0;
}

export interface KernelDeferredSsrSecondaryReactivitySurface {
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba8unorm' | 'r32float';
}

export interface KernelDeferredSsrGraphOutput {
  readonly secondaryReactivity: KernelGraphTextureHandle;
  readonly secondaryReactivitySurface: KernelDeferredSsrSecondaryReactivitySurface;
  readonly hitReactivity: KernelGraphTextureHandle;
  readonly resolved: KernelGraphTextureHandle;
  readonly sceneColorHistoryWrite: KernelGraphTextureHandle | undefined;
  readonly execution: 'compute' | 'fragment';
}

export interface AddKernelDeferredSsrOptions {
  readonly hdrColor: KernelGraphTextureHandle;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly normalPacked: KernelGraphTextureHandle;
  /** Compact Default GBuffer B (`r32uint` `dielectricSpecular`) for `standard-gbuffer/4`. */
  readonly compactMaterial?: KernelGraphTextureHandle | undefined;
  readonly reflectionFallback: KernelGraphTextureHandle;
  readonly specularResponse: KernelGraphTextureHandle;
  readonly sceneTemporal: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly hdrFormat: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly traceScale?: number | undefined;
  /** Explicit execution override (`'compute'` or WebGL2 `'fragment'`). Defaults to compute when available. */
  readonly execution?: 'compute' | 'fragment' | undefined;
  /** Optional external half-res linear HDR color (e.g. `post-scene-color-half`) skipping duplicate downsample. */
  readonly hitColorHalf?: KernelGraphTextureHandle | undefined;
  /** Optional external previous-frame half-res linear HDR color history matching `hdrFormat`. */
  readonly externalSceneColorHistory?: KernelGraphTextureHandle | undefined;
  /** Optional explicit history source texture (e.g. post-opaque/post-scene settled HDR). */
  readonly historySource?: KernelGraphTextureHandle | undefined;
  /**
   * When true, omits the immediate post-compose `ssr-scene-color-history` capture so the caller
   * can schedule `addKernelSsrSceneColorHistoryCapturePass` after forward-only / clouds / water settle.
   */
  readonly deferHistoryCapture?: boolean | undefined;
  /** Optional targets carrier to publish `'secondary-reactivity'` and `'ssrSecondaryReactivity'`. */
  readonly targets?: MutableKernelPipelineTargets | undefined;
  readonly historyPool: TemporalHistoryPool;
  readonly shaders: KernelDeferredSsrShaders;
  readonly onOutput?: ((output: KernelDeferredSsrGraphOutput) => void) | undefined;
}

export interface AddKernelSsrHistoryCaptureOptions {
  readonly label?: string | undefined;
  readonly source: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly downsampleShader: ShaderProgramId;
  readonly sampler?: SamplerId | undefined;
}

/**
 * Downsamples a settled post-opaque / post-scene linear HDR color target into a half-res
 * `hdrFormat` history texture for next-frame Deferred SSR or Forward Inline SSR (`#5615`).
 */
export function addKernelSsrSceneColorHistoryCapturePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelSsrHistoryCaptureOptions,
): Result<void, KernelError> {
  const { source, destination, downsampleShader } = options;
  let bg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass(options.label ?? 'ssr-scene-color-history', {
    when: (frame) => !frame.compositeOnly,
    reads: [source],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, source);
      b.bindSampler(1, options.sampler ?? frame.postSampler);
      bg = b.finish();
    },
    encode(pass) {
      if (bg === 0) return;
      pass.drawFullscreen(downsampleShader, bg);
    },
  });
}

interface DeferredSsrScratchState {
  readonly viewUboF32: Float32Array;
  readonly viewUboBytes: Uint8Array;
  readonly tempParamsU32: Uint32Array;
  readonly tempParamsF32: Float32Array;
  readonly tempParamsBytes: Uint8Array;
  readonly mipCountU32: Uint32Array;
  readonly mipCountBytes: Uint8Array;
  readonly invVpScratch: Float32Array;
  readonly prevVp: Float32Array;
  readonly prevCamPos: Float32Array;
  readonly prevJitter: Float32Array;
  hasPrevCamera: boolean;
  temporalPhase: number;
}

function createDeferredSsrScratch(maxResolvedMips: number): DeferredSsrScratchState {
  const viewUboF32 = new Float32Array(KERNEL_SSR_VIEW_UBO_BYTES / 4);
  const tempParamsBuf = new ArrayBuffer(SSR_TEMPORAL_PARAMS_BYTES);
  const mipCountU32 = new Uint32Array([Math.max(1, maxResolvedMips), 0, 0, 0]);
  return {
    viewUboF32,
    viewUboBytes: new Uint8Array(viewUboF32.buffer),
    tempParamsU32: new Uint32Array(tempParamsBuf),
    tempParamsF32: new Float32Array(tempParamsBuf),
    tempParamsBytes: new Uint8Array(tempParamsBuf),
    mipCountU32,
    mipCountBytes: new Uint8Array(mipCountU32.buffer),
    invVpScratch: new Float32Array(16),
    prevVp: new Float32Array(16),
    prevCamPos: new Float32Array(3),
    prevJitter: new Float32Array(2),
    hasPrevCamera: false,
    temporalPhase: 0,
  };
}

interface DeferredSsrSelectedShaders {
  readonly trace: ShaderProgramId;
  readonly temporal: ShaderProgramId;
  readonly reflectionMip: ShaderProgramId;
  readonly compose: ShaderProgramId;
}

function pickCompactShader(
  compact: boolean,
  compactShader: ShaderProgramId | undefined,
  standardShader: ShaderProgramId,
): ShaderProgramId {
  return compact && compactShader !== undefined && compactShader !== 0
    ? compactShader
    : standardShader;
}

function selectDeferredSsrShaders(
  shaders: KernelDeferredSsrShaders,
  useCompute: boolean,
  compact: boolean,
): DeferredSsrSelectedShaders {
  if (useCompute) {
    return {
      trace: pickCompactShader(compact, shaders.traceComputeCompact, shaders.traceCompute),
      temporal: pickCompactShader(compact, shaders.temporalComputeCompact, shaders.temporalCompute),
      reflectionMip: shaders.reflectionMipCompute,
      compose: pickCompactShader(compact, shaders.composeAdditiveCompact, shaders.composeAdditive),
    };
  }
  const traceBase = shaders.traceFragment ?? (0 as ShaderProgramId);
  const temporalBase = shaders.temporalFragment ?? (0 as ShaderProgramId);
  const composeBase = shaders.composeFragment ?? shaders.composeAdditive;
  return {
    trace: pickCompactShader(compact, shaders.traceFragmentCompact, traceBase),
    temporal: pickCompactShader(compact, shaders.temporalFragmentCompact, temporalBase),
    reflectionMip: shaders.reflectionMipFragment ?? (0 as ShaderProgramId),
    compose: pickCompactShader(compact, shaders.composeFragmentCompact, composeBase),
  };
}

function addSsrReflectionMipChain(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  resolvedMipViews: readonly KernelGraphTextureViewHandle[],
  fullW: number,
  fullH: number,
  maxResolvedMips: number,
  useCompute: boolean,
  mipShader: ShaderProgramId,
): Result<void, KernelError> {
  let mipW = fullW;
  let mipH = fullH;
  let previousRef: KernelGraphTextureRef = resolvedMipViews[0] as KernelGraphTextureViewHandle;
  for (let m = 1; m < maxResolvedMips; m++) {
    mipW = Math.max(1, Math.floor(mipW / 2));
    mipH = Math.max(1, Math.floor(mipH / 2));
    const dw = mipW;
    const dh = mipH;
    const srcMip = resolvedMipViews[m - 1] as KernelGraphTextureViewHandle;
    const dstMip = resolvedMipViews[m] as KernelGraphTextureViewHandle;
    const passName = `ssr-reflection-mip-${m}`;
    if (useCompute) {
      let mipBg: BindingSetId = 0 as BindingSetId;
      const mipPass = builder.addComputePass(passName, {
        when: (frame) => !frame.compositeOnly,
        textureReads: [srcMip],
        textureWrites: [dstMip],
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcMip);
          res.bindTexture(b, 1, dstMip);
          mipBg = b.finish();
        },
        encode(pass) {
          if (mipBg === 0) return;
          pass.dispatch(mipShader, mipBg, 0, 0, Math.ceil(dw / 8), Math.ceil(dh / 8), 1);
        },
      });
      if (!mipPass.ok) return mipPass;
      continue;
    }
    // WebGL2 / non-compute odd-mip scratch + copy alternation (zero same-texture mip feedback loop).
    const srcRef = previousRef;
    const useScratch = isOddMipScratchLevel(m);
    let target: KernelGraphTextureRef = dstMip;
    let scratchTex: KernelGraphTextureHandle | undefined;
    if (useScratch) {
      const scratchRes = builder.createTexture(`${passName}.scratch`, {
        format: 'rgba16float',
        width: dw,
        height: dh,
      });
      if (!scratchRes.ok) return scratchRes;
      scratchTex = scratchRes.value;
      target = scratchTex;
    }
    let mipBg: BindingSetId = 0 as BindingSetId;
    const mipPass = builder.addRasterPass(passName, {
      when: (frame) => !frame.compositeOnly,
      reads: [srcRef],
      colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] }],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, srcRef);
        mipBg = b.finish();
      },
      encode(pass) {
        if (mipBg === 0) return;
        pass.drawFullscreen(mipShader, mipBg);
      },
    });
    if (!mipPass.ok) return mipPass;
    previousRef = target;
    if (scratchTex !== undefined) {
      const copyRes = builder.addCopyTexturePass(`${passName}.publish`, {
        when: (frame) => !frame.compositeOnly,
        source: scratchTex,
        destination: dstMip,
        width: dw,
        height: dh,
      });
      if (!copyRes.ok) return copyRes;
    }
  }
  return ok(undefined);
}

interface DeferredSsrGraphTextures {
  readonly traceTex: KernelGraphTextureHandle;
  readonly reactivityTex: KernelGraphTextureHandle;
  readonly resolvedTex: KernelGraphTextureHandle;
  readonly resolvedMipViews: readonly KernelGraphTextureViewHandle[];
  readonly resolvedAllMips: KernelGraphTextureViewHandle;
  readonly colorHistRead: KernelGraphTextureHandle;
  readonly colorHistWrite: KernelGraphTextureHandle | undefined;
  readonly reflHistRead: KernelGraphTextureHandle;
  readonly reflHistWrite: KernelGraphTextureHandle;
  readonly surfaceHistRead: KernelGraphTextureHandle;
  readonly surfaceHistWrite: KernelGraphTextureHandle;
  readonly isColorHistValid: () => boolean;
  readonly isTemporalHistValid: () => boolean;
}

function addDeferredSsrHitColorInput(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
  hitColorW: number,
  hitColorH: number,
  useCompute: boolean,
): Result<KernelGraphTextureHandle, KernelError> {
  if (options.hitColorHalf !== undefined) return ok(options.hitColorHalf);
  const hitColorRes = builder.createTexture('ssr-hit-color', {
    format: options.hdrFormat,
    width: hitColorW,
    height: hitColorH,
  });
  if (!hitColorRes.ok) return hitColorRes;
  const hitColor = hitColorRes.value;
  let hitDownBg: BindingSetId = 0 as BindingSetId;
  const passName = useCompute ? 'ssr-hit-color' : 'ssr-scene-color-downsample';
  const passRes = builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [options.hdrColor],
    colorAttachments: [
      { target: hitColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, options.hdrColor);
      b.bindSampler(1, frame.postSampler);
      hitDownBg = b.finish();
    },
    encode(pass) {
      if (hitDownBg === 0) return;
      pass.drawFullscreen(options.shaders.hitColorDownsample, hitDownBg);
    },
  });
  if (!passRes.ok) return passRes;
  return ok(hitColor);
}

function importSsrHistoryPair(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  namePrefix: string,
  format: GPUTextureFormat,
  width: number,
  height: number,
  resolveSlot: () => TemporalHistorySlot | undefined,
): Result<
  { readonly read: KernelGraphTextureHandle; readonly write: KernelGraphTextureHandle },
  KernelError
> {
  const readRes = builder.importTexture(
    `${namePrefix}-read`,
    { format, width, height },
    () => resolveSlot()?.read ?? (0 as TextureOrTempId),
  );
  if (!readRes.ok) return readRes;
  const writeRes = builder.importTexture(
    `${namePrefix}-write`,
    { format, width, height },
    () => resolveSlot()?.write ?? (0 as TextureOrTempId),
  );
  if (!writeRes.ok) return writeRes;
  return ok({ read: readRes.value, write: writeRes.value });
}

function createDeferredSsrGraphTextures(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
  dims: {
    readonly fullW: number;
    readonly fullH: number;
    readonly hitColorW: number;
    readonly hitColorH: number;
    readonly traceW: number;
    readonly traceH: number;
    readonly maxResolvedMips: number;
  },
  useCompute: boolean,
): Result<DeferredSsrGraphTextures, KernelError> {
  const { fullW, fullH, hitColorW, hitColorH, traceW, traceH, maxResolvedMips } = dims;
  const traceTexRes = builder.createTexture('ssr-trace', {
    format: 'rgba16float',
    width: traceW,
    height: traceH,
  });
  if (!traceTexRes.ok) return traceTexRes;
  const reactivityRes = builder.createTexture('ssr-hit-reactivity', {
    format: 'r32float',
    width: traceW,
    height: traceH,
  });
  if (!reactivityRes.ok) return reactivityRes;
  const resolvedRes = builder.createTexture('ssr-resolved', {
    format: 'rgba16float',
    width: fullW,
    height: fullH,
    mipLevelCount: maxResolvedMips,
  });
  if (!resolvedRes.ok) return resolvedRes;

  const resolvedTex = resolvedRes.value;
  const resolvedMipViews: KernelGraphTextureViewHandle[] = [];
  for (let m = 0; m < maxResolvedMips; m++) {
    resolvedMipViews.push(builder.view(resolvedTex, { baseMipLevel: m, mipLevelCount: 1 }));
  }
  const resolvedAllMips = builder.view(resolvedTex, {
    baseMipLevel: 0,
    mipLevelCount: maxResolvedMips,
  });

  const historyUsage = useCompute ? SSR_HISTORY_STORAGE_USAGE : SSR_HISTORY_RASTER_USAGE;
  let colorHistSlot: TemporalHistorySlot | undefined;
  let reflHistSlot: TemporalHistorySlot | undefined;
  let surfaceHistSlot: TemporalHistorySlot | undefined;

  const resolveColorHist = (): TemporalHistorySlot | undefined => {
    const r = options.historyPool.acquire('ssr-scene-color-history', {
      width: hitColorW,
      height: hitColorH,
      format: options.hdrFormat,
      usage: SSR_COLOR_HISTORY_USAGE,
      labelPrefix: 'ssr-scene-color-history-',
      seedZeros: true,
    });
    colorHistSlot = r.ok ? r.value : undefined;
    return colorHistSlot;
  };
  const resolveReflHist = (): TemporalHistorySlot | undefined => {
    const r = options.historyPool.acquire('ssr-history', {
      width: fullW,
      height: fullH,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: historyUsage,
      labelPrefix: 'ssr-history-',
      seedZeros: true,
    });
    reflHistSlot = r.ok ? r.value : undefined;
    return reflHistSlot;
  };
  const resolveSurfaceHist = (): TemporalHistorySlot | undefined => {
    const r = options.historyPool.acquire('ssr-surface', {
      width: fullW,
      height: fullH,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: historyUsage,
      labelPrefix: 'ssr-surface-',
      seedZeros: true,
    });
    surfaceHistSlot = r.ok ? r.value : undefined;
    return surfaceHistSlot;
  };

  let colorHistRead: KernelGraphTextureHandle;
  let colorHistWrite: KernelGraphTextureHandle | undefined;
  if (options.externalSceneColorHistory !== undefined) {
    colorHistRead = options.externalSceneColorHistory;
  } else {
    const pairRes = importSsrHistoryPair(
      builder,
      'ssr-scene-color-history',
      options.hdrFormat,
      hitColorW,
      hitColorH,
      resolveColorHist,
    );
    if (!pairRes.ok) return pairRes;
    colorHistRead = pairRes.value.read;
    colorHistWrite = pairRes.value.write;
  }

  const reflPairRes = importSsrHistoryPair(
    builder,
    'ssr-history',
    'rgba16float',
    fullW,
    fullH,
    resolveReflHist,
  );
  if (!reflPairRes.ok) return reflPairRes;
  const surfacePairRes = importSsrHistoryPair(
    builder,
    'ssr-surface',
    'rgba8unorm',
    fullW,
    fullH,
    resolveSurfaceHist,
  );
  if (!surfacePairRes.ok) return surfacePairRes;

  return ok({
    traceTex: traceTexRes.value,
    reactivityTex: reactivityRes.value,
    resolvedTex,
    resolvedMipViews,
    resolvedAllMips,
    colorHistRead,
    colorHistWrite,
    reflHistRead: reflPairRes.value.read,
    reflHistWrite: reflPairRes.value.write,
    surfaceHistRead: surfacePairRes.value.read,
    surfaceHistWrite: surfacePairRes.value.write,
    isColorHistValid: () =>
      options.externalSceneColorHistory !== undefined || colorHistSlot?.historyValid === true,
    isTemporalHistValid: () =>
      reflHistSlot?.historyValid === true && surfaceHistSlot?.historyValid === true,
  });
}

function addDeferredSsrTracePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
  tex: DeferredSsrGraphTextures,
  depthView: KernelGraphTextureViewHandle,
  hitColor: KernelGraphTextureHandle,
  scratch: DeferredSsrScratchState,
  activeTrace: ShaderProgramId,
  useCompute: boolean,
  fullW: number,
  fullH: number,
  traceW: number,
  traceH: number,
  traceScale: number,
): Result<void, KernelError> {
  const reads: KernelGraphTextureRef[] = [
    depthView,
    options.normalPacked,
    hitColor,
    options.hzb.pyramidView,
    options.reflectionFallback,
    options.sceneTemporal,
    tex.colorHistRead,
  ];
  if (options.compactMaterial !== undefined) reads.push(options.compactMaterial);

  let traceBg: BindingSetId = 0 as BindingSetId;
  const prepareTrace = (
    frame: KernelStandardPipelineFrame,
    res: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
  ): void => {
    const phase = frame.camera.jitterNdc !== undefined ? scratch.temporalPhase + 1 : 0;
    packSsrViewUbo(
      scratch.viewUboF32,
      frame,
      scratch.invVpScratch,
      scratch.prevVp,
      scratch.prevCamPos,
      scratch.hasPrevCamera,
      tex.isColorHistValid(),
      fullW,
      fullH,
      traceScale,
      phase,
    );
    const u = res.writeUniform(scratch.viewUboBytes);
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, u.offset, u.length);
    res.bindTexture(b, 1, depthView);
    res.bindTexture(b, 2, options.normalPacked);
    res.bindTexture(b, 3, hitColor);
    res.bindTexture(b, 4, options.hzb.pyramidView);
    res.bindTexture(b, 5, options.reflectionFallback);
    res.bindTexture(b, 6, options.sceneTemporal);
    res.bindTexture(b, 7, tex.colorHistRead);
    if (useCompute) {
      res.bindTexture(b, 8, tex.traceTex);
      res.bindTexture(b, 9, tex.reactivityTex);
    }
    if (options.compactMaterial !== undefined) {
      res.bindTexture(b, SSR_COMPACT_TRACE_MATERIAL_BINDING, options.compactMaterial);
    }
    traceBg = b.finish();
  };

  if (useCompute) {
    return builder.addComputePass('ssr-trace', {
      when: (frame) => !frame.compositeOnly,
      textureReads: reads,
      textureWrites: [tex.traceTex, tex.reactivityTex],
      prepare: prepareTrace,
      encode(pass) {
        if (traceBg === 0) return;
        pass.dispatch(activeTrace, traceBg, 0, 0, Math.ceil(traceW / 8), Math.ceil(traceH / 8), 1);
      },
    });
  }
  return builder.addRasterPass('ssr-trace', {
    when: (frame) => !frame.compositeOnly,
    reads,
    colorAttachments: [
      { target: tex.traceTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: tex.reactivityTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: prepareTrace,
    encode(pass) {
      if (traceBg === 0) return;
      pass.drawFullscreen(activeTrace, traceBg);
    },
  });
}

function addDeferredSsrTemporalPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
  tex: DeferredSsrGraphTextures,
  depthView: KernelGraphTextureViewHandle,
  scratch: DeferredSsrScratchState,
  activeTemporal: ShaderProgramId,
  useCompute: boolean,
  fullW: number,
  fullH: number,
): Result<void, KernelError> {
  const resolvedMip0 = tex.resolvedMipViews[0] as KernelGraphTextureViewHandle;
  const reads: KernelGraphTextureRef[] = [
    tex.traceTex,
    depthView,
    options.normalPacked,
    tex.reflHistRead,
    options.sceneTemporal,
    tex.surfaceHistRead,
    tex.reactivityTex,
  ];
  let temporalBg: BindingSetId = 0 as BindingSetId;
  const prepareTemporal = (
    frame: KernelStandardPipelineFrame,
    res: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
  ): void => {
    const histValid = scratch.hasPrevCamera && tex.isTemporalHistValid();
    const jitter = frame.camera.jitterNdc;
    const currJitterU = jitter !== undefined ? jitter[0] * 0.5 : 0;
    const currJitterV = jitter !== undefined ? -jitter[1] * 0.5 : 0;
    scratch.tempParamsU32[0] = histValid ? 1 : 0;
    scratch.tempParamsF32[1] = 0.9;
    scratch.tempParamsF32[2] = 0.1;
    scratch.tempParamsF32[3] = 0.9;
    scratch.tempParamsF32[4] = currJitterU;
    scratch.tempParamsF32[5] = currJitterV;
    scratch.tempParamsF32[6] = scratch.prevJitter[0] ?? 0;
    scratch.tempParamsF32[7] = scratch.prevJitter[1] ?? 0;

    const uParams = res.writeUniform(scratch.tempParamsBytes);
    const uView = res.writeUniform(scratch.viewUboBytes);
    const b = res.beginBindingSet();
    res.bindTexture(b, 0, tex.traceTex);
    res.bindTexture(b, 1, depthView);
    res.bindTexture(b, 2, options.normalPacked);
    res.bindTexture(b, 3, tex.reflHistRead);
    res.bindTexture(b, 4, options.sceneTemporal);
    b.bindUniformSlice(5, uParams.offset, uParams.length);
    b.bindUniformSlice(6, uView.offset, uView.length);
    res.bindTexture(b, 7, tex.surfaceHistRead);
    res.bindTexture(b, 8, tex.reactivityTex);
    if (useCompute) {
      res.bindTexture(b, 9, tex.reflHistWrite);
      res.bindTexture(b, 10, resolvedMip0);
      res.bindTexture(b, 11, tex.surfaceHistWrite);
    }
    temporalBg = b.finish();

    scratch.prevVp.set(frame.camera.viewProj);
    scratch.prevCamPos[0] = frame.camera.position[0];
    scratch.prevCamPos[1] = frame.camera.position[1];
    scratch.prevCamPos[2] = frame.camera.position[2];
    scratch.prevJitter[0] = currJitterU;
    scratch.prevJitter[1] = currJitterV;
    scratch.hasPrevCamera = true;
    scratch.temporalPhase = (scratch.temporalPhase + 1) & 0x7fff;
  };

  if (useCompute) {
    return builder.addComputePass('ssr-temporal', {
      when: (frame) => !frame.compositeOnly,
      textureReads: reads,
      textureWrites: [tex.reflHistWrite, resolvedMip0, tex.surfaceHistWrite],
      prepare: prepareTemporal,
      encode(pass) {
        if (temporalBg === 0) return;
        pass.dispatch(
          activeTemporal,
          temporalBg,
          0,
          0,
          Math.ceil(fullW / 8),
          Math.ceil(fullH / 8),
          1,
        );
      },
    });
  }
  return builder.addRasterPass('ssr-temporal', {
    when: (frame) => !frame.compositeOnly,
    reads,
    colorAttachments: [
      { target: tex.reflHistWrite, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: tex.surfaceHistWrite, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      { target: resolvedMip0, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: prepareTemporal,
    encode(pass) {
      if (temporalBg === 0) return;
      pass.drawFullscreen(activeTemporal, temporalBg);
    },
  });
}

function addDeferredSsrComposePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
  tex: DeferredSsrGraphTextures,
  scratch: DeferredSsrScratchState,
  activeCompose: ShaderProgramId,
  useCompute: boolean,
): Result<void, KernelError> {
  const composeReads: KernelGraphTextureRef[] = [
    tex.resolvedAllMips,
    options.reflectionFallback,
    options.specularResponse,
    options.normalPacked,
  ];
  if (options.compactMaterial !== undefined) composeReads.push(options.compactMaterial);
  let composeBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssr-compose', {
    when: (frame) => !frame.compositeOnly,
    reads: composeReads,
    colorAttachments: [{ target: options.hdrColor, loadOp: 'load', storeOp: 'store' }],
    prepare(frame, res) {
      const uView = res.writeUniform(scratch.viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, tex.resolvedAllMips);
      res.bindTexture(b, 1, options.reflectionFallback);
      res.bindTexture(b, 2, options.specularResponse);
      res.bindTexture(b, 3, options.normalPacked);
      b.bindSampler(4, frame.postSampler);
      b.bindUniformSlice(5, uView.offset, uView.length);
      if (!useCompute) {
        const uMip = res.writeUniform(scratch.mipCountBytes);
        b.bindUniformSlice(SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING, uMip.offset, uMip.length);
      }
      if (options.compactMaterial !== undefined) {
        res.bindTexture(b, SSR_COMPACT_COMPOSE_MATERIAL_BINDING, options.compactMaterial);
      }
      composeBg = b.finish();
    },
    encode(pass) {
      if (composeBg === 0) return;
      pass.setShaderPipeline(activeCompose, 0, 2, 0);
      pass.setBindGroup(0, composeBg);
      pass.draw(3, 1, 0, 0);
    },
  });
}

/**
 * Installs the full deferred HZB SSR pipeline onto `KernelRenderGraph` (compute OR WebGL2
 * `PORTABLE_FRAGMENT` fallback), supporting compact `standard-gbuffer/4` (`gbuffer-b` at
 * `@binding(14)` and `@binding(7)`), `hdrFormat`-matched history, and `secondary-reactivity`
 * publication for Wave C TSR/TAA.
 */
export function addKernelDeferredSsrPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsrOptions,
): Result<void, KernelError> {
  const { shaders } = options;
  const useCompute =
    options.execution !== 'fragment' &&
    shaders.traceCompute !== 0 &&
    shaders.temporalCompute !== 0 &&
    shaders.reflectionMipCompute !== 0;
  const active = selectDeferredSsrShaders(
    shaders,
    useCompute,
    options.compactMaterial !== undefined,
  );
  if (active.trace === 0 || active.temporal === 0 || active.compose === 0) {
    return ok(undefined);
  }

  const fullW = Math.max(1, options.width | 0);
  const fullH = Math.max(1, options.height | 0);
  const hitColorW = Math.max(1, Math.floor(fullW / 2));
  const hitColorH = Math.max(1, Math.floor(fullH / 2));
  const traceScale = options.traceScale ?? 1.0;
  const traceW = Math.max(1, Math.floor(fullW * traceScale));
  const traceH = Math.max(1, Math.floor(fullH * traceScale));
  const maxResolvedMips = Math.max(
    1,
    Math.min(SSR_REFLECTION_MAX_MIPS, Math.floor(Math.log2(Math.max(fullW, fullH))) + 1),
  );

  // Pass 1: External `post-scene-color-half` or half-res linear downsample at `hdrFormat`
  const hitColorRes = addDeferredSsrHitColorInput(
    builder,
    options,
    hitColorW,
    hitColorH,
    useCompute,
  );
  if (!hitColorRes.ok) return hitColorRes;

  const texRes = createDeferredSsrGraphTextures(
    builder,
    options,
    { fullW, fullH, hitColorW, hitColorH, traceW, traceH, maxResolvedMips },
    useCompute,
  );
  if (!texRes.ok) return texRes;
  const tex = texRes.value;
  const depthView = builder.view(options.mainDepth, { aspect: 'depth-only' });
  const scratch = createDeferredSsrScratch(maxResolvedMips);

  // Pass 2: HZB SSR trace (compute OR 2-MRT portable fragment)
  const traceRes = addDeferredSsrTracePass(
    builder,
    options,
    tex,
    depthView,
    hitColorRes.value,
    scratch,
    active.trace,
    useCompute,
    fullW,
    fullH,
    traceW,
    traceH,
    traceScale,
  );
  if (!traceRes.ok) return traceRes;

  // Pass 3: Fixed-lattice temporal SSR resolve (compute OR 3-MRT portable fragment)
  const tempRes = addDeferredSsrTemporalPass(
    builder,
    options,
    tex,
    depthView,
    scratch,
    active.temporal,
    useCompute,
    fullW,
    fullH,
  );
  if (!tempRes.ok) return tempRes;

  // Pass 4: Roughness reflection mip chain (compute OR WebGL2 odd-mip scratch+copy)
  if (active.reflectionMip !== 0) {
    const mipRes = addSsrReflectionMipChain(
      builder,
      tex.resolvedMipViews,
      fullW,
      fullH,
      maxResolvedMips,
      useCompute,
      active.reflectionMip,
    );
    if (!mipRes.ok) return mipRes;
  }

  // Pass 5: Additive SSR composition directly onto `hdrColor`
  const composeRes = addDeferredSsrComposePass(
    builder,
    options,
    tex,
    scratch,
    active.compose,
    useCompute,
  );
  if (!composeRes.ok) return composeRes;

  // Pass 6: Capture half-res linear scene color history at `hdrFormat` unless deferred/external
  if (tex.colorHistWrite !== undefined && options.deferHistoryCapture !== true) {
    const snapRes = addKernelSsrSceneColorHistoryCapturePass(builder, {
      label: 'ssr-scene-color-history',
      source: options.historySource ?? options.hdrColor,
      destination: tex.colorHistWrite,
      downsampleShader: shaders.hitColorDownsample,
    });
    if (!snapRes.ok) return snapRes;
  }

  // Publish `secondary-reactivity` (both canonical key and alias) for Wave C TSR/TAA.
  const secondaryReactivity = tex.surfaceHistWrite;
  options.targets?.setExtra?.(SSR_SECONDARY_REACTIVITY_EXTRA_SLOT, secondaryReactivity);
  options.targets?.setExtra?.(SSR_SECONDARY_REACTIVITY_ALIAS_SLOT, secondaryReactivity);
  options.onOutput?.({
    secondaryReactivity,
    secondaryReactivitySurface: { width: fullW, height: fullH, format: 'rgba8unorm' },
    hitReactivity: tex.reactivityTex,
    resolved: tex.resolvedTex,
    sceneColorHistoryWrite: tex.colorHistWrite,
    execution: useCompute ? 'compute' : 'fragment',
  });

  return ok(undefined);
}

// ---------------------------------------------------------------------------
// Forward Inline SSR (#5615) History Helper & Legacy Forward Feature Bridge
// ---------------------------------------------------------------------------

export interface KernelForwardInlineSsrHistoryHandles {
  readonly read: KernelGraphTextureHandle;
  readonly write: KernelGraphTextureHandle;
  readonly isHistoryValid: () => boolean;
}

/**
 * Imports a ping-pong half-res linear HDR history pair at `hdrFormat` (never hardcoded
 * `rgba16float`, fixing `CAP-P0-11`) for `#5615` Inline Forward SSR (`ssr-forward.wgsl`).
 */
const FORWARD_INLINE_SSR_HISTORY_SLOT = 'forward-inline-ssr-scene-color-history';

export function importKernelForwardInlineSsrHistory(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  historyPool: TemporalHistoryPool,
  hdrFormat: GPUTextureFormat,
  key = FORWARD_INLINE_SSR_HISTORY_SLOT,
): Result<KernelForwardInlineSsrHistoryHandles, KernelError> {
  let slot: TemporalHistorySlot | undefined;
  const resolve = (frame: KernelStandardPipelineFrame): TemporalHistorySlot | undefined => {
    const hw = Math.max(1, Math.floor(frame.width / 2));
    const hh = Math.max(1, Math.floor(frame.height / 2));
    const r = historyPool.acquire(key, {
      width: hw,
      height: hh,
      format: hdrFormat,
      usage: SSR_COLOR_HISTORY_USAGE,
      labelPrefix: 'ssr-inline-history-',
      seedZeros: true,
    });
    slot = r.ok ? r.value : undefined;
    return slot;
  };
  const readRes = builder.importTexture(
    `${key}-read`,
    { format: hdrFormat },
    (frame) => resolve(frame)?.read ?? (0 as TextureOrTempId),
  );
  if (!readRes.ok) return readRes;
  const writeRes = builder.importTexture(
    `${key}-write`,
    { format: hdrFormat },
    (frame) => resolve(frame)?.write ?? (0 as TextureOrTempId),
  );
  if (!writeRes.ok) return writeRes;
  return ok({
    read: readRes.value,
    write: writeRes.value,
    isHistoryValid: () => slot?.historyValid === true,
  });
}

export interface SsrKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly mode?: 'inline-bridge' | 'post-opaque' | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxDistance?: number | undefined;
  readonly maxRoughness?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SsrKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

function packForwardFeatureSsrUbos(
  viewUboF32: Float32Array,
  extraUboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  options: SsrKernelFeatureOptions,
  invVpScratch: Float32Array,
  invViewScratch: Float32Array,
  prevVp: Float32Array,
  prevCamPos: Float32Array,
  hasPrevCamera: boolean,
  useHist: boolean,
): void {
  const vp = frame.camera.viewProj;
  kernelMat4Invert(vp, invVpScratch);
  if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
    kernelMat4Invert(frame.camera.view, invViewScratch);
  } else {
    invViewScratch.set(IDENTITY_MAT4);
  }
  const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);

  viewUboF32.set(vp, 0);
  viewUboF32.set(invVpScratch, 16);
  viewUboF32.set(hasPrevCamera ? prevVp : vp, 32);
  viewUboF32.set(vp, 48);
  viewUboF32[64] = near;
  viewUboF32[65] = far;
  viewUboF32[66] = isOrtho;
  viewUboF32[67] = 0;
  viewUboF32[68] = frame.camera.position[0];
  viewUboF32[69] = frame.camera.position[1];
  viewUboF32[70] = frame.camera.position[2];
  viewUboF32[71] = Math.max(1, frame.width);
  viewUboF32[72] = hasPrevCamera ? (prevCamPos[0] ?? 0) : frame.camera.position[0];
  viewUboF32[73] = hasPrevCamera ? (prevCamPos[1] ?? 0) : frame.camera.position[1];
  viewUboF32[74] = hasPrevCamera ? (prevCamPos[2] ?? 0) : frame.camera.position[2];
  viewUboF32[75] = useHist ? 1 : 0;
  viewUboF32[76] = Math.max(0.5, options.maxDistance ?? 24.0);
  viewUboF32[77] = Math.max(0.01, options.thickness ?? 0.08);
  viewUboF32[78] = Math.max(0.05, options.maxRoughness ?? 0.55);
  viewUboF32[79] = 3.0;
  viewUboF32[80] = 1.0;
  viewUboF32[81] = 24;
  viewUboF32[82] = 1;
  viewUboF32[83] = 0;
  viewUboF32[84] = Math.max(1, frame.height);
  viewUboF32[85] = 0;
  viewUboF32[86] = 0;
  viewUboF32[87] = 0;

  extraUboF32.set(invViewScratch, 0);
  extraUboF32[16] = options.intensity ?? 1.0;
  extraUboF32[17] =
    frame.gbufferNormalMode === 'view-packed' ? 1 : frame.gbufferNormalMode === 'world' ? 2 : 0;
  extraUboF32[18] = useHist ? 1 : 0;
  extraUboF32[19] = 0;
}

/**
 * Creates an HZB-accelerated Screen-Space Reflections (`SsrKernelFeature`).
 * - In `'inline-bridge'` mode or when `#5615` Inline Forward SSR owns reflections, acts as a clean no-op.
 * - Keeps MSAA depth shader registration lazy (WebGL2 safe) and matches `hdrFormat` on history (`CAP-P0-11`).
 */
export function createSsrKernelFeature(
  assets: KernelAssetApi,
  options: SsrKernelFeatureOptions = {},
): Result<SsrKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.ssr';
  const supportsCompute = options.supportsCompute ?? true;
  const allowMsaaDepth = options.supportsMsaaDepth ?? supportsCompute;

  if (options.mode === 'inline-bridge') {
    return ok({
      feature: {
        name: prefix,
        stage: options.stage ?? 'after-opaque',
        enabled: options.enabled ?? true,
        install: () => ok(undefined),
      },
      dispose() {
        // Inline Forward SSR (#5615) is owned by BasePass + shared pre-opaque HZB.
      },
    });
  }

  const hzbShadersRes = createKernelDepthPyramidShaders(
    assets,
    supportsCompute,
    supportsCompute,
    allowMsaaDepth,
  );
  if (!hzbShadersRes.ok) return hzbShadersRes;
  const hzbShaders = hzbShadersRes.value;

  const fwdRes = assets.registerShaderProgram({
    code: SSR_FORWARD_HZB_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.hzb-forward`,
  });
  if (!fwdRes.ok) {
    destroyKernelDepthPyramidShaders(assets, hzbShaders);
    return fwdRes;
  }

  const downRes = assets.registerShaderProgram({
    code: SSR_HIT_COLOR_DOWNSAMPLE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.history-downsample`,
  });
  if (!downRes.ok) {
    destroyKernelDepthPyramidShaders(assets, hzbShaders);
    assets.destroyShaderProgram(fwdRes.value);
    return downRes;
  }

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.sampler`,
  });
  if (!samplerRes.ok) {
    destroyKernelDepthPyramidShaders(assets, hzbShaders);
    assets.destroyShaderProgram(fwdRes.value);
    assets.destroyShaderProgram(downRes.value);
    return samplerRes;
  }

  const traceShader: ShaderProgramId = fwdRes.value;
  let traceMsaaShader: ShaderProgramId | undefined;
  let msaaAttempted = false;
  const resolveTraceMsaaShader = (frame: KernelStandardPipelineFrame): ShaderProgramId => {
    if (!allowMsaaDepth || !frame.supportsScene4Bgl) return traceShader;
    if (!msaaAttempted) {
      msaaAttempted = true;
      const msaaRes = assets.registerShaderProgram({
        code: SSR_FORWARD_HZB_MSAA_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [hdrFormat],
        label: `${prefix}.hzb-forward.msaa`,
      });
      if (msaaRes.ok) traceMsaaShader = msaaRes.value;
    }
    return traceMsaaShader ?? traceShader;
  };
  const downsampleShader: ShaderProgramId = downRes.value;
  const linearSampler: SamplerId = samplerRes.value;

  const viewUboF32 = new Float32Array(KERNEL_SSR_VIEW_UBO_BYTES / 4);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const extraUboF32 = new Float32Array(20);
  const extraUboBytes = new Uint8Array(extraUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const prevCamPos = new Float32Array(3);
  let hasPrevCamera = false;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.extras?.forwardInlineSsrActive !== undefined) {
        return ok(undefined);
      }
      const gbufNormal = targets.extras?.gbufNormal;
      const gbufRough = targets.extras?.gbufRoughness;
      if (targets.sceneDepth === undefined || gbufNormal === undefined || gbufRough === undefined) {
        return ok(undefined);
      }

      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });

      let hzbTex = targets.extras?.[SHARED_VIEW_HZB_EXTRA_KEY];
      if (hzbTex === undefined) {
        const extent = targets.sceneExtent;
        const hzbRes = addKernelDepthPyramidPasses(builder, {
          label: SHARED_VIEW_HZB_EXTRA_KEY,
          depth: targets.sceneDepth,
          ...(extent === undefined ? {} : { width: extent.width, height: extent.height }),
          mipLevelLimit: FORWARD_INLINE_SSR_HZB_MIPS,
          supportsCompute,
          shaders: hzbShaders,
          targets: targets as MutableKernelPipelineTargets,
        });
        if (!hzbRes.ok) return hzbRes;
        hzbTex = hzbRes.value.texture;
        targets.setExtra?.(SHARED_VIEW_HZB_EXTRA_KEY, hzbTex);
      }

      const outRes = builder.createTexture(`${prefix}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let histHandles: KernelForwardInlineSsrHistoryHandles | undefined;
      if (options.historyPool !== undefined) {
        const histRes = importKernelForwardInlineSsrHistory(
          builder,
          options.historyPool,
          hdrFormat,
          `${prefix}.scene-color-history`,
        );
        if (!histRes.ok) return histRes;
        histHandles = histRes.value;
      }

      let bgId: BindingSetId = 0 as BindingSetId;
      const reads: KernelGraphTextureRef[] = [srcColor, depthView, hzbTex, gbufNormal, gbufRough];
      if (histHandles !== undefined) reads.push(histHandles.read);

      const passRes = builder.addRasterPass(`${prefix}.trace`, {
        reads,
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const useHist = hasPrevCamera && (histHandles?.isHistoryValid() ?? false);
          packForwardFeatureSsrUbos(
            viewUboF32,
            extraUboF32,
            frame,
            options,
            invVpScratch,
            invViewScratch,
            prevVp,
            prevCamPos,
            hasPrevCamera,
            useHist,
          );
          const uView = res.writeUniform(viewUboBytes);
          const uExtra = res.writeUniform(extraUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uView.offset, uView.length);
          b.bindUniformSlice(1, uExtra.offset, uExtra.length);
          res.bindTexture(b, 2, srcColor);
          res.bindTexture(b, 3, depthView);
          res.bindTexture(b, 4, hzbTex);
          res.bindTexture(b, 5, gbufNormal);
          res.bindTexture(b, 6, gbufRough);
          res.bindTexture(b, 7, histHandles?.read ?? srcColor);
          bgId = b.finish();

          prevVp.set(frame.camera.viewProj);
          prevCamPos[0] = frame.camera.position[0];
          prevCamPos[1] = frame.camera.position[1];
          prevCamPos[2] = frame.camera.position[2];
          hasPrevCamera = true;
        },
        encode: (pass, frame) => {
          if (bgId === 0) return;
          const shader = frame.sampleCount === 4 ? resolveTraceMsaaShader(frame) : traceShader;
          pass.drawFullscreen(shader, bgId);
        },
      });
      if (!passRes.ok) return passRes;

      if (histHandles !== undefined) {
        const snapRes = addKernelSsrSceneColorHistoryCapturePass(builder, {
          label: `${prefix}.history-snapshot`,
          source: outRes.value,
          destination: histHandles.write,
          downsampleShader,
          sampler: linearSampler,
        });
        if (!snapRes.ok) return snapRes;
      }

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    dispose() {
      if (disposed) return;
      disposed = true;
      destroyKernelDepthPyramidShaders(assets, hzbShaders);
      assets.destroyShaderProgram(traceShader);
      if (traceMsaaShader !== undefined) {
        assets.destroyShaderProgram(traceMsaaShader);
        traceMsaaShader = undefined;
      }
      assets.destroyShaderProgram(downsampleShader);
      assets.destroySampler(linearSampler);
    },
  });
}
