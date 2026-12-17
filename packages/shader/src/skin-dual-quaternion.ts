// WGSL for dual-quaternion palette slots. The slot layout and its marker are
// owned by `@forgeax/engine-geometry/skinning` (`dual-quaternion.ts`): columns
// hold the unit rotation, the dual part, (scale, 0, 0, 0) and (0, 0, 0, -1).

/**
 * Returns WGSL statements that, when the first slot is a dual-quaternion slot,
 * blend the four slots and pass the equivalent affine matrix to `assign`. The
 * caller keeps its linear blend for affine palettes, so linear arithmetic is
 * unchanged. `slots` are expressions for the four influence slots in lane
 * order; `weights` is the influence weight vector expression.
 */
export function skinDualQuaternionWgsl(
  slots: readonly [string, string, string, string],
  weights: string,
  assign: (matrix: string) => string,
  indent = '  ',
): string {
  const [a, b, c, d] = slots;
  const lines = [
    `if ((${a})[3].w < -0.5) {`,
    `  let skin_dq_a = ${a};`,
    `  let skin_dq_b = ${b};`,
    `  let skin_dq_c = ${c};`,
    `  let skin_dq_d = ${d};`,
    `  let skin_dq_src = ${weights};`,
    '  let skin_dq_w = vec4<f32>(',
    '    skin_dq_src.x,',
    '    select(skin_dq_src.y, -skin_dq_src.y, dot(skin_dq_a[0], skin_dq_b[0]) < 0.0),',
    '    select(skin_dq_src.z, -skin_dq_src.z, dot(skin_dq_a[0], skin_dq_c[0]) < 0.0),',
    '    select(skin_dq_src.w, -skin_dq_src.w, dot(skin_dq_a[0], skin_dq_d[0]) < 0.0));',
    '  let skin_dq_real = skin_dq_a[0] * skin_dq_w.x + skin_dq_b[0] * skin_dq_w.y +',
    '    skin_dq_c[0] * skin_dq_w.z + skin_dq_d[0] * skin_dq_w.w;',
    '  let skin_dq_len = length(skin_dq_real);',
    '  let skin_dq_total = skin_dq_src.x + skin_dq_src.y + skin_dq_src.z + skin_dq_src.w;',
    '  if (skin_dq_len > 1e-8 && skin_dq_total != 0.0) {',
    '    let skin_dq_q = skin_dq_real / skin_dq_len;',
    '    let skin_dq_t4 = (skin_dq_a[1] * skin_dq_w.x + skin_dq_b[1] * skin_dq_w.y +',
    '      skin_dq_c[1] * skin_dq_w.z + skin_dq_d[1] * skin_dq_w.w) / skin_dq_len;',
    '    let skin_dq_s = (skin_dq_a[2].x * skin_dq_src.x + skin_dq_b[2].x * skin_dq_src.y +',
    '      skin_dq_c[2].x * skin_dq_src.z + skin_dq_d[2].x * skin_dq_src.w) / skin_dq_total;',
    '    let skin_dq_t = 2.0 * (skin_dq_q.w * skin_dq_t4.xyz - skin_dq_t4.w * skin_dq_q.xyz +',
    '      cross(skin_dq_q.xyz, skin_dq_t4.xyz));',
    '    let skin_dq_2 = skin_dq_q.xyz * 2.0;',
    '    let skin_dq_xx = skin_dq_q.x * skin_dq_2.x;',
    '    let skin_dq_yy = skin_dq_q.y * skin_dq_2.y;',
    '    let skin_dq_zz = skin_dq_q.z * skin_dq_2.z;',
    '    let skin_dq_xy = skin_dq_q.x * skin_dq_2.y;',
    '    let skin_dq_xz = skin_dq_q.x * skin_dq_2.z;',
    '    let skin_dq_yz = skin_dq_q.y * skin_dq_2.z;',
    '    let skin_dq_wx = skin_dq_q.w * skin_dq_2.x;',
    '    let skin_dq_wy = skin_dq_q.w * skin_dq_2.y;',
    '    let skin_dq_wz = skin_dq_q.w * skin_dq_2.z;',
    '    let skin_dq_matrix = mat4x4<f32>(',
    '      vec4<f32>(skin_dq_s * vec3<f32>(1.0 - skin_dq_yy - skin_dq_zz, skin_dq_xy + skin_dq_wz, skin_dq_xz - skin_dq_wy), 0.0),',
    '      vec4<f32>(skin_dq_s * vec3<f32>(skin_dq_xy - skin_dq_wz, 1.0 - skin_dq_xx - skin_dq_zz, skin_dq_yz + skin_dq_wx), 0.0),',
    '      vec4<f32>(skin_dq_s * vec3<f32>(skin_dq_xz + skin_dq_wy, skin_dq_yz - skin_dq_wx, 1.0 - skin_dq_xx - skin_dq_yy), 0.0),',
    '      vec4<f32>(skin_dq_t, 1.0));',
    `    ${assign('skin_dq_matrix')}`,
    '  }',
    '}',
  ];
  return lines.map((line) => indent + line).join('\n');
}
