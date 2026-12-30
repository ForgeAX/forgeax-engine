import { BARREL_DISTORTION_WGSL } from '../../embedded-wgsl.js';
import {
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_WGSL,
} from '../../standard-output-source.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { kernelFxaaShader } from '../shared-pbr-wgsl.js';
import { LENS_POST_WGSL_ASSETS } from '../wgsl-slices/lens-post.js';

// --- Lens Post ---
const LENS_FLARE_GHOST_COUNT = 8;
const LENS_FLARE_BOKEH_TAPS = 64;
const LENS_FLARE_GUARD_BAND = 1.25;
const LENS_FLARE_COMMON_CONSTANTS = {
  GUARD_BAND: LENS_FLARE_GUARD_BAND,
  LENS_FLARE_GHOST_COUNT: `${LENS_FLARE_GHOST_COUNT}u`,
} as const;
const LENS_GROUP1_FULLSCREEN_VS = LENS_POST_WGSL_ASSETS['post/lens/group1-fullscreen-vs'];
const LENS_GROUP1_FULLSCREEN_HEADER = composeWgslModules([
  LENS_GROUP1_FULLSCREEN_VS,
  LENS_POST_WGSL_ASSETS['post/lens/group1-fullscreen-header'],
]);
const LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER = composeWgslModules([
  LENS_GROUP1_FULLSCREEN_VS,
  LENS_POST_WGSL_ASSETS['post/lens/group1-fullscreen-nosampler-header'],
]);
export const WGSL_CHROMATIC_ABERRATION = composeWgslModules([
  LENS_GROUP1_FULLSCREEN_HEADER,
  LENS_POST_WGSL_ASSETS['post/lens/chromatic-aberration'],
]);
export const WGSL_LENS_EFFECTS = /*#__PURE__*/ (() =>
  composeWgslModules([
    LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER,
    LENS_POST_WGSL_ASSETS['post/lens/effects'],
  ]))();
export const WGSL_BARREL_DISTORTION = BARREL_DISTORTION_WGSL;
export const WGSL_LENS_FLARE_PREFILTER = composeWgslModules(
  [
    LENS_GROUP1_FULLSCREEN_HEADER,
    LENS_POST_WGSL_ASSETS['post/lens/flare-common'],
    LENS_POST_WGSL_ASSETS['post/lens/flare-prefilter'],
  ],
  {
    defines: { LENS_FLARE_CONSTANTS: true },
    constants: LENS_FLARE_COMMON_CONSTANTS,
  },
);
export const WGSL_LENS_FLARE_BLUR = composeWgslModules(
  [
    LENS_GROUP1_FULLSCREEN_HEADER,
    LENS_POST_WGSL_ASSETS['post/lens/flare-common'],
    LENS_POST_WGSL_ASSETS['post/lens/flare-blur'],
  ],
  {
    defines: { LENS_FLARE_CONSTANTS: true },
    constants: {
      ...LENS_FLARE_COMMON_CONSTANTS,
      LENS_FLARE_BOKEH_TAPS: `${LENS_FLARE_BOKEH_TAPS}u`,
    },
  },
);
export const WGSL_LENS_FLARE_COMPOSITE = composeWgslModules(
  [
    LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER,
    LENS_POST_WGSL_ASSETS['post/lens/flare-composite-common'],
    LENS_POST_WGSL_ASSETS['post/lens/flare-composite'],
  ],
  {
    defines: { LENS_FLARE_CONSTANTS: true },
    constants: LENS_FLARE_COMMON_CONSTANTS,
  },
);
export const WGSL_LENS_FLARE_WITH_BLOOM = composeWgslModules(
  [
    LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER,
    LENS_POST_WGSL_ASSETS['post/lens/flare-composite-common'],
    LENS_POST_WGSL_ASSETS['post/lens/flare-with-bloom'],
  ],
  {
    defines: { LENS_FLARE_CONSTANTS: true },
    constants: LENS_FLARE_COMMON_CONSTANTS,
  },
);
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
    code = code.replace(`@fragment fn ${baseEntry}(`, `@fragment fn ${entryPoint}(`);
  }
  return code;
}
