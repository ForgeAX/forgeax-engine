// VolumetricCloud.usf:1854-2042. Each ray owns a 64-slice workgroup. Only the
// authored volume's empty-space output can conservatively reject an entire froxel.
@group(0) @binding(5) var out_empty: texture_storage_2d<r16float, write>;
var<workgroup> front: array<f32, 64>;

fn cloud_froxel(pixel: vec2u, slice: u32, offset: vec3f) -> f32 {
  let uv = (vec2f(pixel) + offset.xy) / vec2f(textureDimensions(out_empty)) + cloud.jitter.xy;
  let ray = cloud_ray(cloud.inv_view_proj, uv);
  let x = cloud_ray(cloud.inv_view_proj, uv + vec2f(cloud.trace.z, 0.0));
  let y = cloud_ray(cloud.inv_view_proj, uv + vec2f(0.0, cloud.trace.w));
  let t = (f32(slice) + offset.z) * cloud.shadow.z;
  var ctx = cloud_volume_context(ray.origin + t * ray.direction, ray.direction, 0.0);
  ctx.sampleDxMeters = x.origin - ray.origin + t * (x.direction - ray.direction);
  ctx.sampleDyMeters = y.origin - ray.origin + t * (y.direction - ray.direction);
  return volumeEmptySpace(ctx);
}

@compute @workgroup_size(1, 1, 64)
fn cs_main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  var occupancy = cloud_froxel(group.xy, index, vec3f(0.5));
  if cloud.exposure.z > 0.0 {
    for (var i = 0u; i < 8u; i += 1u) {
      let corner = vec3f(vec3u(i, i >> 1u, i >> 2u) & vec3u(1u));
      occupancy = max(occupancy, cloud_froxel(group.xy, index, corner));
    }
  }
  let slice = select(64.0, f32(index) + cloud.shadow.w, occupancy > 0.0);
  front[index] = max(0.0, slice * cloud.shadow.z * 0.001);
  workgroupBarrier();
  for (var stride = 32u; stride != 0u; stride >>= 1u) {
    if index < stride { front[index] = min(front[index], front[index + stride]); }
    workgroupBarrier();
  }
  if index == 0u { textureStore(out_empty, group.xy, vec4f(front[0])); }
}
