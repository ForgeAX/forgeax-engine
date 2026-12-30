// 3D Surface Cache Card OBB Wireframe Overlay (`surface-cache-card-placement`).
// Draws the 12 edges (24 line-list vertices) of every allocated `GpuCardData` OBB directly from
// GPU storage buffers, depth-tested against the scene Reverse-Z depth buffer so only visible
// card bounds appear without clutter. Front projection face (+Z) is highlighted bright white-tinted,
// while depth-slab side/back edges use a subtle Card-ID color tint.

struct ScCardObbUniforms {
  view_proj: mat4x4<f32>,
  // xyz = camera world pos, w = unused
  cam_pos: vec4<f32>,
  // x = width, y = height, z = 0, w = 0
  dims: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_obb: ScCardObbUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var<storage, read> s_cards: array<GpuCardData>;
#ifdef MSAA_DEPTH
@group(0) @binding(3) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(3) var t_depth: texture_depth_2d;
#endif

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
};

fn sc_obb_card_color(card_idx: u32) -> vec3<f32> {
  let h = fract(f32(card_idx) * 0.61803398875 + 0.13);
  let k = vec3<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0);
  let p = abs(fract(vec3<f32>(h) + k) * 6.0 - vec3<f32>(3.0));
  let rgb = saturate(p - vec3<f32>(1.0));
  return mix(vec3<f32>(1.0), rgb, 0.72);
}

fn sc_obb_corner(c_idx: u32) -> vec3<f32> {
  let sx = select(-1.0, 1.0, (c_idx & 1u) != 0u);
  let sy = select(-1.0, 1.0, (c_idx & 2u) != 0u);
  let sz = select(-1.0, 1.0, (c_idx & 4u) != 0u);
  return vec3<f32>(sx, sy, sz);
}

fn sc_obb_edge_corner(vid: u32) -> u32 {
  // 12 edges x 2 vertices = 24 vertices:
  //   0..7:   front projection face (+Z, corners 4,5,7,6)
  //   8..15:  back face (-Z, corners 0,1,3,2)
  //   16..23: 4 depth-projection struts connecting -Z to +Z
  switch (vid) {
    case 0u: { return 4u; }
    case 1u: { return 5u; }
    case 2u: { return 5u; }
    case 3u: { return 7u; }
    case 4u: { return 7u; }
    case 5u: { return 6u; }
    case 6u: { return 6u; }
    case 7u: { return 4u; }
    case 8u: { return 0u; }
    case 9u: { return 1u; }
    case 10u: { return 1u; }
    case 11u: { return 3u; }
    case 12u: { return 3u; }
    case 13u: { return 2u; }
    case 14u: { return 2u; }
    case 15u: { return 0u; }
    case 16u: { return 0u; }
    case 17u: { return 4u; }
    case 18u: { return 1u; }
    case 19u: { return 5u; }
    case 20u: { return 2u; }
    case 21u: { return 6u; }
    case 22u: { return 3u; }
    default: { return 7u; }
  }
}

fn sc_obb_cull() -> VsOut {
  return VsOut(vec4<f32>(2.0, 2.0, 0.0, 1.0), vec3<f32>(0.0));
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  if (iid >= u_sc.counts.y || iid >= arrayLength(&s_cards)) {
    return sc_obb_cull();
  }
  let card = s_cards[iid];
  let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
  let has_pages = ((packed_meta >> 24u) & 1u) != 0u;
  if (!has_pages) {
    return sc_obb_cull();
  }

  let ext = sc_card_local_extent(card);
  let axes = sc_card_world_axes(card);
  let origin = sc_card_world_origin(card);
  let corner = sc_obb_corner(sc_obb_edge_corner(vid));
  let wp = origin + axes * (corner * ext);
  let clip = u_obb.view_proj * vec4<f32>(wp, 1.0);

  let base = sc_obb_card_color(iid);
  let is_front = vid < 8u;
  let col = select(base * 0.55, mix(base, vec3<f32>(1.0), 0.45), is_front);
  return VsOut(clip, col);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (in.pos.z <= 0.0 || in.pos.z >= 1.0) {
    discard;
  }
#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let uv = in.pos.xy / max(u_obb.dims.xy, vec2<f32>(1.0));
  let d_px = clamp(vec2<i32>(floor(uv * vec2<f32>(d_dims))), vec2<i32>(0), d_dims - vec2<i32>(1));
  let scene_z = textureLoad(t_depth, d_px, 0);
  // Reverse-Z visibility check with small forward bias so edges flush with mesh AABBs stay crisp.
  if (in.pos.z + 0.0008 < scene_z) {
    discard;
  }
  return vec4<f32>(in.color, 1.0);
}
