import { PLANAR_DEPTH_PREFILTER_WGSL } from './features/planar-reflection-feature.js';
import {
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_PRESENT_BLIT,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT,
  WGSL_KERNEL_TONEMAP_OUTPUT_LUT,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
} from './shaders.js';

export type StandardFormatShaderKind =
  | 'normal'
  | 'depth'
  | 'envBg'
  | 'envBgDepth'
  | 'envBgCube'
  | 'envBgCubeDepth'
  | 'skybox'
  | 'skyboxDepth'
  | 'fxaa'
  | 'presentBlit'
  | 'planarDepthPrefilter'
  | 'uiOverlay'
  | 'debugLines'
  | 'tonemapLut'
  | 'tonemapLinearLut';

export function resolveStandardFormatShaderSource(
  kind: StandardFormatShaderKind,
  uiOverlayStraight: boolean,
): string {
  switch (kind) {
    case 'normal':
      return WGSL_KERNEL_4BGL_NORMAL;
    case 'depth':
      return WGSL_KERNEL_4BGL_DEPTH;
    case 'envBg':
    case 'envBgDepth':
      return WGSL_KERNEL_ENV_BACKGROUND;
    case 'envBgCube':
    case 'envBgCubeDepth':
      return WGSL_KERNEL_ENV_BACKGROUND_CUBE;
    case 'skybox':
    case 'skyboxDepth':
      return WGSL_KERNEL_SKYBOX;
    case 'fxaa':
      return WGSL_KERNEL_FXAA;
    case 'presentBlit':
      return WGSL_KERNEL_PRESENT_BLIT;
    case 'planarDepthPrefilter':
      return PLANAR_DEPTH_PREFILTER_WGSL;
    case 'tonemapLut':
      return WGSL_KERNEL_TONEMAP_OUTPUT_LUT;
    case 'tonemapLinearLut':
      return WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT;
    case 'uiOverlay':
      return uiOverlayStraight ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT : WGSL_KERNEL_UI_OVERLAY;
    case 'debugLines':
      return WGSL_KERNEL_DEBUG_LINES;
  }
}
