
fn sample_ggx_vndf(v_local: vec3<f32>, alpha: f32, u: vec2<f32>) -> vec3<f32> {
  let vh = normalize(vec3<f32>(alpha * v_local.x, alpha * v_local.y, max(v_local.z, 1e-4)));
  let lensq = vh.x * vh.x + vh.y * vh.y;
  let t1 = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-vh.y, vh.x, 0.0) / sqrt(lensq), lensq > 1e-7);
  let t2 = cross(vh, t1);
  let r = sqrt(clamp(u.x, 0.0, 0.9999));
  let phi = 2.0 * PI * u.y;
  let p1 = r * cos(phi);
  var p2 = r * sin(phi);
  let s = 0.5 * (1.0 + vh.z);
  p2 = (1.0 - s) * sqrt(max(1.0 - p1 * p1, 0.0)) + s * p2;
  let nh = p1 * t1 + p2 * t2 + sqrt(max(1.0 - p1 * p1 - p2 * p2, 0.0)) * vh;
  return normalize(vec3<f32>(alpha * nh.x, alpha * nh.y, max(nh.z, 1e-4)));
}
