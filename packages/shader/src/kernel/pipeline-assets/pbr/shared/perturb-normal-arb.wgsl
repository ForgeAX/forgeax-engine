fn perturb_normal_arb(
  q0: vec3<f32>,
  q1: vec3<f32>,
  st0: vec2<f32>,
  st1: vec2<f32>,
  surf_norm: vec3<f32>,
  map_n: vec3<f32>,
  eff_front: bool,
) -> vec3<f32> {
  let n = surf_norm;
  // In WebGPU, dpdy points down (-dFdy_webgl), so (q1_gl = -q1, st1_gl = -st1).
  // The WebGL->WebGPU sign conversion is a constant -1.0 independent of dot(cross(q0, q1), n),
  // which avoids flipping T/B on triangles whose vertex normal opposes face winding.
  let q1perp = cross(n, q1);
  let q0perp = cross(q0, n);
  let t_vec = q1perp * st0.x + q0perp * st1.x;
  let b_vec = q1perp * st0.y + q0perp * st1.y;
  let det = max(dot(t_vec, t_vec), dot(b_vec, b_vec));
  if (det <= 1e-30) {
    return n;
  }
  // Negate (T, B) on backfaces so the two-sided tangent frame flips consistently to (-T, -B, -N).
  let face_sign = select(-1.0, 1.0, eff_front);
  let inv_max = inverseSqrt(det) * face_sign;
  return normalize(t_vec * (map_n.x * inv_max) + b_vec * (map_n.y * inv_max) + n * map_n.z);
}

__FX_TPL_0__

fn decode_tangent_normal(
  n_sample_raw: vec3<f32>,
  normal_scale: vec2<f32>,
  geom_n: vec3<f32>,
  world_t: vec4<f32>,
  _world_b: vec3<f32>,
  dpos_dx: vec3<f32>,
  dpos_dy: vec3<f32>,
  duv_dx: vec2<f32>,
  duv_dy: vec2<f32>,
  eff_front: bool,
) -> vec3<f32> {
  let n_decoded = decodeTangentSpaceNormalRg(n_sample_raw.xy);
  let n_ts = scaleTangentSpaceNormal(n_decoded, normal_scale);
  if (abs(world_t.w) > 1e-4) {
    // Gram-Schmidt re-orthogonalization in FS (V2P-P1-1): project interpolated tangent onto
    // geom_n's tangent plane and derive B = cross(geom_n, t0) * b_sign so (T, B, N) stays
    // strictly unit-orthonormal under non-uniform scale and flips cleanly to (-T, -B, -N) on backfaces.
    let t_proj = world_t.xyz - dot(world_t.xyz, geom_n) * geom_n;
    let t_len2 = dot(t_proj, t_proj);
    if (t_len2 > 1e-10) {
      let t0 = t_proj * inverseSqrt(t_len2);
      let b_sign = select(-1.0, 1.0, world_t.w >= 0.0);
      let t_vec = select(-t0, t0, eff_front);
      let b_vec = cross(geom_n, t0) * b_sign;
      return normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
    }
    return geom_n;
  }
  return perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts, eff_front);
}