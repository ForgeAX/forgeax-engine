// Unpacks Deferred G-Buffer (Full rg32uint or Compact r32uint) into Lumen's standard
// world-space normal, linear diffuse albedo, and metallic/roughness/AO textures so all
// downstream Lumen passes consume a single surface representation without shader duplication.
__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_gbuf_normal: texture_2d<u32>;
@group(0) @binding(3) var t_gbuf_specular: texture_2d<u32>;
@group(0) @binding(4) var t_gbuf_albedo: texture_2d<u32>;
@group(0) @binding(5) var out_normal: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var out_diffuse: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var out_metal_rough: texture_storage_2d<rgba8unorm, write>;

const DEFERRED_GBUFFER_VALID_BIT: u32 = 0x40000000u;
const DEFERRED_GBUFFER_SINGLE_LAYER_WATER_BIT: u32 = 1u << 20u;

fn deferred_compact_lit(b_word: u32) -> bool {
  let model = (b_word >> 24u) & 15u;
  return model == 1u || model == 2u || model == 3u || model == 5u || model == 6u;
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_normal));
  let px = vec2<i32>(gid.xy);
  if (px.x >= dims.x || px.y >= dims.y) {
    return;
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = min(px, max(d_dims - vec2<i32>(1), vec2<i32>(0)));
  let depth = textureLoad(t_depth, dp, 0);

  let n_dims = vec2<i32>(textureDimensions(t_gbuf_normal, 0));
  let np = min(px, max(n_dims - vec2<i32>(1), vec2<i32>(0)));
  let packed_n = textureLoad(t_gbuf_normal, np, 0).rg;

  let s_dims = vec2<i32>(textureDimensions(t_gbuf_specular, 0));
  let sp = min(px, max(s_dims - vec2<i32>(1), vec2<i32>(0)));
  let b_word = textureLoad(t_gbuf_specular, sp, 0).r;

  let a_dims = vec2<i32>(textureDimensions(t_gbuf_albedo, 0));
  let ap = min(px, max(a_dims - vec2<i32>(1), vec2<i32>(0)));
  let c_word = textureLoad(t_gbuf_albedo, ap, 0).r;

  let is_compact = u32(u_lumen.screen_frame.w + 0.5) == 3u;
  let valid = select(
    depth > 0.0 &&
      (packed_n.x & DEFERRED_GBUFFER_VALID_BIT) != 0u &&
      (packed_n.y & DEFERRED_GBUFFER_SINGLE_LAYER_WATER_BIT) == 0u,
    depth > 0.0 && packed_n.x != 0u && deferred_compact_lit(b_word),
    is_compact,
  );
  if (!valid) {
    textureStore(out_normal, px, vec4<f32>(0.0));
    textureStore(out_diffuse, px, vec4<f32>(0.0));
    textureStore(out_metal_rough, px, vec4<f32>(0.0));
    return;
  }

  let n_xyz = vec3<f32>(
    f32(packed_n.x & 1023u),
    f32((packed_n.x >> 10u) & 1023u),
    f32((packed_n.x >> 20u) & 1023u),
  ) * (2.0 / 1023.0) - 1.0;
  let n_len = length(n_xyz);
  let world_n = select(vec3<f32>(0.0, 1.0, 0.0), n_xyz / n_len, n_len > 1e-5);

  var albedo = vec3<f32>(0.0);
  var metallic = 0.0;
  var roughness = 0.5;
  var mat_ao = 1.0;
  var diel_f0 = 0.04;

  if (is_compact) {
    let b_u = unpack4x8unorm(b_word);
    let c_u = unpack4x8unorm(c_word);
    metallic = saturate(b_u.x);
    diel_f0 = b_u.y * 0.08;
    roughness = clamp(b_u.z, 0.04, 1.0);
    let srgb = c_u.rgb;
    albedo = select(
      pow((srgb + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)),
      srgb / 12.92,
      srgb <= vec3<f32>(0.04045),
    );
    mat_ao = saturate(c_u.a);
  } else {
    roughness = clamp(f32(packed_n.y & 255u) / 255.0, 0.04, 1.0);
    mat_ao = saturate(f32((packed_n.y >> 8u) & 255u) / 255.0);
    let am_u = unpack4x8unorm(c_word);
    albedo = am_u.rgb * am_u.rgb;
    metallic = saturate(am_u.a);
    let spec_u = unpack4x8unorm(b_word);
    let diel_rgb = spec_u.rgb * spec_u.rgb;
    diel_f0 = diel_rgb.g;
  }

  textureStore(out_normal, px, vec4<f32>(world_n, 1.0));
  textureStore(out_diffuse, px, vec4<f32>(saturate(albedo), 1.0));
  textureStore(out_metal_rough, px, vec4<f32>(metallic, roughness, mat_ao, saturate(diel_f0 / 0.16)));
}
