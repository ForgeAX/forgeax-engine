import { defineComponent } from '@forgeax/engine-ecs';
import { LIGHTING_CHANNELS_DEFAULT } from './lighting-channels';

/** Material references indexed by Mesh material slots. Empty slots inherit Mesh defaults. */
export const MeshRenderer = defineComponent('MeshRenderer', {
  /** Geometry membership. Bit 0 is the default; cameras select intersecting bits. */
  renderLayers: { type: 'f64', default: 1 },
  /** Test this object's bounds against each view frustum. Membership and LOD remain independent. */
  frustumCulled: { type: 'bool', default: true },
  lightingChannels: { type: 'f64', default: LIGHTING_CHANNELS_DEFAULT },
  /**
   * Linear RGBA multiplied into this entity's Standard base colour and alpha, after the
   * material's own. Ones are neutral; values above one brighten (a hit flash).
   */
  tint: { type: 'array<f32, 4>', default: new Float32Array([1, 1, 1, 1]) },
  materials: { type: 'array<asset<material>>', default: [] },
  // An explicit request prepares this view's pipelines even while the mesh is hidden.
  preparePipelines: { type: 'bool', default: false },
});
