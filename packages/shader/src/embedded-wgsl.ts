import exposure from './auto-exposure-common.wgsl?raw';
import exposureFragment from './auto-exposure-fragment.wgsl?raw';
import exposureCompute from './auto-exposure-meter.wgsl?raw';
import bloomPrefilter from './bloom-prefilter.wgsl?raw';
import tileHelpers from './depth-of-field-tiles.wgsl?raw';
import tileCompute from './depth-of-field-tiles-compute.wgsl?raw';
import halfSceneColor from './post-scene-color.wgsl?raw';
import candidate from './ray-screen-candidate.wgsl?raw';
import skyProjection from './sky-sh.wgsl?raw';
import skyPolynomial from './sky-sh-polynomial.wgsl?raw';
import smaaBlend from './smaa-blend.wgsl?raw';

/** Sources embedded by the Shader build and consumed directly by runtime pipelines. */
export const BLOOM_PREFILTER_WGSL = bloomPrefilter;
export const POST_SCENE_COLOR_HALF_WGSL = halfSceneColor;
export const AUTO_EXPOSURE_METER_WGSL = `${exposure}\n${exposureCompute}`;
export const AUTO_EXPOSURE_FRAGMENT_WGSL = `${exposure}\n${exposureFragment}`;
export const DEPTH_OF_FIELD_TILES_WGSL = [tileHelpers.replace(/^#.*$/gm, ''), tileCompute].join(
  '\n',
);
export const SKY_SH_WGSL = skyPolynomial.slice(skyPolynomial.indexOf('\n') + 1) + skyProjection;
const withoutImportPath = (module: string) => module.replace(/^#define_import_path[^\n]*\n/, '');
export const SCREEN_PROBE_CANDIDATE_WGSL = withoutImportPath(candidate);
export const SMAA_BLEND_WGSL = withoutImportPath(smaaBlend);
