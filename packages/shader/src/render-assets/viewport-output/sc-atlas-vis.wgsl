// Surface Cache Physical Atlas 2D visualizer (`surface-cache-atlas`).
// Displays a 2x2 mosaic: Top-Left = FinalLighting, Top-Right = DirectLighting,
// Bottom-Left = Albedo (linearized), Bottom-Right = Card Normal, with 128x128 page grid overlay.

struct ScAtlasVisUniforms {
  // x=exposure, y=viewport_w, z=viewport_h, w=0
  params: vec4<f32>,
};

struct GpuSurfaceCacheParams {
  counts: vec4<u32>,
  atlas_pre_exp: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vis: ScAtlasVisUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(3) var t_sc_albedo: texture_2d<f32>;
@group(0) @binding(4) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(5) var t_sc_emissive: texture_2d<f32>;
@group(0) @binding(6) var t_sc_direct: texture_2d<f32>;
@group(0) @binding(7) var t_sc_final: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_sc_albedo, 0));
  if (dims.x <= 1 || dims.y <= 1) {
    return vec4<f32>(0.2, 0.0, 0.2, 1.0);
  }
  let qx = select(0u, 1u, in.uv.x >= 0.5);
  let qy = select(0u, 1u, in.uv.y >= 0.5);
  let local_uv = fract(in.uv * 2.0);
  // Divider between the 4 quadrants.
  if (abs(in.uv.x - 0.5) < 0.002 || abs(in.uv.y - 0.5) < 0.002) {
    return vec4<f32>(0.9, 0.9, 0.9, 1.0);
  }
  let px = clamp(vec2<i32>(floor(local_uv * vec2<f32>(dims))), vec2<i32>(0), dims - vec2<i32>(1));
  let depth = textureLoad(t_sc_depth, px, 0).r;
  let valid = depth < 0.9995;

  let exp_scale = u_sc.atlas_pre_exp.w * max(u_vis.params.x, 1e-4);
  let _unused_em = textureLoad(t_sc_emissive, px, 0).r * 0.0;
  var color = vec3<f32>(0.02, 0.02, 0.03);
  if (valid) {
    if (qx == 0u && qy == 0u) {
      let fin = max(textureLoad(t_sc_final, px, 0).rgb, vec3<f32>(0.0)) * exp_scale;
      color = fin / (vec3<f32>(1.0) + fin) + _unused_em;
    } else if (qx == 1u && qy == 0u) {
      let dir = max(textureLoad(t_sc_direct, px, 0).rgb, vec3<f32>(0.0)) * exp_scale;
      color = dir / (vec3<f32>(1.0) + dir);
    } else if (qx == 0u && qy == 1u) {
      let a = textureLoad(t_sc_albedo, px, 0).rgb;
      color = a * a;
    } else {
      let nxy = textureLoad(t_sc_normal, px, 0).rg * 2.0 - vec2<f32>(1.0);
      let nz = sqrt(max(1.0 - dot(nxy, nxy), 0.0));
      color = vec3<f32>(nxy.x, nxy.y, nz) * 0.5 + vec3<f32>(0.5);
    }
  }

  // Subtle 128x128 physical page grid overlay.
  let mod128 = vec2<u32>(px) & vec2<u32>(127u, 127u);
  let on_page_border = mod128.x == 0u || mod128.y == 0u;
  if (on_page_border) {
    color = mix(color, vec3<f32>(0.25, 0.75, 0.95), 0.45);
  }
  return vec4<f32>(color, 1.0);
}
