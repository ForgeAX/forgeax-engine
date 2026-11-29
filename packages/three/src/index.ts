// CPU constructor alias only; GPU work is owned by the facade's native target boundary.
export { default as WebGLCubeRenderTarget } from 'three/src/renderers/common/CubeRenderTarget.js';
export type { RendererParameters, RenderItem } from 'three/src/renderers/common/Renderer.js';
export * from './cpu';
export type { DirectKernelInspectResult } from './direct';
export { ThreeCompatibilityError, type ThreeCompatibilityErrorCode } from './errors';
export { ThreeFullscreenPass, type ThreeFullscreenProgram } from './fullscreen-pass';
export { type MountThreeSceneOptions, mountThreeScene, type ThreeSceneMount } from './interop';
export {
  bindThreeSurface,
  type SurfaceFailure,
  ThreeSurfaceError,
  type ThreeSurfaceRecipe,
} from './node-surface';
export type * from './node-types';
export type { ThreeOutputEffectsOptions } from './output-effects';
export { createThreePipeline } from './pipeline';
export { QuadMesh } from './quad-mesh';
export {
  paceThreeDisplayFrames,
  readThreeFrame,
  setThreeOutline,
  setThreeOutputEffects,
  setThreePlanarReflection,
  setThreeVolumetricFog,
  type ThreeExecutionMode,
  type ThreeFrameCapture,
  type ThreeFrameObservation,
  type ThreeFramePacingOptions,
  type ThreeOutlineOptions,
  type ThreePlanarReflectionOptions,
  WebGPURenderer,
  type WebGPURendererParameters,
} from './renderer';
export type { RendererErrorInfo } from './renderer-events';
export type { ThreeSourceIdentity } from './scene';
export { setThreeSceneTracking } from './source-changes';
export { enableThreeSourceTracking } from './source-collections';
export type { ThreeVolumetricFogOptions } from './volumetric-fog';
export { CubeCamera, PMREMGenerator } from './webgl-environment';
export { WebGLRenderer, type WebGLRendererParameters } from './webgl-renderer';
