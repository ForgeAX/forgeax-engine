import { skinDualQuaternionWgsl } from '../skin-dual-quaternion.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';

function loadBone(lane: string): string {
  return `fb_load_bone(min(u32(max(joints.${lane}, 0.0) + 0.5), max_j))`;
}

/** The matrix source varies. Joint addressing and the world-space contract stay shared. */
export function uniformSkinTransform(singleMatrix = false): string {
  const source = CORE_WGSL_ASSETS['core/skin-transform'];
  const x = loadBone('x');
  if (singleMatrix) {
    return source
      .replace('__FX_WEIGHT_GUARD__', '')
      .replace('__FX_BONE_MATRIX__', `    let blended = ${x};`);
  }
  const y = loadBone('y');
  const z = loadBone('z');
  const w = loadBone('w');
  const dual = skinDualQuaternionWgsl(
    [x, y, z, w],
    'weights',
    (matrix) => `blended = ${matrix};`,
    '    ',
  );
  return source
    .replace('__FX_WEIGHT_GUARD__', ' && weights.x + weights.y + weights.z + weights.w > 1e-5')
    .replace(
      '__FX_BONE_MATRIX__',
      `    var blended = ${x} * weights.x + ${y} * weights.y + ${z} * weights.z + ${w} * weights.w;
${dual}`,
    );
}

/** All Uniform passes decode the physical row before applying their own skin math. */
export function uniformSkinVertex(singleWeight: boolean, transform: string) {
  if (!singleWeight) return { inputs: PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-inputs'], transform };
  return {
    inputs: '\n  @location(4) packed_joints: vec4<u32>,',
    transform: `  let joints = vec4<f32>(packed_joints);
  let weights = vec4<f32>(1.0, 0.0, 0.0, 0.0);
${transform}`,
  };
}
