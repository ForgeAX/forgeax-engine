__FX_TPL_0__
@group(2) @binding(8) var t_light_function_atlas: texture_2d<f32>;
@group(2) @binding(9) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};
@group(2) @binding(10) var t_light_ies: texture_2d_array<f32>;
@group(2) @binding(11) var t_light_cookie: texture_2d_array<f32>;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(15) var t_cloud_shadow: texture_2d<f32>;
// Beer-Lambert transmittance of the cloud layer toward the light it shadows, at a surface point.
// The map column is (front depth km, mean extinction per m, total optical depth); see
// forgeax_cloud::shadow in the shader package, whose receiver this follows.
fn kernel_cloud_shadow(to_light: vec3<f32>, world_pos: vec3<f32>) -> f32 {
  let strength = u_view.cloud_shadow_up.w;
  let map_dir = u_view.cloud_shadow_dir.xyz;
  if (__FX_SIMPLE_VIEW__ || strength <= 0.0 || dot(to_light, map_dir) < 0.999) {
    return 1.0;
  }
  let offset = world_pos - u_view.cloud_shadow_origin.xyz;
  let uv = vec2<f32>(dot(offset, u_view.cloud_shadow_right.xyz), dot(offset, u_view.cloud_shadow_up.xyz))
    / u_view.cloud_shadow_origin.w + vec2<f32>(0.5);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(t_cloud_shadow));
  let texel = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(texel));
  let frac = fract(texel);
  let last = dims - vec2<i32>(1);
  let a = textureLoad(t_cloud_shadow, clamp(base, vec2<i32>(0), last), 0).xyz;
  let b = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0).xyz;
  let c = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0).xyz;
  let d = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0).xyz;
  // 65024 in the first lane marks a column the map could not encode: no occlusion known.
  if (max(max(a.x, b.x), max(c.x, d.x)) >= 65024.0) {
    return 1.0;
  }
  let column = mix(mix(a, b, frac.x), mix(c, d, frac.x), frac.y);
  let depth_m = clamp(dot(offset, -map_dir), 0.0, max(u_view.cloud_shadow_right.w, 0.0));
  let path_m = max(0.0, depth_m - column.x * 1000.0);
  let tau = min(column.z, column.y * path_m);
  return mix(1.0, exp(-tau), saturate(strength));
}
fn kernel_light_function(light_index: u32, world_pos: vec3<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_function_info)) {
    return vec3<f32>(1.0);
  }
  let info = s_light_function_info[index];
  if (info.worldToLight[3].w == 0.0) {
    return vec3<f32>(1.0);
  }
  let atlas = s_light_function_info[0].params;
  return evaluateLightFunctionInfo(
    info, world_pos, u_view.camera_pos_exposure.xyz,
    t_light_function_atlas, s_env_cube, atlas.x, u32(atlas.y),
  );
}
fn kernel_light_in_range(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> bool {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return true; }
  let inv_range_sq = s_light_modifiers[index].projection.z;
  if (inv_range_sq <= 0.0) { return true; }
  let outgoing = world_pos - light.position_range.xyz;
  return dot(outgoing, outgoing) * inv_range_sq < 1.0;
}
fn kernel_light_function_uv(light_index: u32, uv: vec2<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_function_info)) {
    return vec3<f32>(1.0);
  }
  let info = s_light_function_info[index];
  if (info.worldToLight[3].w == 0.0) {
    return vec3<f32>(1.0);
  }
  let atlas = s_light_function_info[0].params;
  let min_uv = decodeLightFunctionMinUv(info);
  let atlas_uv = min_uv + saturate(uv) * atlas.x;
  let raw = textureSampleLevel(t_light_function_atlas, s_env_cube, atlas_uv, 0.0);
  return decodeLightFunctionSample(raw, u32(atlas.y));
}
fn kernel_light_is_deferred_screen_space(light_index: u32) -> bool {
  if (__FX_SIMPLE_VIEW__) { return false; }
  if (arrayLength(&s_light_function_info) <= 1u || s_light_function_info[0].params.z <= 0.0) {
    return false;
  }
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_function_info)) {
    return false;
  }
  let packed_meta = bitcast<u32>(s_light_function_info[index].params.y);
  return (packed_meta & 0x8000u) != 0u;
}
fn kernel_light_modifiers_only(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  if (__FX_SIMPLE_VIEW__) { return vec3<f32>(1.0); }
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return vec3<f32>(1.0); }
  let modifier = s_light_modifiers[index];
  let ies_slice = modifier.slices.x;
  let cookie_slice = modifier.slices.y;
  if (ies_slice == 0u && cookie_slice == 0u && modifier.projection.z == 0.0) { return vec3<f32>(1.0); }
  let outgoing = world_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) { return vec3<f32>(1.0); }
  let kind = light.flags_meta.x;
  var ies = 1.0;
  var cookie = vec3<f32>(1.0);
  let direction = select(
    lightModifierLocalDirection(outgoing, modifier.axis_x.xyz, modifier.axis_y.xyz),
    spotModifierLocalDirection(outgoing, light.direction_intensity.xyz, modifier.projection.x),
    kind == 2u,
  );
  if (ies_slice > 0u) {
    ies = sampleIesTexture(t_light_ies, s_light_modifier, direction, ies_slice - 1u);
  }
  if (cookie_slice > 0u) {
    if (kind == 2u) {
      cookie = sampleSpotCookieTexture(t_light_cookie, s_light_modifier, direction, light.color_outer_cos.w, modifier.projection.y, cookie_slice - 1u);
    } else if (kind == 3u) {
      let front = cross(modifier.axis_x.xyz, modifier.axis_y.xyz);
      let dist_to_plane = max(dot(front, outgoing), 1e-4);
      let hw = max(modifier.axis_x.w, 1e-4);
      let hh = max(modifier.axis_y.w, 1e-4);
      let uv = vec2<f32>(
        0.5 + 0.5 * dot(modifier.axis_x.xyz, outgoing) / hw,
        0.5 - 0.5 * dot(modifier.axis_y.xyz, outgoing) / hh,
      );
      let footprint = dist_to_plane * inverseSqrt(max(hw * hh, 1e-8));
      let level = clamp(log2(max(footprint, 1e-8)) + 6.0, 0.0, 8.0);
      let fine = floor(level);
      let coarse = min(fine + 1.0, 8.0);
      let b0 = 0.5 / max(256.0 / exp2(fine), 1.0);
      let b1 = 0.5 / max(256.0 / exp2(coarse), 1.0);
      let s0 = textureSampleLevel(t_light_cookie, s_light_modifier, clamp(uv, vec2<f32>(b0), vec2<f32>(1.0 - b0)), cookie_slice - 1u, fine).rgb;
      let s1 = textureSampleLevel(t_light_cookie, s_light_modifier, clamp(uv, vec2<f32>(b1), vec2<f32>(1.0 - b1)), cookie_slice - 1u, coarse).rgb;
      cookie = max(mix(s0, s1, level - fine), vec3<f32>(0.0));
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = saturate(1.0 - range_term * range_term);
  return vec3<f32>(ies) * cookie * (range_factor * range_factor);
}
fn kernel_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  if (__FX_SIMPLE_VIEW__) { return vec3<f32>(1.0); }
  let color = kernel_light_function(light_index, world_pos);
  return color * kernel_light_modifiers_only(light_index, light, world_pos);
}