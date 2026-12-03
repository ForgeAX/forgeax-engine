import { defineComponent } from '@forgeax/engine-ecs';

/**
 * Shared mesh-local control pose channel for surface cloth deformation.
 *
 * Producers (physics, animation, or gameplay scripts) publish monotonic control
 * node positions matching the bound ClothAsset; renderers consume them to deform
 * the display mesh on the GPU and derive dynamic local bounds.
 */
export const Cloth = defineComponent('Cloth', {
  asset: { type: 'asset<cloth>' },
  poseRevision: { type: 'u32', default: 0, transient: true },
  sequence: { type: 'u32', default: 0, transient: true },
  positions: { type: 'array<f32>', transient: true },
});

/**
 * Shared mesh-local control pose channel for tetrahedral volume (flesh) deformation.
 *
 * Producers (physics, animation, or gameplay scripts) publish monotonic control
 * node positions matching the bound FleshAsset; renderers consume them to deform
 * the embedded display mesh on the GPU and derive dynamic local bounds.
 */
export const Flesh = defineComponent('Flesh', {
  asset: { type: 'asset<flesh>' },
  poseRevision: { type: 'u32', default: 0, transient: true },
  sequence: { type: 'u32', default: 0, transient: true },
  positions: { type: 'array<f32>', transient: true },
});
