
// Pass 5B: ScreenProbeFixupBorders + 3-level mipmap for rough specular in GI resolve.
// Supports both Uniform and Adaptive Screen Probes across gridW x atlasH.

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var t_sp_oct: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> sp_ctrl: array<u32>;
@group(0) @binding(4) var out_mip0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out_mip1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var out_mip2: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_m0: array<vec3<f32>, 64>;
var<workgroup> wg_m1: array<vec3<f32>, 16>;
var<workgroup> wg_m2: array<vec3<f32>, 4>;
var<workgroup> wg_valid: f32;

@compute @workgroup_size(16, 16, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_dynamic_gi.probe_grid.x + 0.5);
  let grid_h = i32(u_dynamic_gi.probe_grid.y + 0.5);
  let atlas_h = i32(u_dynamic_gi.rc_origin0.x + 0.5);
  let max_adaptive = u32(u_dynamic_gi.rc_origin0.y + 0.5);
  let pc = vec2<i32>(wid.xy);
  if (pc.x >= grid_w || pc.y >= atlas_h) {
    return;
  }

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  if (probe_idx >= total_probes) {
    return;
  }

  if (lid.x == 0u && lid.y == 0u) {
    wg_valid = sp_probe_hdr1[probe_idx].w;
  }
  if (lid.x < 8u && lid.y < 8u) {
    let oct_res = select(8, 16, u_dynamic_gi.sp_scalability.y > 12.0);
    if (oct_res == 16) {
      let base = pc * 16 + vec2<i32>(lid.xy) * 2;
      var sum = vec3<f32>(0.0);
      var wsum = 0.0;
      for (var dy = 0; dy < 2; dy = dy + 1) {
        for (var dx = 0; dx < 2; dx = dx + 1) {
          let s = textureLoad(t_sp_oct, base + vec2<i32>(dx, dy), 0);
          if (s.a > 0.0005) {
            sum += max(s.rgb, vec3<f32>(0.0));
            wsum += 1.0;
          }
        }
      }
      wg_m0[lid.y * 8u + lid.x] = select(vec3<f32>(0.0), sum / max(wsum, 1.0), wsum > 0.0);
    } else {
      let s = textureLoad(t_sp_oct, pc * 8 + vec2<i32>(lid.xy), 0);
      wg_m0[lid.y * 8u + lid.x] = select(vec3<f32>(0.0), max(s.rgb, vec3<f32>(0.0)), s.a > 0.0005);
    }
  }
  workgroupBarrier();

  let is_valid = wg_valid >= 0.5;
  let w0 = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(4), 8);
  let v0 = select(vec3<f32>(0.0), wg_m0[u32(w0.y) * 8u + u32(w0.x)], is_valid);
  textureStore(out_mip0, pc * 16 + vec2<i32>(lid.xy), vec4<f32>(v0, 1.0));

  if (lid.x < 4u && lid.y < 4u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let avg = (
      wg_m0[by * 8u + bx] +
      wg_m0[by * 8u + bx + 1u] +
      wg_m0[(by + 1u) * 8u + bx] +
      wg_m0[(by + 1u) * 8u + bx + 1u]
    ) * 0.25;
    wg_m1[lid.y * 4u + lid.x] = avg;
  }
  workgroupBarrier();

  if (lid.x < 8u && lid.y < 8u) {
    let w1 = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(2), 4);
    let v1 = select(vec3<f32>(0.0), wg_m1[u32(w1.y) * 4u + u32(w1.x)], is_valid);
    textureStore(out_mip1, pc * 8 + vec2<i32>(lid.xy), vec4<f32>(v1, 1.0));
  }

  if (lid.x < 2u && lid.y < 2u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let avg = (
      wg_m1[by * 4u + bx] +
      wg_m1[by * 4u + bx + 1u] +
      wg_m1[(by + 1u) * 4u + bx] +
      wg_m1[(by + 1u) * 4u + bx + 1u]
    ) * 0.25;
    wg_m2[lid.y * 2u + lid.x] = avg;
  }
  workgroupBarrier();

  if (lid.x < 4u && lid.y < 4u) {
    let w2 = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(1), 2);
    let v2 = select(vec3<f32>(0.0), wg_m2[u32(w2.y) * 2u + u32(w2.x)], is_valid);
    textureStore(out_mip2, pc * 4 + vec2<i32>(lid.xy), vec4<f32>(v2, 1.0));
  }
}
