import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
export const AMBIENT_OCCLUSION_QUALITY_HIGH = 100;
export const AMBIENT_OCCLUSION_INHERIT = -1;
export const AmbientOcclusion = defineComponent('AmbientOcclusion', {
  enabled: { type: 'bool', default: true },
  radius: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  bias: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  intensity: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  power: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  fadeDistance: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  fadeRadius: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
  quality: { type: 'f32', default: AMBIENT_OCCLUSION_INHERIT },
});
export type AmbientOcclusionData = ShapeOf<SchemaOf<typeof AmbientOcclusion>>;
