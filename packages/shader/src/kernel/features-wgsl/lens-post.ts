import { BARREL_DISTORTION_WGSL } from '../../embedded-wgsl.js';
import {
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_WGSL,
} from '../../standard-output-source.js';
import { kernelFxaaShader } from '../shared-pbr-wgsl.js';
import { LENS_POST_WGSL_ASSETS } from '../wgsl-slices/lens-post.js';

// --- Lens Post ---
const LENS_FLARE_GHOST_COUNT = 8;
const LENS_FLARE_BOKEH_TAPS = 64;
const LENS_FLARE_GUARD_BAND = 1.25;
const LENS_GROUP1_FULLSCREEN_VS = LENS_POST_WGSL_ASSETS['post/lens/group1-fullscreen-vs'];
const LENS_GROUP1_FULLSCREEN_HEADER = LENS_POST_WGSL_ASSETS[
  'post/lens/group1-fullscreen-header'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_VS));
const LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER = LENS_POST_WGSL_ASSETS[
  'post/lens/group1-fullscreen-nosampler-header'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_VS));
export const WGSL_CHROMATIC_ABERRATION = LENS_POST_WGSL_ASSETS[
  'post/lens/chromatic-aberration'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_HEADER));
export const WGSL_LENS_EFFECTS = /*#__PURE__*/ (() =>
  LENS_POST_WGSL_ASSETS['post/lens/effects'].replaceAll(
    '__FX_TPL_0__',
    String(LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER),
  ))();
export const WGSL_BARREL_DISTORTION = BARREL_DISTORTION_WGSL;
const LENS_FLARE_COMMON = LENS_POST_WGSL_ASSETS['post/lens/flare-common']
  .replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT));
export const WGSL_LENS_FLARE_PREFILTER = LENS_POST_WGSL_ASSETS[
  'post/lens/flare-prefilter'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMMON));
export const WGSL_LENS_FLARE_BLUR = LENS_POST_WGSL_ASSETS['post/lens/flare-blur']
  .replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMMON))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_BOKEH_TAPS));
const LENS_FLARE_COMPOSITE_COMMON = LENS_POST_WGSL_ASSETS['post/lens/flare-composite-common']
  .replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_GHOST_COUNT));
export const WGSL_LENS_FLARE_COMPOSITE = LENS_POST_WGSL_ASSETS[
  'post/lens/flare-composite'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMPOSITE_COMMON));
export const WGSL_LENS_FLARE_WITH_BLOOM = LENS_POST_WGSL_ASSETS[
  'post/lens/flare-with-bloom'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMPOSITE_COMMON));
export const WGSL_FXAA_LINEAR_HDR = /*#__PURE__*/ kernelFxaaShader(true);

export function buildPortableGlareWgsl(
  entryPoint: string,
  glareBinding: 3 | 4,
  hasColorLut: boolean,
): string {
  let code = STANDARD_OUTPUT_V2_WGSL;
  if (glareBinding === 3) {
    code = code.replace(
      /@group\(0\)\s+@binding\(3\)\s+var<uniform>\s+candidate:\s*vec4<f32>;\r?\n@group\(0\)\s+@binding\(4\)\s+var\s+secondaryImage:\s*texture_2d<f32>;/,
      '@group(0) @binding(3) var secondaryImage: texture_2d<f32>;\n@group(0) @binding(4) var<uniform> candidate: vec4<f32>;',
    );
  }
  const baseEntry = hasColorLut
    ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom
    : STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom;
  if (entryPoint !== baseEntry) {
    code = code.replace(
      LENS_POST_WGSL_ASSETS['post/lens/fx-tpl-0'].replaceAll('__FX_TPL_0__', String(baseEntry)),
      LENS_POST_WGSL_ASSETS['post/lens/fx-tpl-0'].replaceAll('__FX_TPL_0__', String(entryPoint)),
    );
  }
  return code;
}
