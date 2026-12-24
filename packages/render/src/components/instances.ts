import { defineComponent } from '@forgeax/engine-ecs';
export const Instances = defineComponent('Instances', {
  transforms: { type: 'array<f32>' },
});
export type InstancesData = { readonly transforms: Float32Array };
