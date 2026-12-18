
const _SLM_SKY_MISS_DISTANCE: f32 = 1000.0;
const _SLM_NEAREST_DEPTH_EPSILON: f32 = 0.0005;

fn _slm_one_minus_exp_neg(x: f32) -> f32 {
  let safeX = max(x, 0.0);
  if (safeX < 0.001) {
    let x2 = safeX * safeX;
    return safeX * (1.0 - safeX * 0.5 + x2 / 6.0 - safeX * x2 / 24.0);
  }
  return 1.0 - exp(-safeX);
}

fn _slm_single_scatter_integral(sigmaS: f32, sigmaT: f32, dist: f32) -> f32 {
  let safeS = max(sigmaS, 0.0);
  let safeD = max(dist, 0.0);
  let ext = max(sigmaT, 0.0);
  if (ext <= 0.0) {
    return safeS * safeD;
  }
  return safeS * _slm_one_minus_exp_neg(ext * safeD) / ext;
}

fn _slm_fresnel_weight(normal: vec3<f32>, viewDir: vec3<f32>, ior: f32) -> f32 {
  let f = (ior - 1.0) / (ior + 1.0);
  let f0 = f * f;
  return clamp(f0 + (1.0 - f0) * pow(1.0 - max(dot(normal, viewDir), 0.0), 5.0), 0.0, 1.0);
}

fn _slm_sun_glint(
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  lightDir: vec3<f32>,
  roughness: f32,
  footprintVariance: f32,
) -> f32 {
  let mirrored = reflect(-lightDir, normal);
  let cosine = max(dot(mirrored, viewDir), 0.0);
  let shininess = clamp(2.0 / (roughness * roughness + footprintVariance) - 2.0, 1.0, 1000.0);
  return 0.5 * pow(cosine, shininess);
}

fn _slm_reconstruct_world(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let world = u_medium_frame.inv_view_proj * clip;
  return world.xyz / max(abs(world.w), 1e-30);
}

fn _slm_view_dir(worldPos: vec3<f32>) -> vec3<f32> {
  if (u_medium_frame.frame_meta.y >= 0.5) {
    let nearH = u_medium_frame.inv_view_proj * vec4<f32>(0.0, 0.0, 1.0, 1.0);
    let farH = u_medium_frame.inv_view_proj * vec4<f32>(0.0, 0.0, 0.5, 1.0);
    let nearW = nearH.xyz / max(abs(nearH.w), 1e-30);
    let farW = farH.xyz / max(abs(farH.w), 1e-30);
    return normalize(nearW - farW);
  }
  return normalize(u_view.camera_pos_exposure.xyz - worldPos);
}
