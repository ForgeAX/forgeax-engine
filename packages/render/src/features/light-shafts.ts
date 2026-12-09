// Screen-space sun light shafts contract over `@forgeax/engine-render-kernel`
// and `@forgeax/engine-shader` (single authority: zero duplicated inline WGSL).
export {
  LIGHT_SHAFTS_BLUR_PASS as LIGHT_SHAFTS_BLUR,
  LIGHT_SHAFTS_COMPOSITE_PASS as LIGHT_SHAFTS_COMPOSITE,
  LIGHT_SHAFTS_FINE_PASS as LIGHT_SHAFTS_FINE,
  LIGHT_SHAFTS_MASK_PASS as LIGHT_SHAFTS_MASK,
  LIGHT_SHAFTS_PARAMS_BYTES,
  LIGHT_SHAFTS_PASS_NAMES,
  type LightShaftsFrameInput,
  lightShaftsMaskSize,
  packLightShaftsParams,
  projectLightShaftSun,
} from '@forgeax/engine-render-kernel';
export {
  LIGHT_SHAFTS_BLUR_WGSL,
  LIGHT_SHAFTS_COMPOSITE_WGSL,
  LIGHT_SHAFTS_MASK_MSAA_WGSL,
  LIGHT_SHAFTS_MASK_WGSL,
} from '@forgeax/engine-shader';
