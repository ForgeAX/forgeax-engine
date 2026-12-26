// Pass 1A: Build 6-Mip Half-Res Reverse-Z Furthest/Closest HZB Pyramid across two passes:
//   - cs_main: builds mips 0..3 from full-res t_depth in one 8x8 workgroup pass and zeros sp_ctrl[0..3].
//   - cs_reduce_upper: builds mips 4..5 from mip 3 in one 4x4 workgroup pass (handling odd-dim tails).
//   .r = min_z (Furthest-HZB, used by Short-Range GTAO)
//   .g = max_z (Closest-HZB, used by hierarchical Screen-Space Tracing)

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var out_hzb_m0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var out_hzb_m1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var out_hzb_m2: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out_hzb_m3: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(7) var t_hzb_m3: texture_2d<f32>;
@group(0) @binding(8) var out_hzb_m4: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var out_hzb_m5: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_m0: array<vec2<f32>, 64>;
var<workgroup> wg_m1: array<vec2<f32>, 16>;
var<workgroup> wg_m2: array<vec2<f32>, 4>;
var<workgroup> wg_m4: array<vec2<f32>, 16>;

fn combine_hzb2(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(min(a.x, b.x), max(a.y, b.y));
}

fn combine_hzb4(a: vec2<f32>, b: vec2<f32>, c: vec2<f32>, d: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(min(min(a.x, b.x), min(c.x, d.x)), max(max(a.y, b.y), max(c.y, d.y)));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(global_invocation_id) gid: vec3<u32>,
) {
  if (gid.x == 0u && gid.y == 0u) {
    atomicStore(&sp_ctrl[0], 0u);
    atomicStore(&sp_ctrl[1], 0u);
    atomicStore(&sp_ctrl[2], 0u);
    atomicStore(&sp_ctrl[3], 0u);
  }
  let _keep_u = u_lumen.screen_frame.x;
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let m0_dims = vec2<i32>(textureDimensions(out_hzb_m0));
  let px0 = vec2<i32>(gid.xy);
  let clamped0 = clamp(px0, vec2<i32>(0), m0_dims - vec2<i32>(1));
  let base = clamped0 * 2;
  let d00 = textureLoad(t_depth, clamp(base + vec2<i32>(0, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d10 = textureLoad(t_depth, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d01 = textureLoad(t_depth, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d11 = textureLoad(t_depth, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let v0 = vec2<f32>(min(min(d00, d10), min(d01, d11)), max(max(d00, d10), max(d01, d11)));
  wg_m0[lid.y * 8u + lid.x] = v0;
  if (px0.x < m0_dims.x && px0.y < m0_dims.y) {
    textureStore(out_hzb_m0, px0, vec4<f32>(v0.x, v0.y, 0.0, 1.0));
  }
  workgroupBarrier();

  if (lid.x < 4u && lid.y < 4u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let v1 = combine_hzb4(
      wg_m0[by * 8u + bx],
      wg_m0[by * 8u + bx + 1u],
      wg_m0[(by + 1u) * 8u + bx],
      wg_m0[(by + 1u) * 8u + bx + 1u],
    );
    wg_m1[lid.y * 4u + lid.x] = v1;
    let m1_dims = vec2<i32>(textureDimensions(out_hzb_m1));
    let px1 = vec2<i32>(wid.xy * 4u + lid.xy);
    if (px1.x < m1_dims.x && px1.y < m1_dims.y) {
      textureStore(out_hzb_m1, px1, vec4<f32>(v1.x, v1.y, 0.0, 1.0));
    }
  }
  workgroupBarrier();

  if (lid.x < 2u && lid.y < 2u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let v2 = combine_hzb4(
      wg_m1[by * 4u + bx],
      wg_m1[by * 4u + bx + 1u],
      wg_m1[(by + 1u) * 4u + bx],
      wg_m1[(by + 1u) * 4u + bx + 1u],
    );
    wg_m2[lid.y * 2u + lid.x] = v2;
    let m2_dims = vec2<i32>(textureDimensions(out_hzb_m2));
    let px2 = vec2<i32>(wid.xy * 2u + lid.xy);
    if (px2.x < m2_dims.x && px2.y < m2_dims.y) {
      textureStore(out_hzb_m2, px2, vec4<f32>(v2.x, v2.y, 0.0, 1.0));
    }
  }
  workgroupBarrier();

  if (lid.x == 0u && lid.y == 0u) {
    let v3 = combine_hzb4(wg_m2[0], wg_m2[1], wg_m2[2], wg_m2[3]);
    let m3_dims = vec2<i32>(textureDimensions(out_hzb_m3));
    let px3 = vec2<i32>(wid.xy);
    if (px3.x < m3_dims.x && px3.y < m3_dims.y) {
      textureStore(out_hzb_m3, px3, vec4<f32>(v3.x, v3.y, 0.0, 1.0));
    }
  }
}

@compute @workgroup_size(4, 4, 1)
fn cs_reduce_upper(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(global_invocation_id) gid: vec3<u32>,
) {
  let _keep_u = u_lumen.ao_scalability.w;
  let m3_dims = vec2<i32>(textureDimensions(t_hzb_m3, 0));
  let m4_dims = vec2<i32>(textureDimensions(out_hzb_m4));
  let px4 = vec2<i32>(gid.xy);
  let clamped4 = clamp(px4, vec2<i32>(0), m4_dims - vec2<i32>(1));
  let base = clamped4 * 2;
  let s00 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(0, 0), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
  let s10 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
  let s01 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
  let s11 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
  var v4 = combine_hzb4(s00, s10, s01, s11);
  // Conservative odd-dimension tail reduction so Closest/Furthest HZB never drops the last row/column.
  let extra_x = (clamped4.x == m4_dims.x - 1) && ((m3_dims.x & 1) != 0) && (base.x + 2 < m3_dims.x);
  let extra_y = (clamped4.y == m4_dims.y - 1) && ((m3_dims.y & 1) != 0) && (base.y + 2 < m3_dims.y);
  if (extra_x) {
    let sx0 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(2, 0), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
    let sx1 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(2, 1), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
    v4 = combine_hzb2(v4, combine_hzb2(sx0, sx1));
  }
  if (extra_y) {
    let sy0 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(0, 2), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
    let sy1 = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(1, 2), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
    v4 = combine_hzb2(v4, combine_hzb2(sy0, sy1));
  }
  if (extra_x && extra_y) {
    let sxy = textureLoad(t_hzb_m3, clamp(base + vec2<i32>(2, 2), vec2<i32>(0), m3_dims - vec2<i32>(1)), 0).xy;
    v4 = combine_hzb2(v4, sxy);
  }
  wg_m4[lid.y * 4u + lid.x] = v4;
  if (px4.x < m4_dims.x && px4.y < m4_dims.y) {
    textureStore(out_hzb_m4, px4, vec4<f32>(v4.x, v4.y, 0.0, 1.0));
  }
  workgroupBarrier();

  if (lid.x < 2u && lid.y < 2u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    var v5 = combine_hzb4(
      wg_m4[by * 4u + bx],
      wg_m4[by * 4u + bx + 1u],
      wg_m4[(by + 1u) * 4u + bx],
      wg_m4[(by + 1u) * 4u + bx + 1u],
    );
    let m5_dims = vec2<i32>(textureDimensions(out_hzb_m5));
    let px5 = vec2<i32>(wid.xy * 2u + lid.xy);
    if (px5.x < m5_dims.x && px5.y < m5_dims.y) {
      let base5_m3 = px5 * 4;
      let odd5_x = (px5.x == m5_dims.x - 1) && ((m4_dims.x & 1) != 0);
      let odd5_y = (px5.y == m5_dims.y - 1) && ((m4_dims.y & 1) != 0);
      if (odd5_x) {
        for (var oy = 0; oy < 4; oy = oy + 1) {
          let c = clamp(base5_m3 + vec2<i32>(4, oy), vec2<i32>(0), m3_dims - vec2<i32>(1));
          v5 = combine_hzb2(v5, textureLoad(t_hzb_m3, c, 0).xy);
          let c2 = clamp(base5_m3 + vec2<i32>(5, oy), vec2<i32>(0), m3_dims - vec2<i32>(1));
          v5 = combine_hzb2(v5, textureLoad(t_hzb_m3, c2, 0).xy);
        }
      }
      if (odd5_y) {
        for (var ox = 0; ox < 4; ox = ox + 1) {
          let c = clamp(base5_m3 + vec2<i32>(ox, 4), vec2<i32>(0), m3_dims - vec2<i32>(1));
          v5 = combine_hzb2(v5, textureLoad(t_hzb_m3, c, 0).xy);
          let c2 = clamp(base5_m3 + vec2<i32>(ox, 5), vec2<i32>(0), m3_dims - vec2<i32>(1));
          v5 = combine_hzb2(v5, textureLoad(t_hzb_m3, c2, 0).xy);
        }
      }
      if (odd5_x && odd5_y) {
        let c = clamp(m3_dims - vec2<i32>(1), vec2<i32>(0), m3_dims - vec2<i32>(1));
        v5 = combine_hzb2(v5, textureLoad(t_hzb_m3, c, 0).xy);
      }
      textureStore(out_hzb_m5, px5, vec4<f32>(v5.x, v5.y, 0.0, 1.0));
    }
  }
}
