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

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the build-time code-first VFX compiler. */
export function vfxCompilerPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.vfx-compiler',
      displayName: 'VFX Compiler',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary: 'Build-time GPU particle, ribbon, trail, and managed VFX shader program compiler.',
    },
    {
      name: 'vfx-compiler',
      apply() {
        // Build-time compiler; zero runtime startup work.
      },
    },
  );
}
