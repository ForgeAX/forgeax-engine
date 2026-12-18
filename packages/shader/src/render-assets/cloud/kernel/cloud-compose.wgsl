__FX_RTPL_0__
__FX_RTPL_1__
@group(0) @binding(2) var t_color: texture_2d<f32>;
@group(0) @binding(3) var t_far: texture_2d<f32>;
@group(0) @binding(4) var t_near: texture_2d<f32>;
@group(0) @binding(5) var t_cloud_depth: texture_2d<f32>;

@fragment
fn fs_main(input: CloudVertex) -> @location(0) vec4f {
  let color_size = vec2i(textureDimensions(t_color));
  let pixel = clamp(vec2i(input.position.xy), vec2i(0), color_size - vec2i(1));
  let background = textureLoad(t_color, pixel, 0);
  let scene_meters = cloud_scene_meters(input.uv);
  var transport = vec4f(0.0, 0.0, 0.0, 1.0);
  var visible = true;
  if scene_meters < CLOUD_UNTRACED_DEPTH_METERS {
    // Reconstructed near transport can hold neighboring sky radiance; test this pixel's own
    // opaque surface against the shell before sampling it.
    let ray = cloud_view_ray(input.uv);
    visible = cloud_shell_interval(cloud_planet_position(ray.origin), ray.direction,
      CLOUD_PLANET_RADIUS_METERS, cloud.layer.x, cloud.layer.y, cloud.layer.z, cloud.layer.w,
      true, 0.0, scene_meters).x >= 0.0;
  }
  if visible {
    let size = vec2i(textureDimensions(t_far));
    let position = input.uv * vec2f(size);
    let center = vec2i(floor(position));
    let offset = position - floor(position) - 0.5;
    let side = vec2i(select(vec2f(-1.0), vec2f(1.0), offset >= vec2f(0.0)));
    let amount = abs(offset);
    let last = size - vec2i(1);
    let coords = array<vec2i, 4>(
      clamp(center, vec2i(0), last),
      clamp(center + vec2i(side.x, 0), vec2i(0), last),
      clamp(center + side, vec2i(0), last),
      clamp(center + vec2i(0, side.y), vec2i(0), last));
    var samples: array<CloudReconstructionSample, 4>;
    for (var i = 0u; i < 4u; i += 1u) {
      samples[i] = CloudReconstructionSample(textureLoad(t_far, coords[i], 0),
        textureLoad(t_near, coords[i], 0), textureLoad(t_cloud_depth, coords[i], 0) * 1000.0);
    }
    transport = cloud_bilateral_upsample(samples, scene_meters,
      vec4f((1.0 - amount.x) * (1.0 - amount.y), amount.x * (1.0 - amount.y),
        amount.x * amount.y, (1.0 - amount.x) * amount.y),
      cloud.environment.w);
  }
  if cloud.probe.x == 3.0 { return vec4f(vec3f(transport.a), 1.0); }
  if cloud.probe.x == 4.0 {
    return vec4f(vec3f(select(0.0, 1.0, 1.0 - transport.a > 0.05)), 1.0);
  }
  let cloud_pre_exp = select(1.0, cloud.phase.w, cloud.phase.w > 0.0);
  return vec4f(max(cloud_compose_transport(background.rgb, vec4f(transport.rgb * cloud_pre_exp, transport.a)), vec3f(0.0)), background.a);
}
