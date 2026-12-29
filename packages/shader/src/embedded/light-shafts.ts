import lightShaftsSource from '../light-shafts.wgsl?raw';
import { preprocessWgslDefines } from './helpers.js';

type LightShaftStage =
  | 'OCCLUSION_DOWNSAMPLE'
  | 'BLOOM_DOWNSAMPLE'
  | 'BLUR_OCCLUSION'
  | 'BLUR_OCCLUSION_FINISH'
  | 'BLUR_BLOOM'
  | 'OCCLUSION_FINISH'
  | 'BLOOM_APPLY';

function buildLightShafts(stage: LightShaftStage, msaa = false, fixed12 = false): string {
  const defines = new Set([`LIGHT_SHAFTS_STAGE_${stage}`]);
  if (stage.endsWith('_DOWNSAMPLE')) defines.add('LIGHT_SHAFTS_DOWNSAMPLE');
  if (stage.startsWith('BLOOM_')) defines.add('LIGHT_SHAFTS_EXPOSURE');
  if (stage.startsWith('BLUR_')) defines.add('LIGHT_SHAFTS_BLUR');
  if (stage === 'OCCLUSION_FINISH' || stage === 'BLUR_OCCLUSION_FINISH') {
    defines.add('LIGHT_SHAFTS_FINISH');
  }
  if (stage === 'BLUR_OCCLUSION' || stage === 'BLUR_OCCLUSION_FINISH') {
    defines.add('LIGHT_SHAFTS_BLUR_SCALAR');
  }
  if (msaa) defines.add('LIGHT_SHAFTS_MSAA_DEPTH');
  if (fixed12) defines.add('LIGHT_SHAFTS_FIXED_12_SAMPLES');
  return preprocessWgslDefines(lightShaftsSource, defines);
}

export const LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL =
  /*#__PURE__*/ buildLightShafts('OCCLUSION_DOWNSAMPLE');
export const LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL = /*#__PURE__*/ buildLightShafts(
  'OCCLUSION_DOWNSAMPLE',
  true,
);
export const LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL =
  /*#__PURE__*/ buildLightShafts('BLOOM_DOWNSAMPLE');
export const LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL = /*#__PURE__*/ buildLightShafts(
  'BLOOM_DOWNSAMPLE',
  true,
);
export const LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL = /*#__PURE__*/ buildLightShafts('BLUR_OCCLUSION');
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL = /*#__PURE__*/ buildLightShafts(
  'BLUR_OCCLUSION',
  false,
  true,
);
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL =
  /*#__PURE__*/ buildLightShafts('BLUR_OCCLUSION_FINISH');
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL = /*#__PURE__*/ buildLightShafts(
  'BLUR_OCCLUSION_FINISH',
  false,
  true,
);
export const LIGHT_SHAFTS_BLUR_BLOOM_WGSL = /*#__PURE__*/ buildLightShafts('BLUR_BLOOM');
export const LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL = /*#__PURE__*/ buildLightShafts(
  'BLUR_BLOOM',
  false,
  true,
);
export const LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL =
  /*#__PURE__*/ buildLightShafts('OCCLUSION_FINISH');
export const LIGHT_SHAFTS_BLOOM_APPLY_WGSL = /*#__PURE__*/ buildLightShafts('BLOOM_APPLY');
