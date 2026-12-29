export { default as WebGLCubeRenderTarget } from 'three/src/renderers/common/CubeRenderTarget.js';
export type { RendererParameters, RenderItem } from 'three/src/renderers/common/Renderer.js';
export { ShaderChunk } from 'three/src/renderers/shaders/ShaderChunk.js';
export { ShaderLib } from 'three/src/renderers/shaders/ShaderLib.js';
export * from './cpu';
export { ThreeCompatibilityError, type ThreeCompatibilityErrorCode } from './errors';
export type { DirectKernelInspectResult } from './facade/thin-renderer-facade';
export {
  QuadMesh,
  type ThreeOutputEffectsOptions,
  type ThreeVolumetricFogOptions,
} from './output-effects';
export { PostProcessing, RenderPipeline } from './post-processing';
export * from './renderer';
export type { RendererErrorInfo } from './renderer-events';
export {
  markStaticDirty,
  type StaticAuditMode,
  setStatic,
  setStaticAuditMode,
} from './scene/static-contract';
export { CubeCamera, PMREMGenerator } from './webgl-environment';
export { WebGLRenderer, type WebGLRendererParameters } from './webgl-renderer';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the Three.js compatibility renderer layer. */
export function threeCompatPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.three.compat',
      displayName: 'Three.js Compatibility Layer',
      realm: 'render',
      origin: 'engine',
      summary:
        'Public Three.js-compatible rendering interface backed by ForgeAX ECS/GPU primitives.',
    },
    {
      name: 'three-compat',
      apply() {
        // Compatibility renderers are constructed explicitly via WebGPURenderer / WebGLRenderer.
      },
    },
  );
}
