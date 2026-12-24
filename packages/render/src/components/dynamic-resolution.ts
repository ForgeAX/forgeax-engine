import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
export const DynamicResolution = defineComponent('DynamicResolution', {
  targetGpuMs: { type: 'f32', default: 16.67 },
  minScale: { type: 'f32', default: 0.67 },
  maxScale: { type: 'f32', default: 1.0 },
});
export type DynamicResolutionData = ShapeOf<SchemaOf<typeof DynamicResolution>>;
