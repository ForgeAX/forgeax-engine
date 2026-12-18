import { defineComponent } from '@forgeax/engine-ecs';
export const GlyphText = defineComponent('GlyphText', {
  fontHandle: {
    type: 'asset<font>',
    default: 0 as never,
    simulationTransient: true,
  },
  text: { type: 'string', default: '' },
  fontSize: { type: 'f32', default: 16 },
  worldOriented: { type: 'bool', default: false },
  color: { type: 'array<f32, 4>', default: new Float32Array([1, 1, 1, 1]) },
});
