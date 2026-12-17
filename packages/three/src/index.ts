// CPU constructor alias only; GPU work is owned by the facade's native target boundary.
export { default as WebGLCubeRenderTarget } from 'three/src/renderers/common/CubeRenderTarget.js';
export type { RendererParameters, RenderItem } from 'three/src/renderers/common/Renderer.js';
export { ShaderChunk } from 'three/src/renderers/shaders/ShaderChunk.js';
export { ShaderLib } from 'three/src/renderers/shaders/ShaderLib.js';
export * from './cpu';
export type {
  DirectCompatibilityIssue,
  DirectCompatibilityReport,
  DirectCompatibilitySeverity,
  DirectCompatibilitySubsystem,
} from './direct/direct-compat-ledger';
export { PostProcessing, RenderPipeline } from './direct/direct-render-pipeline';
export type { DirectKernelInspectResult } from './direct/direct-renderer-host';
export {
  createThreeSceneSource,
  ThreeSceneSource,
  type ThreeSceneSourceCameraOptions,
  type ThreeSceneSourceOptions,
  type ThreeSceneSourceSyncOptions,
} from './direct/direct-scene-source';
export {
  markStaticDirty,
  type StaticAuditMode,
  setStatic,
  setStaticAuditMode,
} from './direct/direct-static-contract';
export {
  syncTransformBindings,
  type TransformBinding,
  type TransformBindingAuthority,
} from './direct/transform-binding';
export { ThreeCompatibilityError, type ThreeCompatibilityErrorCode } from './errors';
export type * from './node-types';
export type { ThreeOutputEffectsOptions } from './output-effects';
export { QuadMesh } from './quad-mesh';
export * from './renderer';
export type { RendererErrorInfo } from './renderer-events';
export type { ThreeVolumetricFogOptions } from './volumetric-fog-validate';
export { CubeCamera, PMREMGenerator } from './webgl-environment';
export { WebGLRenderer, type WebGLRendererParameters } from './webgl-renderer';
