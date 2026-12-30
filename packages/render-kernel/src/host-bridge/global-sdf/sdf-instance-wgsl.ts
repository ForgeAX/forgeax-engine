import { composeWgslModules } from '@forgeax/engine-shader';
import { RENDER_SDF_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-sdf';

/** The storage ABI stays 144 bytes for geometric collision scene-SDF composition. */
export const SDF_INSTANCE_WORD_ACCESS_WGSL = `
struct RawInstance { words:array<vec4u,9> }
`;
const INSTANCE_ACCESSORS_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-instance/instance-accessors'];

export const SDF_INSTANCE_WGSL = composeWgslModules([
  SDF_INSTANCE_WORD_ACCESS_WGSL,
  INSTANCE_ACCESSORS_WGSL,
  RENDER_WGSL_ASSETS['raytracing/sdf-instance/sdf-instance'],
]);
