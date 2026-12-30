// Internal VSM skinning WGSL helper (not re-exported from the VSM barrel).

import { skinDualQuaternionWgsl } from '../../kernel/shader-deps.js';

export function buildVsmSkinWorldPosWgsl(jointsU32 = false): string {
  const jx = jointsU32 ? 'joints.x' : 'u32(joints.x + 0.5)';
  const jy = jointsU32 ? 'joints.y' : 'u32(joints.y + 0.5)';
  const jz = jointsU32 ? 'joints.z' : 'u32(joints.z + 0.5)';
  const jw = jointsU32 ? 'joints.w' : 'u32(joints.w + 0.5)';
  const dqBlock = skinDualQuaternionWgsl(
    [
      `s_skin_joints[base_j + ${jx}]`,
      `s_skin_joints[base_j + ${jy}]`,
      `s_skin_joints[base_j + ${jz}]`,
      `s_skin_joints[base_j + ${jw}]`,
    ],
    'weights',
    (matrix) => `blended = ${matrix};`,
    '    ',
  );
  return /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    var blended =
      s_skin_joints[base_j + ${jx}] * weights.x +
      s_skin_joints[base_j + ${jy}] * weights.y +
      s_skin_joints[base_j + ${jz}] * weights.z +
      s_skin_joints[base_j + ${jw}] * weights.w;
${dqBlock}
    if (obj.params1.z > 0.5) {
      let blended_aff = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0), vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0), vec4<f32>(blended[3].xyz, 1.0));
      skin_mat = obj.world * blended_aff;
    } else {
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }
  let world_pos = skin_mat * vec4<f32>(pos, 1.0);
`;
}
