
struct Merge {
  a: vec4<f32>, // x = width, y = height, z = blur radius in texels
  b: vec4<f32>, // x = waterYMin, y = waterYMax, z = groundYMin, w = dilation offset m
};
struct WaterInfoMergeResult {
  info: vec4<f32>,
  bed: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Merge;
@group(0) @binding(1) var t_ground: texture_2d<f32>;
@group(0) @binding(2) var t_water: texture_2d<f32>;
@group(0) @binding(3) var t_dilation: texture_2d<f32>;

fn eval_water_info_merge(p: vec2<i32>, size: vec2<i32>) -> WaterInfoMergeResult {
  let ground = textureLoad(t_ground, p, 0);
  let water = textureLoad(t_water, p, 0);
  let dilation = textureLoad(t_dilation, p, 0);
  let water_span = max(u.b.y - u.b.x, 1e-6);
  let ground_span = max(u.b.y - u.b.z, 1e-6);

  var flow = vec2<f32>(0.0);
  var height = 0.0;
  if (water.a > 0.5) {
    // Flow is averaged over the water texels of the blur window; the window stops at the edge.
    let radius = i32(u.a.z);
    var sum = vec2<f32>(0.0);
    var count = 0.0;
    for (var dy = -radius; dy <= radius; dy++) {
      for (var dx = -radius; dx <= radius; dx++) {
        let s = textureLoad(t_water, clamp(p + vec2<i32>(dx, dy), vec2<i32>(0), size - vec2<i32>(1)), 0);
        if (s.a > 0.5) {
          sum += s.yz;
          count += 1.0;
        }
      }
    }
    flow = sum / max(count, 1.0);
    height = clamp((water.r - u.b.x) / water_span, 0.0, 1.0);
  } else if (dilation.a > 0.5) {
    height = clamp((dilation.r - u.b.w - u.b.x) / water_span, 0.0, 1.0);
  }
  let ground_height = select(0.0, clamp((ground.r - u.b.z) / ground_span, 0.0, 1.0), ground.a > 0.5);
  let encoded_flow = clamp(flow / __FX_RTPL_0__ + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let info = vec4<f32>(encoded_flow, height, ground_height);
  // The bed as water surfaces and the shallow solver read it: depth below the highest water
  // level at two ranges, and whether ground was drawn here.
  let bed_depth = u.b.y - ground.r;
  let has_ground = select(0.0, 1.0, ground.a > 0.5);
  let bed = vec4<f32>(
    clamp((bed_depth + 4.0) / 64.0, 0.0, 1.0) * has_ground,
    clamp((bed_depth + 1.0) / 6.0, 0.0, 1.0) * has_ground,
    has_ground,
    1.0,
  );
  return WaterInfoMergeResult(info, bed);
}
