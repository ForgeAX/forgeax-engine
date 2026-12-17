
__FX_RTPL_0__
struct VolumeSliceParams {
  extent: vec3<u32>,
  slice: u32,
};
@group(0) @binding(0) var<uniform> u_slice: VolumeSliceParams;

__FX_RTPL_1__

@fragment
fn fs_volume_slice(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let x = min(u32(pos.x), u_slice.extent.x - 1u);
  let y = min(u32(pos.y), u_slice.extent.y - 1u);
  let v = clamp(volumeValue(vec3<u32>(x, y, u_slice.slice), u_slice.extent), 0.0, 1.0);
  return vec4<f32>(v, 0.0, 0.0, 1.0);
}
