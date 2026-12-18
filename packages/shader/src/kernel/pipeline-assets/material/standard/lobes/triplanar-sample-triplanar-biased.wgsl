
fn sample_triplanar_biased(
  tex: texture_2d<f32>,
  smp: sampler,
  pos_space: vec3<f32>,
  norm_space: vec3<f32>,
  scale: f32,
  sharpness: f32,
  mip_bias: f32,
) -> vec4<f32> {
  let w_raw = pow(max(abs(norm_space), vec3<f32>(1e-4)), vec3<f32>(clamp(sharpness, 0.5, 32.0)));
  let w = w_raw / max(w_raw.x + w_raw.y + w_raw.z, 1e-5);
  let p = pos_space * scale;
  let sx = sample_material_tex_biased(tex, smp, p.zy, mip_bias);
  let sy = sample_material_tex_biased(tex, smp, p.xz, mip_bias);
  let sz = sample_material_tex_biased(tex, smp, p.xy, mip_bias);
  return sx * w.x + sy * w.y + sz * w.z;
}

// UE 5.8 WorldAlignedNormal (Whiteout triplanar normal blending) in world space.
fn sample_triplanar_normal_biased(
  tex: texture_2d<f32>,
  smp: sampler,
  pos_space: vec3<f32>,
  norm_space: vec3<f32>,
  geom_n: vec3<f32>,
  scale: f32,
  sharpness: f32,
  mip_bias: f32,
  normal_scale: vec2<f32>,
) -> vec3<f32> {
  let w_raw = pow(max(abs(norm_space), vec3<f32>(1e-4)), vec3<f32>(clamp(sharpness, 0.5, 32.0)));
  let w = w_raw / max(w_raw.x + w_raw.y + w_raw.z, 1e-5);
  let p = pos_space * scale;
  let nx_xy = (sample_material_tex_biased(tex, smp, p.zy, mip_bias).xy * 2.0 - vec2<f32>(1.0)) * normal_scale;
  let ny_xy = (sample_material_tex_biased(tex, smp, p.xz, mip_bias).xy * 2.0 - vec2<f32>(1.0)) * normal_scale;
  let nz_xy = (sample_material_tex_biased(tex, smp, p.xy, mip_bias).xy * 2.0 - vec2<f32>(1.0)) * normal_scale;
  let nx_z = sqrt(max(1.0 - dot(nx_xy, nx_xy), 0.0));
  let ny_z = sqrt(max(1.0 - dot(ny_xy, ny_xy), 0.0));
  let nz_z = sqrt(max(1.0 - dot(nz_xy, nz_xy), 0.0));
  let wx = vec3<f32>(nx_z * geom_n.x, nx_xy.y + geom_n.y, nx_xy.x + geom_n.z);
  let wy = vec3<f32>(ny_xy.x + geom_n.x, ny_z * geom_n.y, ny_xy.y + geom_n.z);
  let wz = vec3<f32>(nz_xy.x + geom_n.x, nz_xy.y + geom_n.y, nz_z * geom_n.z);
  let nsum = wx * w.x + wy * w.y + wz * w.z;
  let nlen = length(nsum);
  return select(geom_n, nsum / nlen, nlen > 1e-5);
}
