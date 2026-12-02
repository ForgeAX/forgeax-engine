// @forgeax/engine-vfx-compiler - build-time code-first VFX compiler.

export type {
  ParticleAttributeRef,
  ParticleEffectSourceV3,
  ParticleEmitterSourceV3,
  ParticleRendererSemantic,
  ParticleRendererSemanticMap,
  ParticleRendererSortingV3,
  ParticleRendererSourceV3,
} from '@forgeax/engine-vfx';
export * from './code-program.js';
export { createVfxVectorFieldTexture } from './force-fields.js';
export * from './managed-program.js';
export type {
  ParticleRendererReflection,
  VfxReflectionError,
  VfxReflectionErrorDetail,
  VfxReflectionInput,
} from './reflection.js';
export {
  reflectVfxLayout,
  reflectVfxRenderer,
  reflectVfxRendererV3,
} from './reflection.js';
