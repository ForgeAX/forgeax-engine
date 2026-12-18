
struct RectLtcSample {
  form_factor: f32,
  direction: vec3<f32>,
};

fn ltc_uv(n: vec3<f32>, v: vec3<f32>, roughness: f32) -> vec2<f32> {
  let lut_scale = 63.0 / 64.0;
  let lut_bias = 0.5 / 64.0;
  let ndotv = clamp(dot(n, v), 0.0, 1.0);
  return vec2<f32>(clamp(roughness, 0.0, 1.0), sqrt(1.0 - ndotv)) * lut_scale + lut_bias;
}

fn ltc_clipped_sphere_form_factor(f: vec3<f32>) -> f32 {
  let magnitude = length(f);
  return max((magnitude * magnitude + f.z) / (magnitude + 1.0), 0.0);
}

fn ltc_edge_vector_form_factor(v1: vec3<f32>, v2: vec3<f32>) -> vec3<f32> {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  let rational = a / b;
  let theta_over_sin = select(
    0.5 * inverseSqrt(max(1.0 - x * x, 1e-7)) - rational,
    rational,
    x > 0.0,
  );
  return cross(v1, v2) * theta_over_sin;
}

fn ltc_evaluate(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  m_inv: mat3x3<f32>,
  light_pos: vec3<f32>,
  half_w_in: vec3<f32>,
  half_h: vec3<f32>,
  two_sided: bool,
) -> RectLtcSample {
  var half_w = half_w_in;
  var rect0 = light_pos + half_w - half_h;
  var rect1 = light_pos - half_w - half_h;
  var rect2 = light_pos - half_w + half_h;
  var rect3 = light_pos + half_w + half_h;
  var light_normal = cross(rect1 - rect0, rect3 - rect0);
  if (dot(light_normal, world_pos - rect0) <= 0.0) {
    if (!two_sided) {
      return RectLtcSample(0.0, light_normal);
    }
    half_w = -half_w;
    rect0 = light_pos + half_w - half_h;
    rect1 = light_pos - half_w - half_h;
    rect2 = light_pos - half_w + half_h;
    rect3 = light_pos + half_w + half_h;
    light_normal = -light_normal;
  }

  let t_cand = v - n * dot(v, n);
  let t_len2 = dot(t_cand, t_cand);
  var tangent = vec3<f32>(1.0, 0.0, 0.0);
  if (t_len2 > 1e-7) {
    tangent = t_cand * inverseSqrt(t_len2);
  } else {
    let fallback = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.x) < 0.9);
    tangent = normalize(cross(fallback, n));
  }
  let bitangent = -cross(n, tangent);
  let basis = mat3x3<f32>(tangent, bitangent, n);
  let xform = m_inv * transpose(basis);

  let c0 = normalize(xform * (rect0 - world_pos));
  let c1 = normalize(xform * (rect1 - world_pos));
  let c2 = normalize(xform * (rect2 - world_pos));
  let c3 = normalize(xform * (rect3 - world_pos));
  let vec_ff =
    ltc_edge_vector_form_factor(c0, c1) +
    ltc_edge_vector_form_factor(c1, c2) +
    ltc_edge_vector_form_factor(c2, c3) +
    ltc_edge_vector_form_factor(c3, c0);
  let ma = m_inv[0].x;
  let mb = m_inv[0].z;
  let mc = m_inv[2].x;
  let md = m_inv[2].z;
  let adjugate = mat3x3<f32>(
    vec3<f32>(md, 0.0, -mb),
    vec3<f32>(0.0, ma * md - mb * mc, 0.0),
    vec3<f32>(-mc, 0.0, ma),
  );
  let orient = select(-1.0, 1.0, ma * md - mb * mc >= 0.0);
  return RectLtcSample(
    ltc_clipped_sphere_form_factor(vec_ff),
    basis * (adjugate * vec_ff) * orient,
  );
}
