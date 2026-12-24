import { defineComponent } from '@forgeax/engine-ecs';
export type SkyboxMode = 'cubemap';
export const SKYBOX_MODE_CUBEMAP = 0;
export function skyboxModeFromF32(value: number): SkyboxMode {
  switch (value) {
    case SKYBOX_MODE_CUBEMAP:
      return 'cubemap';
  }
  return 'cubemap';
}
export const SkyboxBackground = defineComponent('SkyboxBackground', {
  equirect: { type: 'asset<equirect>', simulationTransient: true },
  generatedEquirect: { type: 'asset<gpu-texture>', simulationTransient: true },
  mode: { type: 'f32', default: SKYBOX_MODE_CUBEMAP },
  rotation: { type: 'array<f32, 4>', default: new Float32Array([0, 0, 0, 1]) },
});
