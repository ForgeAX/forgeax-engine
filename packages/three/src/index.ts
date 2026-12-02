// CPU constructor alias only; GPU work is owned by the facade's native target boundary.
export { default as WebGLCubeRenderTarget } from 'three/src/renderers/common/CubeRenderTarget.js';
export type { RendererParameters, RenderItem } from 'three/src/renderers/common/Renderer.js';
export { ShaderChunk } from 'three/src/renderers/shaders/ShaderChunk.js';
export { ShaderLib } from 'three/src/renderers/shaders/ShaderLib.js';
export * from './cpu';
export { PostProcessing, RenderPipeline } from './direct/direct-render-pipeline';
export type { DirectKernelInspectResult } from './direct/direct-renderer-host';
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
export * from './renderer';
export type { RendererErrorInfo } from './renderer-events';
export type { ThreeSourceIdentity } from './scene';
export { enableThreeSourceTracking } from './source-collections';
export { setThreeSceneTracking } from './source-tracking';
export type { ThreeVolumetricFogOptions } from './volumetric-fog-validate';
export { CubeCamera, PMREMGenerator } from './webgl-environment';
export { WebGLRenderer, type WebGLRendererParameters } from './webgl-renderer';
