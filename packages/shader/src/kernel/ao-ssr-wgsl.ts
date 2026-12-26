import { GTAO_SLICE_INTEGRAL_WGSL } from '../embedded-wgsl.js';
import {
  buildForwardSsaoUpsampleWgsl,
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
  HDRP_SCREEN_SSAO_COARSE_WGSL,
  HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
  SSR_COMPOSE_WGSL,
  SSR_REFLECTION_MIP_COMPUTE_WGSL,
  SSR_TEMPORAL_COMPUTE_WGSL,
  SSR_TRACE_COMPUTE_WGSL,
} from '../hzb-ssr-ssao-wgsl.js';
import { PIPELINE_WGSL_ASSETS } from './pipeline-wgsl-assets.js';

/** Authoritative binding 3 slot for texture_depth_multisampled_2d in MSAA HZB compute seed. */
export const DEPTH_PYRAMID_SEED_MSAA_BINDING = 3;

export const DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL = DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL.replace(
  '@group(0) @binding(0) var sourceDepthMultisampled : texture_depth_multisampled_2d;',
  PIPELINE_WGSL_ASSETS['culling/depth-pyramid/seed-msaa-binding3'].replaceAll(
    '__FX_TPL_0__',
    String(DEPTH_PYRAMID_SEED_MSAA_BINDING),
  ),
);

const DEPTH_PYRAMID_NDC_VERTEX_WGSL = PIPELINE_WGSL_ASSETS['culling/depth-pyramid/ndc-vertex'];

export function buildDepthPyramidFirstLevelNdcWgsl(msaa: boolean): string {
  return PIPELINE_WGSL_ASSETS['culling/depth-pyramid/fragment']
    .replaceAll('__FX_TPL_0__', String(DEPTH_PYRAMID_NDC_VERTEX_WGSL))
    .replaceAll('__FX_TPL_1__', String(msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'))
    .replaceAll('__FX_TPL_2__', String(msaa ? '' : ', 0'))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        msaa
          ? '      for (var s = 0; s < 4; s++) { farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), s)); }'
          : '      farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), 0));',
      ),
    );
}

export const DEPTH_PYRAMID_NEXT_LEVEL_NDC_WGSL = PIPELINE_WGSL_ASSETS[
  'culling/depth-pyramid/next-level-ndc'
].replaceAll('__FX_TPL_0__', String(DEPTH_PYRAMID_NDC_VERTEX_WGSL));

export function toCompactAoNormalLayoutWgsl(wgsl: string): string {
  return wgsl.replace(
    'const standardSceneNormalLayout : u32 = 1u;',
    'const standardSceneNormalLayout : u32 = 2u;',
  );
}

export function toPortableGtaoRasterWgsl(wgsl: string, supportsCompute: boolean): string {
  if (supportsCompute) return wgsl;
  return wgsl.replace(
    'textureNumLevels(ssaoFurthestDepth)',
    'max(u32(screenSsao.sourceExtent.z), 1u)',
  );
}

