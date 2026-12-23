#define_import_path forgeax_view::volume_inject_3d
// UE 5.9 VolumetricFog MaterialSetupCS equivalent:
// Evaluates up to 11 volumetric media owners (density 3D textures, procedural grain,
// exponential height falloff, and bounded AABBs) into 3D VBufferA (sigma_s.rgb, sigma_t)
// and VBufferB (emission.rgb, extinction-weighted phaseG). Uses 11/16 sampled textures.

struct VolumeParams {
  bounds_min : vec4<f32>,
  bounds_max : vec4<f32>,
  extinction : vec4<f32>,
  albedo : vec4<f32>,
  emission : vec4<f32>,
  light_direction : vec3<f32>,
  global_view_depth : f32,
  light_color : vec4<f32>,
  optics : vec4<f32>,
  simulation : vec4<f32>,
};

struct VolumeSet {
  scene : VolumeParams,
  members : array<VolumeParams, 11>,
};

const EPSILON : f32 = 1e-5;
const VOLUME_SLICE_EXPONENT : f32 = 1.5;

@group(0) @binding(0) var<uniform> volume_view : View;
@group(0) @binding(1) var<uniform> volume_set : VolumeSet;
@group(0) @binding(2) var density_sampler : sampler;
@group(0) @binding(3) var density0 : texture_3d<f32>;
@group(0) @binding(4) var density1 : texture_3d<f32>;
@group(0) @binding(5) var density2 : texture_3d<f32>;
@group(0) @binding(6) var density3 : texture_3d<f32>;
@group(0) @binding(7) var density4 : texture_3d<f32>;
@group(0) @binding(8) var density5 : texture_3d<f32>;
@group(0) @binding(9) var density6 : texture_3d<f32>;
@group(0) @binding(10) var density7 : texture_3d<f32>;
@group(0) @binding(11) var density8 : texture_3d<f32>;
@group(0) @binding(12) var density9 : texture_3d<f32>;
@group(0) @binding(13) var density10 : texture_3d<f32>;
@group(0) @binding(14) var vbuffer_a : texture_storage_3d<rgba16float, write>;
@group(0) @binding(15) var vbuffer_b : texture_storage_3d<rgba16float, write>;

var<private> volume_params : VolumeParams;
var<private> volume_owner : u32;

fn reconstruct_world(uv : vec2<f32>, depth : f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let world = volume_view.inverseViewProj * clip;
  return world.xyz / max(abs(world.w), 1e-30);
}

fn height_fog_ray_end(direction : vec3<f32>, depth : f32) -> f32 {
  let span = max(depth - volume_view.temporalProjection.x, 0.0);
  if (volume_view.temporalProjection.z > 0.5) { return span; }
  return span / max((volume_view.worldViewProj * vec4<f32>(direction, 0.0)).w, 1e-5);
}

fn sample_volume_texture(source : texture_3d<f32>, coordinate : vec3<f32>) -> vec4<f32> {
  var uvw = coordinate;
  if (volume_params.bounds_max.w > 1.5) {
    let half_texel = vec3<f32>(0.5) / vec3<f32>(textureDimensions(source));
    uvw = clamp(uvw, half_texel, vec3<f32>(1.0) - half_texel);
  }
  return textureSampleLevel(source, density_sampler, uvw, 0.0);
}

fn sample_volume_source(coordinate : vec3<f32>) -> vec4<f32> {
  switch (volume_owner) {
    case 1u: { return sample_volume_texture(density1, coordinate); }
    case 2u: { return sample_volume_texture(density2, coordinate); }
    case 3u: { return sample_volume_texture(density3, coordinate); }
    case 4u: { return sample_volume_texture(density4, coordinate); }
    case 5u: { return sample_volume_texture(density5, coordinate); }
    case 6u: { return sample_volume_texture(density6, coordinate); }
    case 7u: { return sample_volume_texture(density7, coordinate); }
    case 8u: { return sample_volume_texture(density8, coordinate); }
    case 9u: { return sample_volume_texture(density9, coordinate); }
    case 10u: { return sample_volume_texture(density10, coordinate); }
    default: { return sample_volume_texture(density0, coordinate); }
  }
}

fn volume_sample_grain(
  position : vec3<f32>,
  scale : f32,
  time_scaled : vec3<f32>,
  time_scale : f32,
) -> f32 {
  let coordinate = fract((position + time_scaled * time_scale) * scale);
  return sample_volume_source(coordinate).r + 0.5;
}

fn volume_optical_sample(position : vec3<f32>, world_time_seconds : f32) -> vec4<f32> {
  if (volume_params.bounds_max.w > 2.5) { return vec4<f32>(1.0); }
  if (volume_params.bounds_max.w > 0.5) {
    let coordinate = (position - volume_params.bounds_min.xyz) /
      max(volume_params.bounds_max.xyz - volume_params.bounds_min.xyz, vec3<f32>(EPSILON));
    let field = sample_volume_source(saturate(coordinate));
    if (volume_params.bounds_max.w > 1.5) {
      let density_value = max(field.a, 0.0);
      return vec4<f32>(clamp(field.rgb, vec3<f32>(0.0), vec3<f32>(density_value)), density_value);
    }
    return vec4<f32>(max(field.r, 0.0));
  }
  let time_scaled = vec3<f32>(world_time_seconds, 0.0, world_time_seconds * 0.3);
  var grain = volume_sample_grain(position, 0.1, time_scaled, 1.0);
  grain = grain * volume_sample_grain(position, 0.05, time_scaled, 1.0);
  grain = grain * volume_sample_grain(position, 0.02, time_scaled, 2.0);
  return vec4<f32>(max(2.0 * grain - 1.0, 0.0));
}

