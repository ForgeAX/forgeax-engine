import {
  SSR_COMPOSE_WGSL,
  SSR_REFLECTION_MIP_COMPUTE_WGSL,
  SSR_TEMPORAL_COMPUTE_WGSL,
  SSR_TRACE_COMPUTE_WGSL,
} from '../../ssr-wgsl.js';
import { composeWgslModules, preprocessWgsl } from '../../wgsl-slice-helpers.js';
import { SSR_WGSL_ASSETS } from '../wgsl-slices/ssr.js';

function toCompactAoNormalLayoutWgsl(wgsl: string): string {
  return wgsl.replace(
    'const standardSceneNormalLayout : u32 = 1u;',
    'const standardSceneNormalLayout : u32 = 2u;',
  );
}

export const SSR_COMPACT_TRACE_MATERIAL_BINDING = 14;
export const SSR_COMPACT_COMPOSE_MATERIAL_BINDING = 7;
export const SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING = 6;

const SSR_FULLSCREEN_VS_WGSL = /*#__PURE__*/ (() =>
  SSR_WGSL_ASSETS['reflections/hzb-ssr/ssr-fullscreen-vs'])();

const SSR_COMPACT_TRACE_BINDINGS_WGSL = /*#__PURE__*/ preprocessWgsl(
  SSR_WGSL_ASSETS['reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute'],
  { macros: { SSR_COMPACT_TRACE_MATERIAL_BINDING } },
);

const SSR_COMPACT_COMPOSE_BINDINGS_WGSL = /*#__PURE__*/ preprocessWgsl(
  SSR_WGSL_ASSETS['reflections/hzb-ssr/build-ssr-compose-compact'],
  { macros: { SSR_COMPACT_COMPOSE_MATERIAL_BINDING } },
);

const SSR_FRAGMENT_COMPOSE_BINDINGS_WGSL = /*#__PURE__*/ preprocessWgsl(
  SSR_WGSL_ASSETS['reflections/hzb-ssr/build-ssr-compose-fragment'],
  { macros: { SSR_FRAGMENT_COMPOSE_MIP_COUNT_BINDING } },
);

function buildSsrTraceCompactComputeWgsl(): string {
  const withCompact = toCompactAoNormalLayoutWgsl(SSR_TRACE_COMPUTE_WGSL).replace(
    '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
    SSR_COMPACT_TRACE_BINDINGS_WGSL,
  );
  return composeWgslModules([
    withCompact,
    SSR_WGSL_ASSETS['reflections/hzb-ssr/with-compact-ssr-trace-compact'],
  ]);
}

function buildSsrTraceFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactAoNormalLayoutWgsl(SSR_TRACE_COMPUTE_WGSL) : SSR_TRACE_COMPUTE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;\n',
      SSR_COMPACT_TRACE_BINDINGS_WGSL,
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
    ? SSR_WGSL_ASSETS['reflections/hzb-ssr/ssr-trace-fragment-compact']
    : SSR_WGSL_ASSETS['reflections/hzb-ssr/ssr-trace-fragment'];
  return composeWgslModules([body, SSR_FULLSCREEN_VS_WGSL, fsEntry]);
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
  return composeWgslModules([
    body,
    SSR_FULLSCREEN_VS_WGSL,
    SSR_WGSL_ASSETS['reflections/hzb-ssr/ssr-temporal-fragment'],
  ]);
}

function buildSsrReflectionMipFragmentWgsl(): string {
  const withoutStorage = SSR_REFLECTION_MIP_COMPUTE_WGSL.replace(
    '@group(0) @binding(1) var resolvedOutput : texture_storage_2d<rgba16float, write>;\n',
    '',
  );
  const cut = withoutStorage.indexOf('@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(');
  const body = cut >= 0 ? withoutStorage.slice(0, cut) : withoutStorage;
  return composeWgslModules([
    body,
    SSR_FULLSCREEN_VS_WGSL,
    SSR_WGSL_ASSETS['reflections/hzb-ssr/ssr-reflection-mip-fragment'],
  ]);
}

function buildSsrComposeCompactWgsl(): string {
  const wgsl = toCompactAoNormalLayoutWgsl(SSR_COMPOSE_WGSL).replace(
    '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
    SSR_COMPACT_COMPOSE_BINDINGS_WGSL,
  );
  return composeWgslModules([wgsl, SSR_WGSL_ASSETS['reflections/hzb-ssr/fs-ssr-compose-compact']]);
}

function buildSsrComposeFragmentWgsl(compact: boolean): string {
  let wgsl = compact ? toCompactAoNormalLayoutWgsl(SSR_COMPOSE_WGSL) : SSR_COMPOSE_WGSL;
  if (compact) {
    wgsl = wgsl.replace(
      '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;\n',
      SSR_COMPACT_COMPOSE_BINDINGS_WGSL,
    );
  }
  wgsl = wgsl
    .replace(
      '@group(0) @binding(5) var<uniform> view : View;\n',
      SSR_FRAGMENT_COMPOSE_BINDINGS_WGSL,
    )
    .replace('return textureNumLevels(radiance);', 'return max(reflectionMipCount.x, 1u);')
    .replace('@vertex fn vs_ssr_compose(', '@vertex fn vs_ssr_compose_fragment(')
    .replace('@fragment fn fs_ssr_compose(', '@fragment fn fs_ssr_compose_fragment(');
  if (compact) {
    wgsl = composeWgslModules([
      wgsl,
      SSR_WGSL_ASSETS['reflections/hzb-ssr/fs-ssr-compose-fragment-compact'],
    ]);
  }
  return wgsl;
}

export const SSR_TRACE_COMPACT_COMPUTE_WGSL = /*#__PURE__*/ buildSsrTraceCompactComputeWgsl();
export const SSR_TRACE_FRAGMENT_WGSL = /*#__PURE__*/ buildSsrTraceFragmentWgsl(false);
export const SSR_TRACE_FRAGMENT_COMPACT_WGSL = /*#__PURE__*/ buildSsrTraceFragmentWgsl(true);
export const SSR_TEMPORAL_COMPACT_COMPUTE_WGSL =
  toCompactAoNormalLayoutWgsl(SSR_TEMPORAL_COMPUTE_WGSL);
export const SSR_TEMPORAL_FRAGMENT_WGSL = /*#__PURE__*/ buildSsrTemporalFragmentWgsl(false);
export const SSR_TEMPORAL_FRAGMENT_COMPACT_WGSL = /*#__PURE__*/ buildSsrTemporalFragmentWgsl(true);
export const SSR_REFLECTION_MIP_FRAGMENT_WGSL = /*#__PURE__*/ buildSsrReflectionMipFragmentWgsl();
export const SSR_COMPOSE_COMPACT_WGSL = /*#__PURE__*/ buildSsrComposeCompactWgsl();
export const SSR_COMPOSE_FRAGMENT_WGSL = /*#__PURE__*/ buildSsrComposeFragmentWgsl(false);
export const SSR_COMPOSE_FRAGMENT_COMPACT_WGSL = /*#__PURE__*/ buildSsrComposeFragmentWgsl(true);