function buildScreenSsaoFullDepthWgsl(): string {
  const withoutNormalBinding = HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL.replace(
    '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;\n',
    '',
  ).replace(
    '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
    '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  );
  const withoutNormalData = withoutNormalBinding.replace(
    /fn screenSsaoNormalData\([\s\S]*?\n\}\n/,
    '',
  );
  const entryStart = withoutNormalData.indexOf('@fragment\nfn fs_ssao_full_normal(');
  const body = entryStart >= 0 ? withoutNormalData.slice(0, entryStart) : withoutNormalData;
  return PIPELINE_WGSL_ASSETS['ao/hdrp/fs-ssao-full-depth'].replaceAll(
    '__FX_TPL_0__',
    String(body),
  );
}

export const HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL = buildScreenSsaoFullDepthWgsl();

// The scaled and device-HZB passes share reconstruction, sampling and response with full-size SSAO.
export type ForwardSsaoHzbEncoding = 'view' | 'device';

function applyForwardSsaoHzbEncoding(wgsl: string, encoding: ForwardSsaoHzbEncoding): string {
  return encoding === 'device'
    ? wgsl.replace(
        'let delta = screenSsaoPositionAtDistance(uv, distance) - center;',
        'let delta = screenSsaoPosition(uv, distance) - center;',
      )
    : wgsl;
}

export function buildFullDepthForwardSsaoWgsl(encoding: ForwardSsaoHzbEncoding = 'view'): string {
  return applyForwardSsaoHzbEncoding(HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL, encoding);
}

export function buildFullDepthForwardSsaoUpsampleWgsl(
  encoding: ForwardSsaoHzbEncoding = 'view',
): string {
  return applyForwardSsaoHzbEncoding(HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL, encoding);
}

export function buildCoarseForwardSsaoWgsl(encoding: ForwardSsaoHzbEncoding = 'view'): string {
  return applyForwardSsaoHzbEncoding(HDRP_SCREEN_SSAO_COARSE_WGSL, encoding);
}

export function buildScaledForwardSsaoWgsl(encoding: ForwardSsaoHzbEncoding = 'view'): string {
  // Inline SSR shares a reverse-Z pyramid. Only its taps need unprojection.
  // The center and packed bilateral weights stay in positive view distance.
  const source = applyForwardSsaoHzbEncoding(HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL, encoding);
  return `${source}\n${PIPELINE_WGSL_ASSETS['ao/hdrp/fs-ssao-scaled-depth']}`;
}

export function buildScaledForwardSsaoResolveWgsl(): string {
  return buildForwardSsaoUpsampleWgsl(PIPELINE_WGSL_ASSETS['ao/hdrp/fs-ssao-upsample']);
}

const GTAO_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['ao/gtao/fullscreen-vs'];

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

export function buildGtaoHorizonWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthLoad = 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(gtao_depth))'
    : 'vec2<i32>(textureDimensions(gtao_depth, 0))';
  return PIPELINE_WGSL_ASSETS['ao/gtao/depth-dims-load-depth-px']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthLoad))
    .replaceAll('__FX_TPL_3__', String(GTAO_SLICE_INTEGRAL_WGSL))
    .replaceAll('__FX_TPL_4__', String(depthDims));
}

export function buildGtaoDenoiseWgsl(axis: 'horizontal' | 'vertical'): string {
  const isHorizontal = axis === 'horizontal';
  const stepExpr = isHorizontal ? 'vec2<i32>(1, 0)' : 'vec2<i32>(0, 1)';
  const bgReturn = isHorizontal
    ? 'return vec4<f32>(1.0, 1e4, 0.0, 1.0);'
    : 'return vec4<f32>(1.0, 1.0, 1.0, select(1.0, 1e4, u_denoise.params.z > 0.5));';
  const finalReturn = isHorizontal
    ? 'return vec4<f32>(filtered, c_z, 0.0, 1.0);'
    : PIPELINE_WGSL_ASSETS['ao/gtao/final-return'].trim();
  const historyBindingDecl = isHorizontal
    ? ''
    : '@group(0) @binding(2) var gtao_history: texture_2d<f32>;';
  return PIPELINE_WGSL_ASSETS['ao/gtao/history-binding-decl']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(historyBindingDecl))
    .replaceAll('__FX_TPL_2__', String(bgReturn))
    .replaceAll('__FX_TPL_3__', String(stepExpr))
    .replaceAll('__FX_TPL_4__', String(finalReturn));
}

export const GTAO_DENOISE_H_WGSL = buildGtaoDenoiseWgsl('horizontal');
export const GTAO_DENOISE_V_WGSL = buildGtaoDenoiseWgsl('vertical');

export function buildGtaoApplyWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(scene_depth))'
    : 'vec2<i32>(textureDimensions(scene_depth, 0))';
  return PIPELINE_WGSL_ASSETS['ao/gtao/depth-dims-gtao-multi-bounce']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims));
}

export const SSR_COMPACT_TRACE_MATERIAL_BINDING = 14;
export const SSR_COMPACT_COMPOSE_MATERIAL_BINDING = 7;
export const SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING = 6;

const SSR_FULLSCREEN_VS_WGSL = PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/ssr-fullscreen-vs'];

function buildSsrTraceCompactComputeWgsl(): string {
  const withCompact = toCompactAoNormalLayoutWgsl(SSR_TRACE_COMPUTE_WGSL).replace(
    '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
    PIPELINE_WGSL_ASSETS[
      'reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute'
    ].replaceAll('__FX_TPL_0__', String(SSR_COMPACT_TRACE_MATERIAL_BINDING)),
  );
  return PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/with-compact-ssr-trace-compact'].replaceAll(
    '__FX_TPL_0__',
    String(withCompact),
  );
}

function buildSsrTraceFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactAoNormalLayoutWgsl(SSR_TRACE_COMPUTE_WGSL) : SSR_TRACE_COMPUTE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
      PIPELINE_WGSL_ASSETS[
        'reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute'
      ].replaceAll('__FX_TPL_0__', String(SSR_COMPACT_TRACE_MATERIAL_BINDING)),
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
    ? PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/ssr-trace-fragment-compact']
    : PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/ssr-trace-fragment'];
  return `${body}\n${SSR_FULLSCREEN_VS_WGSL}\n${fsEntry}\n`;
}

function buildSsrTemporalFragmentWgsl(compact: boolean): string {
  let wgsl = compact
    ? toCompactAoNormalLayoutWgsl(SSR_TEMPORAL_COMPUTE_WGSL)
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
  return PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/ssr-temporal-fragment']
    .replaceAll('__FX_TPL_0__', String(body))
    .replaceAll('__FX_TPL_1__', String(SSR_FULLSCREEN_VS_WGSL));
}

function buildSsrReflectionMipFragmentWgsl(): string {
  const withoutStorage = SSR_REFLECTION_MIP_COMPUTE_WGSL.replace(
    '@group(0) @binding(1) var resolvedOutput : texture_storage_2d<rgba16float, write>;\n',
    '',
  );
  const cut = withoutStorage.indexOf('@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(');
  const body = cut >= 0 ? withoutStorage.slice(0, cut) : withoutStorage;
  return PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/ssr-reflection-mip-fragment']
    .replaceAll('__FX_TPL_0__', String(body))
    .replaceAll('__FX_TPL_1__', String(SSR_FULLSCREEN_VS_WGSL));
}

function buildSsrComposeCompactWgsl(): string {
  const wgsl = toCompactAoNormalLayoutWgsl(SSR_COMPOSE_WGSL).replace(
    '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
    PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/build-ssr-compose-compact'].replaceAll(
      '__FX_TPL_0__',
      String(SSR_COMPACT_COMPOSE_MATERIAL_BINDING),
    ),
  );
  return PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/fs-ssr-compose-compact'].replaceAll(
    '__FX_TPL_0__',
    String(wgsl),
  );
}

function buildSsrComposeFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactAoNormalLayoutWgsl(SSR_COMPOSE_WGSL) : SSR_COMPOSE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
      PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/build-ssr-compose-compact'].replaceAll(
        '__FX_TPL_0__',
        String(SSR_COMPACT_COMPOSE_MATERIAL_BINDING),
      ),
    );
  }
  wgsl = wgsl
    .replace(
      '@group(0) @binding(5) var<uniform> view : View;\n',
      PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/build-ssr-compose-fragment'].replaceAll(
        '__FX_TPL_0__',
        String(SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING),
      ),
    )
    .replace('return textureNumLevels(radiance);', 'return max(reflectionMipCount.x, 1u);')
    .replace('@vertex fn vs_ssr_compose(', '@vertex fn vs_ssr_compose_fragment(')
    .replace('@fragment fn fs_ssr_compose(', '@fragment fn fs_ssr_compose_fragment(');
  if (compact) {
    wgsl = PIPELINE_WGSL_ASSETS['reflections/hzb-ssr/fs-ssr-compose-fragment-compact'].replaceAll(
      '__FX_TPL_0__',
      String(wgsl),
    );
  }
  return wgsl;
}

export const SSR_TRACE_COMPACT_COMPUTE_WGSL = buildSsrTraceCompactComputeWgsl();
export const SSR_TRACE_FRAGMENT_WGSL = buildSsrTraceFragmentWgsl(false);
export const SSR_TRACE_FRAGMENT_COMPACT_WGSL = buildSsrTraceFragmentWgsl(true);
export const SSR_TEMPORAL_COMPACT_COMPUTE_WGSL =
  toCompactAoNormalLayoutWgsl(SSR_TEMPORAL_COMPUTE_WGSL);
export const SSR_TEMPORAL_FRAGMENT_WGSL = buildSsrTemporalFragmentWgsl(false);
export const SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL = buildSsrTemporalFragmentWgsl(true);
export const SSR_REFLECTION_MIP_FRAGMENT_WGSL = buildSsrReflectionMipFragmentWgsl();
export const SSR_COMPOSE_COMPACT_WGSL = buildSsrComposeCompactWgsl();
export const SSR_COMPOSE_FRAGMENT_WGSL = buildSsrComposeFragmentWgsl(false);
export const SSR_COMPOSE_FRAGMENT_COMPACT_WGSL = buildSsrComposeFragmentWgsl(true);
