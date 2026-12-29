import exposure from '../auto-exposure-common.wgsl?raw';
import exposureFragment from '../auto-exposure-fragment.wgsl?raw';
import exposureCompute from '../auto-exposure-meter.wgsl?raw';
import localExposureSource from '../local-exposure.wgsl?raw';
import halfSceneColor from '../post-scene-color.wgsl?raw';

export const POST_SCENE_COLOR_HALF_WGSL = halfSceneColor;
export const AUTO_EXPOSURE_COMMON_WGSL = exposure;
export const LOCAL_EXPOSURE_WGSL = localExposureSource;
export const AUTO_EXPOSURE_METER_WGSL = /*#__PURE__*/ (() => `${exposure}\n${exposureCompute}`)();
export const AUTO_EXPOSURE_FRAGMENT_WGSL = /*#__PURE__*/ (() =>
  `${exposure}\n${exposureFragment}`)();
