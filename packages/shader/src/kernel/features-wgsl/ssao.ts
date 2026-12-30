import {
  buildForwardSsaoUpsampleWgsl,
  SCREEN_SSAO_COARSE_WGSL,
  SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL,
  SCREEN_SSAO_FULL_NORMAL_WGSL,
} from '../../ssao-gtao-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { SSAO_WGSL_ASSETS } from '../wgsl-slices/ssao.js';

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
  const withoutNormalBinding = SCREEN_SSAO_FULL_NORMAL_WGSL.replace(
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
  return composeWgslModules([body, SSAO_WGSL_ASSETS['ao/screen/fs-ssao-full-depth']]);
}

export const SCREEN_SSAO_FULL_DEPTH_WGSL = /*#__PURE__*/ buildScreenSsaoFullDepthWgsl();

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
  return applyForwardSsaoHzbEncoding(SCREEN_SSAO_FULL_DEPTH_WGSL, encoding);
}

export function buildFullDepthForwardSsaoUpsampleWgsl(
  encoding: ForwardSsaoHzbEncoding = 'view',
): string {
  return applyForwardSsaoHzbEncoding(SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL, encoding);
}

export function buildCoarseForwardSsaoWgsl(encoding: ForwardSsaoHzbEncoding = 'view'): string {
  return applyForwardSsaoHzbEncoding(SCREEN_SSAO_COARSE_WGSL, encoding);
}

export function buildScaledForwardSsaoWgsl(encoding: ForwardSsaoHzbEncoding = 'view'): string {
  // Inline SSR shares a reverse-Z pyramid. Only its taps need unprojection.
  // The center and packed bilateral weights stay in positive view distance.
  const source = applyForwardSsaoHzbEncoding(SCREEN_SSAO_FULL_DEPTH_WGSL, encoding);
  return `${source}\n${SSAO_WGSL_ASSETS['ao/screen/fs-ssao-scaled-depth']}`;
}

export function buildScaledForwardSsaoResolveWgsl(): string {
  return buildForwardSsaoUpsampleWgsl(SSAO_WGSL_ASSETS['ao/screen/fs-ssao-upsample']);
}
