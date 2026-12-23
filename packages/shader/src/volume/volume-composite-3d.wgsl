#define_import_path forgeax_view::volume_composite_3d
// UE 5.9 VolumetricFog per-pixel 3D IntegratedLightScattering opaque composite:
// Hardware trilinear lookup at exact per-pixel linear scene depth eliminates silhouette
// depth-edge halos without needing a 9-tap bilateral depth-rejection pass.

struct VolumeDepthView {
  _prefix : array<vec4<f32>, 6>,
  cameraPos : vec4<f32>,
  _lightViewProjA : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  _middle : array<vec4<f32>, 34>,
  temporalCurrentViewProj : mat4x4<f32>,
  temporalPreviousViewProj : mat4x4<f32>,
  // x = nearZ, y = farZ, z = isOrtho, w = volumetricMaxDist
  temporalProjection : vec4<f32>,
};

struct VolumeOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

const VOLUME_SLICE_INV_EXPONENT : f32 = 0.666666667;

@group(0) @binding(0) var integrated_3d : texture_3d<f32>;
@group(0) @binding(1) var volume_sampler : sampler;
#ifdef VOLUME_MSAA_DEPTH
@group(0) @binding(2) var scene_depth : texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var scene_depth : texture_depth_2d;
#endif
@group(0) @binding(3) var<uniform> volume_view : VolumeDepthView;
#ifdef LIGHT_SHAFT_OCCLUSION
@group(0) @binding(4) var light_shaft_occlusion : texture_2d<f32>;
#endif

@vertex
fn volume_vs(@builtin(vertex_index) index : u32) -> VolumeOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var output : VolumeOutput;
  output.position = vec4<f32>(positions[index], 0.0, 1.0);
  output.uv = vec2<f32>(
    positions[index].x * 0.5 + 0.5,
    0.5 - positions[index].y * 0.5,
  );
  return output;
}

fn linear_scene_view_depth(uv : vec2<f32>) -> f32 {
  let dimensions = max(vec2<f32>(textureDimensions(scene_depth)), vec2<f32>(1.0));
  let pixel = vec2<i32>(clamp(uv * dimensions, vec2<f32>(0.0), dimensions - vec2<f32>(1.0)));
  let device_depth = textureLoad(scene_depth, pixel, 0);
  if (device_depth <= 0.0) { return 1e30; }
  if (volume_view.temporalProjection.z >= 0.5) {
    return volume_view.temporalProjection.y -
      device_depth * (volume_view.temporalProjection.y - volume_view.temporalProjection.x);
  }
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, device_depth, 1.0);
  let world = volume_view.inverseViewProj * clip;
  let world_position = world.xyz / max(abs(world.w), 1e-30);
  let curr_clip = volume_view.temporalCurrentViewProj * vec4<f32>(world_position, 1.0);
  return max(curr_clip.w, 0.0);
}

@fragment
fn volume_fs(input : VolumeOutput) -> @location(0) vec4<f32> {
  let near_z = max(volume_view.temporalProjection.x, 0.05);
  let max_dist = max(volume_view.temporalProjection.w, near_z + 0.1);
  let span = max(max_dist - near_z, 1e-3);
  let view_z = linear_scene_view_depth(input.uv);
  let norm_z = clamp((view_z - near_z) / span, 0.0, 1.0);
  let slice_u = pow(norm_z, VOLUME_SLICE_INV_EXPONENT);
  let vol_dims = max(vec3<f32>(textureDimensions(integrated_3d, 0)), vec3<f32>(1.0));
  let half_tex = vec3<f32>(0.5) / vol_dims;
  let slice_coord = slice_u * vol_dims.z;
  let tex_z = (slice_coord - 0.5) / vol_dims.z;
  let uvw = clamp(vec3<f32>(input.uv, tex_z), half_tex, vec3<f32>(1.0) - half_tex);
  var sample = textureSampleLevel(integrated_3d, volume_sampler, uvw, 0.0);
  // Smooth fade within slice 0 from vacuum (0,0,0,1) at near_z to integrated_3d[0] at slice_coord == 1.
  if (slice_coord < 1.0) {
    sample = mix(vec4<f32>(0.0, 0.0, 0.0, 1.0), sample, saturate(slice_coord));
  }
  let transmittance = saturate(sample.a);
  let pre_exposure = select(1.0, volume_view._prefix[4].w, volume_view._prefix[4].w > 0.0);
#ifdef LIGHT_SHAFT_OCCLUSION
  let occDims = max(vec2<f32>(textureDimensions(light_shaft_occlusion)), vec2<f32>(1.0));
  let occHalf = vec2<f32>(0.5) / occDims;
  let occUv = clamp(input.uv, occHalf, vec2<f32>(1.0) - occHalf);
  let occ = saturate(textureSampleLevel(light_shaft_occlusion, volume_sampler, occUv, 0.0).r);
  return vec4<f32>(sample.rgb * pre_exposure * occ, 1.0 - transmittance);
#else
  return vec4<f32>(sample.rgb * pre_exposure, 1.0 - transmittance);
#endif
}
