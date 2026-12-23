#define_import_path forgeax_view::volume_integrate_3d
// UE 5.9 VolumetricFog FinalIntegrationCS equivalent:
// Marches front-to-back along Z through the 3D scattered radiance volume with analytical
// Beer-Lambert step integration, writing cumulative (inscatter.rgb, transmittance) into
// the 3D IntegratedLightScattering texture consumed by opaque composite, SLW, and translucents.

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

@group(0) @binding(0) var scatter_3d : texture_3d<f32>;
@group(0) @binding(1) var integrated_3d : texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> volume_view : View;
@group(0) @binding(3) var<uniform> volume_set : VolumeSet;

fn reconstruct_world(uv : vec2<f32>, depth : f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let world = volume_view.inverseViewProj * clip;
  return world.xyz / max(abs(world.w), 1e-30);
}

fn froxel_slice_distance(slice_norm : f32, near_z : f32, max_dist : f32) -> f32 {
  let span = max(max_dist - near_z, 1e-3);
  return near_z + span * pow(saturate(slice_norm), VOLUME_SLICE_EXPONENT);
}

@compute @workgroup_size(8, 8, 1)
fn volume_integrate(@builtin(global_invocation_id) id : vec3<u32>) {
  let dims = textureDimensions(integrated_3d);
  if (id.x >= dims.x || id.y >= dims.y) { return; }

  let uv = (vec2<f32>(id.xy) + vec2<f32>(0.5)) / vec2<f32>(dims.xy);
  let origin = reconstruct_world(uv, 1.0);
  let far_point = reconstruct_world(uv, 0.5);
  let ray_dir = normalize(far_point - origin);
  let ray_secant = select(
    1.0 / max((volume_view.worldViewProj * vec4<f32>(ray_dir, 0.0)).w, 1e-5),
    1.0,
    volume_view.temporalProjection.z > 0.5,
  );

  let near_z = max(volume_view.temporalProjection.x, 0.05);
  let scene_max_dist = max(volume_set.scene.optics.x, near_z + 0.1);

  var accum_scattering = vec3<f32>(0.0);
  var accum_transmittance = 1.0;

  for (var z = 0u; z < dims.z; z = z + 1u) {
    let slice_data = textureLoad(scatter_3d, vec3<i32>(i32(id.x), i32(id.y), i32(z)), 0);
    let inscatter = max(slice_data.rgb, vec3<f32>(0.0));
    let extinction = max(slice_data.a, 0.0);
    let z0 = froxel_slice_distance(f32(z) / f32(dims.z), near_z, scene_max_dist);
    let z1 = froxel_slice_distance(f32(z + 1u) / f32(dims.z), near_z, scene_max_dist);
    let step_len = max(z1 - z0, 0.0) * ray_secant;

    let step_trans = exp(-extinction * step_len);
    let step_scatter = select(
      inscatter * step_len,
      inscatter * (1.0 - step_trans) / max(extinction, EPSILON),
      extinction > EPSILON,
    );
    accum_scattering += accum_transmittance * step_scatter;
    accum_transmittance *= step_trans;

    textureStore(
      integrated_3d,
      vec3<u32>(id.x, id.y, z),
      vec4<f32>(accum_scattering, accum_transmittance),
    );
  }
}
