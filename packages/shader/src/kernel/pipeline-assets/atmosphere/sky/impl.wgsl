
@group(0) @binding(__FX_TPL_0__) var t_atmo_cloud_shadow: texture_2d<f32>;
fn atmosphere_scene_visibility(m: AtmosphereMedium, p: vec3<f32>) -> f32 {
  let strength = __FX_TPL_1__.cloudShadowRight.w;
  let extent = __FX_TPL_2__.cloudShadowProjection.x;
  if (strength <= 0.0 || extent <= 0.0) {
    return 1.0;
  }
  let map_dir = normalize(cross(__FX_TPL_3__.cloudShadowRight.xyz, __FX_TPL_4__.cloudShadowUp.xyz));
  let sun_dir = normalize(-__FX_TPL_5__.lightDir);
  if (dot(sun_dir, map_dir) < 0.999) {
    return 1.0;
  }
  let world_m = (p - vec3<f32>(0.0, m.originRadius.w, 0.0) + m.originRadius.xyz) * 1000.0;
  let offset = world_m - __FX_TPL_6__.cloudShadowOrigin.xyz;
  let uv = vec2<f32>(dot(offset, __FX_TPL_7__.cloudShadowRight.xyz), dot(offset, __FX_TPL_8__.cloudShadowUp.xyz))
    / extent + vec2<f32>(0.5);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(t_atmo_cloud_shadow));
  let texel = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(texel));
  let frac = fract(texel);
  let last = dims - vec2<i32>(1);
  let a = textureLoad(t_atmo_cloud_shadow, clamp(base, vec2<i32>(0), last), 0).xyz;
  let b = textureLoad(t_atmo_cloud_shadow, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0).xyz;
  let c = textureLoad(t_atmo_cloud_shadow, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0).xyz;
  let d = textureLoad(t_atmo_cloud_shadow, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0).xyz;
  // 65024 in the first lane marks a column the map could not encode: no occlusion known.
  if (max(max(a.x, b.x), max(c.x, d.x)) >= 65024.0) {
    return 1.0;
  }
  let column = mix(mix(a, b, frac.x), mix(c, d, frac.x), frac.y);
  let depth_m = clamp(dot(offset, -map_dir), 0.0, max(__FX_TPL_9__.cloudShadowOrigin.w, 0.0));
  let path_m = max(0.0, depth_m - column.x * 1000.0);
  let tau = min(column.z, column.y * path_m);
  return mix(1.0, exp(-tau), clamp(strength, 0.0, 1.0));
}