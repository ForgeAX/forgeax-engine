import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
/** The storage ABI stays 144 bytes. GI surface consumers check raw normal-or-zero
 * words before sdfInstanceAt. CPU-admitted static fields retain their wider domain. */
export const SDF_INSTANCE_WORD_ACCESS_WGSL = `
struct RawInstance { words:array<vec4u,9> }
`;
const INSTANCE_ACCESSORS_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-instance/instance-accessors'];

/** Raw transport shared with the triangle-free Screen preparation. */
export const SDF_INSTANCE_RAW_WGSL = SDF_INSTANCE_WORD_ACCESS_WGSL + INSTANCE_ACCESSORS_WGSL;

export const SDF_INSTANCE_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-instance/sdf-instance']
  .replaceAll('__FX_RTPL_0__', String(SDF_INSTANCE_WORD_ACCESS_WGSL))
  .replaceAll('__FX_RTPL_1__', String(INSTANCE_ACCESSORS_WGSL.slice(1)))
  .replaceAll('__FX_RTPL_2__', String(SDF_INSTANCE_WORD_GUARDS_WGSL));

import { SDF_INSTANCE_WORD_GUARDS_WGSL } from '@forgeax/engine-shader';
