
#ifndef CAPSULE_SHADOW_CONSTANTS
const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES: u32 = 64u;
const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULE_VECS: u32 = 128u;
#endif

struct CapsuleShadowFallbackUniform {
  inv_view_proj: mat4x4<f32>,
  to_light_cone: vec4<f32>,
  // x: capsuleCount, y: 0, z: ambientFloor, w: enabled (0|1)
  tile_params: vec4<f32>,
  capsules: array<vec4<f32>, CAPSULE_SHADOW_FALLBACK_MAX_CAPSULE_VECS>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let x = f32((idx << 1u) & 2u);
  let y = f32(idx & 2u);
  return VsOut(vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0), vec2<f32>(x, y));
}

@group(0) @binding(0) var<uniform> u_cap: CapsuleShadowFallbackUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);
  if (u_cap.tile_params.w < 0.5) {
    return base_col;
  }
  let count = min(u32(max(u_cap.tile_params.x, 0.0) + 0.5), CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES);
  if (count == 0u) {
    return base_col;
  }
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }
  let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_cap.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-6);

  let to_light = u_cap.to_light_cone.xyz;
  let cone = u_cap.to_light_cone.w;
  var vis = 1.0;
  for (var i = 0u; i < count; i = i + 1u) {
    let a_r = u_cap.capsules[i * 2u];
    let b_reach = u_cap.capsules[i * 2u + 1u];
    vis = min(vis, capsuleVisibility(wp, to_light, a_r.xyz, a_r.w, b_reach.xyz, b_reach.w, cone));
  }
  if (vis >= 0.9999) {
    return base_col;
  }
  let ambient_floor = clamp(u_cap.tile_params.z, 0.0, 0.95);
  let atten = mix(ambient_floor, 1.0, vis);
  return vec4<f32>(base_col.rgb * atten, base_col.a);
}