fn froxel_slice_distance(slice_norm : f32, near_z : f32, max_dist : f32) -> f32 {
  let span = max(max_dist - near_z, 1e-3);
  return near_z + span * pow(saturate(slice_norm), VOLUME_SLICE_EXPONENT);
}

@compute @workgroup_size(4, 4, 4)
fn volume_inject(@builtin(global_invocation_id) id : vec3<u32>) {
  let dims = textureDimensions(vbuffer_a);
  if (any(id >= dims)) { return; }
  let owner_count = clamp(u32(volume_set.scene.bounds_min.w), 1u, 11u);
  let uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(dims.xy);
  let origin = reconstruct_world(uv, 1.0);
  let far_point = reconstruct_world(uv, 0.5);
  let ray_dir = normalize(far_point - origin);

  let near_z = max(volume_view.temporalProjection.x, 0.05);
  let scene_max_dist = max(volume_set.scene.optics.x, near_z + 0.1);
  let ray_secant = select(
    1.0 / max((volume_view.worldViewProj * vec4<f32>(ray_dir, 0.0)).w, 1e-5),
    1.0,
    volume_view.temporalProjection.z > 0.5,
  );
  let vz0 = froxel_slice_distance(f32(id.z) / f32(dims.z), near_z, scene_max_dist);
  let vz1 = froxel_slice_distance(f32(id.z + 1u) / f32(dims.z), near_z, scene_max_dist);
  let t0 = max(vz0 - near_z, 0.0) * ray_secant;
  let t1 = max(vz1 - near_z, 0.0) * ray_secant;
  let cell_mid_dist = 0.5 * (t0 + t1);
  let cell_len = max(t1 - t0, 1e-4);

  var total_sigma_s = vec3<f32>(0.0);
  var total_sigma_t = 0.0;
  var total_emission = vec3<f32>(0.0);
  var weighted_g = 0.0;

  for (var owner = 0u; owner < owner_count; owner = owner + 1u) {
    volume_owner = owner;
    volume_params = volume_set.members[owner];
    var coverage = 1.0;
    var sample_dist = cell_mid_dist;
    if (volume_params.global_view_depth > 0.0) {
      let max_ray = height_fog_ray_end(ray_dir, volume_params.global_view_depth);
      if (t0 >= max_ray) { continue; }
      let ov1 = min(t1, max_ray);
      coverage = saturate((ov1 - t0) / cell_len);
      sample_dist = 0.5 * (t0 + ov1);
    } else {
      let safe_dir = select(ray_dir, vec3<f32>(EPSILON), abs(ray_dir) < vec3<f32>(EPSILON));
      let inv_dir = 1.0 / safe_dir;
      let t_a = (volume_params.bounds_min.xyz - origin) * inv_dir;
      let t_b = (volume_params.bounds_max.xyz - origin) * inv_dir;
      let max_local_ray = height_fog_ray_end(ray_dir, volume_params.optics.x);
      let t_enter = max(max(max(min(t_a.x, t_b.x), min(t_a.y, t_b.y)), min(t_a.z, t_b.z)), 0.0);
      let t_exit = min(min(min(max(t_a.x, t_b.x), max(t_a.y, t_b.y)), max(t_a.z, t_b.z)), max_local_ray);
      if (t_exit <= t_enter) { continue; }
      let ov0 = max(t0, t_enter);
      let ov1 = min(t1, t_exit);
      if (ov1 <= ov0) { continue; }
      coverage = saturate((ov1 - ov0) / cell_len);
      sample_dist = 0.5 * (ov0 + ov1);
    }
    let sample_pos = origin + ray_dir * sample_dist;
    var optical_sample = volume_optical_sample(sample_pos, volume_params.simulation.x);
    if (volume_params.simulation.z > 0.0) {
      let altitude = sample_pos.y - volume_params.simulation.w;
      optical_sample = optical_sample * exp(clamp(-altitude * volume_params.simulation.z, -60.0, 60.0));
    }
    let sigma_scale = max(dot(volume_params.extinction.xyz, vec3<f32>(0.3333333)), 0.0) * coverage;
    let sigma_t = sigma_scale * optical_sample.a;
    let sigma_s = volume_params.albedo.xyz * (optical_sample.rgb * sigma_scale);
    total_sigma_s += sigma_s;
    total_sigma_t += sigma_t;
    total_emission += volume_params.emission.xyz * (optical_sample.a * coverage);
    weighted_g += volume_params.optics.y * sigma_t;
  }

  let eff_g = select(0.0, clamp(weighted_g / max(total_sigma_t, EPSILON), -0.95, 0.95), total_sigma_t > 1e-6);
  textureStore(vbuffer_a, id, vec4<f32>(max(total_sigma_s, vec3<f32>(0.0)), max(total_sigma_t, 0.0)));
  textureStore(vbuffer_b, id, vec4<f32>(max(total_emission, vec3<f32>(0.0)), eff_g));
}
