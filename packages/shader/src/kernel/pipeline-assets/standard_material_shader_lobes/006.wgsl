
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
