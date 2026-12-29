// Shared UE 5.8.1 LumenSceneDirectLighting & Combine data structures and analytic lighting math.

const SC_MAX_LIGHTS_PER_TILE_DEFAULT: u32 = 8u;
const SC_MAX_LIGHTS_PER_TILE_CAP: u32 = 32u;
// UE 5.9.0 `LUMEN_CARD_TILE_SHADOW_DOWNSAMPLE_FACTOR_DWORDS = 8` (256 lights per 8x8 tile).
const SC_SHADOW_DS_WORDS_PER_TILE: u32 = 8u;
// UE 5.9.0 `SHADOW_MASK_CARD_TILE_DWORDS = 32` (16-bit RGB555+1b per texel, 2 texels per u32).
const SC_SHADOW_MASK_TILE_DWORDS: u32 = 32u;
const SC_PAGE_FLAG_JUST_CAPTURED: u32 = 1u;
const SC_PAGE_FLAG_LIGHT_DIRTY: u32 = 2u;
const SC_PAGE_FLAG_UNCAPTURED: u32 = 4u;
const SC_PAGE_FLAG_RESAMPLED: u32 = 8u;
const SC_DEPTH_INVALID: f32 = 0.9995;
const SC_TILE_EMPTY_DEPTH: u32 = 0xffffffffu;
const SC_PI: f32 = 3.141592654;
// UE 5.9.0 r.LumenScene.DirectLighting.HardwareRayTracing.ShadowRayBias = 1.0cm (0.01m), EndBias = 1.0cm.
const SC_SHADOW_RAY_BIAS_M: f32 = 0.01;
const SC_SHADOW_END_BIAS_M: f32 = 0.01;
const SC_RAD_PLANE_WEIGHT_DEPTH_SCALE: f32 = -100.0;
const SC_MAX_VIEWS: u32 = 4u;
const SC_FRUSTUM_PLANES_PER_VIEW: u32 = 6u;

struct GpuCardData {
  rot0_origin_x: vec4<f32>,
  rot1_origin_y: vec4<f32>,
  rot2_origin_z: vec4<f32>,
  mc_origin_axes: vec4<f32>,
  mc_extent_texel: vec4<f32>,
  page_meta: vec4<u32>,
};

struct GpuCardPageData {
  card_meta: vec4<u32>,   // x=card_idx, y=page_table_offset, z=size_xy, w=tiles_xy
  card_uv_rect: vec4<f32>,
  atlas_uv_rect: vec4<f32>,
  temporal: vec4<u32>,    // x=state_slot, y=phys_xy, z=page_flags, w=viewer_dist_cm
};

struct GpuSurfaceCacheParams {
  counts: vec4<u32>,        // x=num_mesh_cards, y=num_cards, z=num_pages, w=atlas_size_u32
  atlas_pre_exp: vec4<f32>, // x=atlas_size_f, y=inv_atlas, z=cached_pre_exp, w=inv_pre_exp
};

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

struct ScDirectUniforms {
  // x=frame_idx, y=max_update_tiles, z=max_card_tiles, w=max_light_tiles
  params0: vec4<u32>,
  // x=max_shadow_traces, y=num_lights, z=atlas_tiles_per_axis, w=update_factor
  params1: vec4<u32>,
  // xyz=camera_pos, w=cached_pre_exposure
  cam_pos_pre_exp: vec4<f32>,
  // x=inv_pre_exposure, y=shadow_bias_m, z=direct_temporal_idx, w=0
  tuning: vec4<f32>,
  // xyz=pre_view_translation (s_lights are in translated-world = world_pos + pre_view_translation)
  pre_view_translation: vec4<f32>,
  // 6 world-space camera frustum planes (nx, ny, nz, d) for UE 2x in-frustum priority boost
  frustum_planes: array<vec4<f32>, 6>,
  // rgb = ground solar transmittance for atmosphere sun light, w = max_lights_per_tile (pow2 1..32, default 8)
  solar_transmittance: vec4<f32>,
  // x = atmosphere sun light index (0xffffffff if none), y = global_lighting_epoch (u16), z = local_change_sc_frame, w = local_rad_sweep_sc_frame
  solar_meta: vec4<u32>,
  // xyz = affected local-light dirty world sphere center, w = radius (<= 0 when none)
  local_dirty_sphere: vec4<f32>,
  // x = far_field_enabled (0/1), y = far_field_max_trace_dist, z = far_field_bias, w = near_field_max_trace_dist
  far_field_params: vec4<f32>,
  // UE 5.9.0 Radiosity scalability & multi-view frustum metadata:
  // x = rad_probe_spacing (4 or 8), y = rad_hemi_res (3 or 4), z = num_views (1..4), w = 0
  rad_params: vec4<u32>,
  // x = max_distance_from_frustum_to_prioritize (UE 5.9.0 default 5.0m = 500cm, <0 disables), yzw = 0
  frustum_padding: vec4<f32>,
  // Views 1..3: up to 3 extra view frustums (3 * 6 = 18 world-space planes, SC_MAX_VIEWS = 4)
  extra_frustum_planes: array<vec4<f32>, 18>,
  // Cloud shadow map Beer-Lambert transmittance parameters (zero cost when cloud_shadow_up.w <= 0.0):
  cloud_shadow_origin: vec4<f32>, // xyz light-plane origin, w lateral extent (m)
  cloud_shadow_right: vec4<f32>,  // xyz right axis, w far depth (m)
  cloud_shadow_up: vec4<f32>,     // xyz up axis, w strength (<= 0 disables cloud shadow)
  cloud_shadow_dir: vec4<f32>,    // xyz unit direction toward shadowed light, w = 0
};

struct ScUpdateContext {
  histogram: array<atomic<u32>, 16>,
  max_update_bucket: u32,
  max_update_bucket_max_tiles: u32,
  bucket_tile_accum: atomic<u32>,
  update_page_count: atomic<u32>,
  card_tile_count: atomic<u32>,
  light_tile_count: atomic<u32>,
  shadow_trace_count: atomic<u32>,
  rad_probe_count: atomic<u32>,
  reserved_tile_count: atomic<u32>,
};

struct ScCardTile {
  page_idx: u32,
  phys_tile_xy: u32, // x = phys_tx | (phys_ty << 16)
  page_tile_xy: u32, // x = local_tx | (local_ty << 16)
  depth_min_max: u32, // pack2x16float(min_d, max_d), or SC_TILE_EMPTY_DEPTH if empty
};

// UE 5.9.0 compacted valid Radiosity probe entry (16B/probe; index 0 is header with tile_idx = num_probes).
struct ScRadProbeItem {
  tile_idx: u32,        // index into s_card_tiles
  probe_atlas_idx: u32, // physical probe atlas index
  // bits 0..1 = px, 2..3 = py, 4..6 = chosen_dx, 7..9 = chosen_dy, 10..20 = probe_ax, 21..31 = probe_ay
  packed_coords: u32,
  temporal_idx: u32,    // per-page IndirectLightingTemporalIndex captured at cull time
};

struct ScLightTile {
  card_tile_idx: u32,
  light_idx: u32,
  slot_and_ds: u32, // bits 0..15 = slot (0..7), bits 16..31 = downsample_level (0 or 1)
  light_kind: u32,
};

// UE 5.9.0 LumenSceneDirectLighting.ush:15-40 `FShadowTrace` packed into 4 bytes (1 u32):
// bits 0..23 = LightTileIndex, bits 24..26 = LightTileCoord.x, bits 27..29 = LightTileCoord.y, bits 30..31 = DownSampleLevel.
struct ScShadowTrace {
  light_tile_idx: u32,
  coord_x: u32,
  coord_y: u32,
  downsample_level: u32,
};

fn sc_pack_shadow_trace(
  light_tile_idx: u32,
  coord_x: u32,
  coord_y: u32,
  downsample_level: u32,
) -> u32 {
  return (light_tile_idx & 0xffffffu) |
    ((coord_x & 7u) << 24u) |
    ((coord_y & 7u) << 27u) |
    ((downsample_level & 3u) << 30u);
}

fn sc_unpack_shadow_trace(packed: u32) -> ScShadowTrace {
  return ScShadowTrace(
    packed & 0xffffffu,
    (packed >> 24u) & 7u,
    (packed >> 27u) & 7u,
    (packed >> 30u) & 3u,
  );
}

// UE 5.9.0 LumenSceneDirectLighting.ush:46-95: 16-bit RGB555+1b ShadowMaskTiles packing.
// Bits 0..4 = R5, 5..9 = G5, 10..14 = B5, 15 = bShadowFactorComplete.
fn sc_pack_shadow_mask16(rgb: vec3<f32>, complete: bool) -> u32 {
  let q = vec3<u32>(clamp(round(saturate(rgb) * 31.0), vec3<f32>(0.0), vec3<f32>(31.0)));
  return (q.r & 0x1fu) |
    ((q.g & 0x1fu) << 5u) |
    ((q.b & 0x1fu) << 10u) |
    select(0u, 0x8000u, complete);
}

fn sc_unpack_shadow_mask16_rgb(m16: u32) -> vec3<f32> {
  return vec3<f32>(
    f32(m16 & 0x1fu),
    f32((m16 >> 5u) & 0x1fu),
    f32((m16 >> 10u) & 0x1fu),
  ) * (1.0 / 31.0);
}

fn sc_unpack_shadow_mask16_complete(m16: u32) -> bool {
  return (m16 & 0x8000u) != 0u;
}

fn sc_is_visible_to_light(rgb: vec3<f32>) -> bool {
  return any(rgb > vec3<f32>(0.01));
}

// UE 5.9.0 LumenSceneLighting.ush:27-37 `GetCardBiasForShadowing` & `GetCardWorldPositionForShadowing`.
fn sc_card_shadow_bias(l: vec3<f32>, world_n: vec3<f32>, bias_value: f32) -> f32 {
  return bias_value + 2.0 * bias_value * saturate(1.0 - dot(l, world_n));
}

fn sc_card_world_pos_for_shadowing(
  world_pos: vec3<f32>,
  l: vec3<f32>,
  world_n: vec3<f32>,
  bias_value: f32,
) -> vec3<f32> {
  return world_pos + l * sc_card_shadow_bias(l, world_n, bias_value);
}

fn sc_shuffle_pick_abs(v: vec3<f32>, code: u32) -> f32 {
  let axis = (code >> 1u) & 3u;
  return abs(select(select(v.z, v.y, axis == 1u), v.x, axis == 0u));
}

fn sc_card_local_extent(card: GpuCardData) -> vec3<f32> {
  let packed = bitcast<u32>(card.mc_origin_axes.w) & 0x1ffu;
  return max(
    vec3<f32>(
      sc_shuffle_pick_abs(card.mc_extent_texel.xyz, packed & 7u),
      sc_shuffle_pick_abs(card.mc_extent_texel.xyz, (packed >> 3u) & 7u),
      sc_shuffle_pick_abs(card.mc_extent_texel.xyz, (packed >> 6u) & 7u),
    ),
    vec3<f32>(1e-4),
  );
}

fn sc_card_world_axes(card: GpuCardData) -> mat3x3<f32> {
  // GpuCardData stores WorldToLocalRot rows = [AxisX, AxisY, AxisZ] transposed,
  // so columns of (rot0, rot1, rot2) are world_axis_x, world_axis_y, world_axis_z.
  let ax = vec3<f32>(card.rot0_origin_x.x, card.rot1_origin_y.x, card.rot2_origin_z.x);
  let ay = vec3<f32>(card.rot0_origin_x.y, card.rot1_origin_y.y, card.rot2_origin_z.y);
  let az = vec3<f32>(card.rot0_origin_x.z, card.rot1_origin_y.z, card.rot2_origin_z.z);
  return mat3x3<f32>(ax, ay, az);
}

fn sc_card_world_origin(card: GpuCardData) -> vec3<f32> {
  return vec3<f32>(card.rot0_origin_x.w, card.rot1_origin_y.w, card.rot2_origin_z.w);
}

// Reconstruct world position from card-page texel coordinate and linear depth in [0, 1].
// Matches `compute_card_capture_matrices` in `surface_cache_capture.rs` & `016.wgsl`.
fn sc_reconstruct_world_pos(
  card: GpuCardData,
  page: GpuCardPageData,
  texel_in_page: vec2<f32>,
  depth01: f32,
) -> vec3<f32> {
  let pw = max(f32(page.card_meta.z & 0xffffu), 1.0);
  let ph = max(f32(page.card_meta.z >> 16u), 1.0);
  let page_uv = (texel_in_page + vec2<f32>(0.5)) / vec2<f32>(pw, ph);
  let card_uv = mix(page.card_uv_rect.xy, page.card_uv_rect.zw, page_uv);
  let ext = sc_card_local_extent(card);
  let local_p = vec3<f32>(
    (card_uv.x * 2.0 - 1.0) * ext.x,
    (1.0 - card_uv.y * 2.0) * ext.y,
    (1.0 - 2.0 * depth01) * ext.z,
  );
  let axes = sc_card_world_axes(card);
  return sc_card_world_origin(card) + axes * local_p;
}

fn sc_decode_card_normal_world(card: GpuCardData, raw_rg: vec2<f32>) -> vec3<f32> {
  let nxy = raw_rg * 2.0 - vec2<f32>(1.0);
  let nz = sqrt(max(1.0 - dot(nxy, nxy), 0.0));
  let cn = vec3<f32>(nxy.x, nxy.y, nz);
  let wn = vec3<f32>(
    dot(card.rot0_origin_x.xyz, cn),
    dot(card.rot1_origin_y.xyz, cn),
    dot(card.rot2_origin_z.xyz, cn),
  );
  let l = length(wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn / l, l > 1e-5);
}

// Compact 2D Morton (Z-Order) decode matching UE `ZOrder2D`.
fn sc_morton_compact1by1(v_in: u32) -> u32 {
  var v = v_in & 0x55555555u;
  v = (v | (v >> 1u)) & 0x33333333u;
  v = (v | (v >> 2u)) & 0x0f0f0f0fu;
  v = (v | (v >> 4u)) & 0x00ff00ffu;
  v = (v | (v >> 8u)) & 0x0000ffffu;
  return v;
}

fn sc_morton_decode_2d(idx: u32) -> vec2<u32> {
  return vec2<u32>(sc_morton_compact1by1(idx), sc_morton_compact1by1(idx >> 1u));
}

fn sc_eval_distance_atten(d_sq: f32, inv_range_sq: f32, decay: f32) -> f32 {
  let dist_atten = 1.0 / pow(max(d_sq, 0.01), max(decay, 0.001) * 0.5);
  if (inv_range_sq <= 0.0) {
    return dist_atten;
  }
  let r2 = d_sq * inv_range_sq;
  let win = saturate(1.0 - r2 * r2);
  return dist_atten * win * win;
}

fn sc_eval_spot_cone(inner_cos: f32, outer_cos: f32, cos_theta: f32) -> f32 {
  let inv_span = 1.0 / max(inner_cos - outer_cos, 1e-4);
  let t = saturate((cos_theta - outer_cos) * inv_span);
  return t * t;
}

// Evaluates analytic unshadowed direct irradiance E (without albedo/PI) and shadow ray setup
// matching ForgeaX `SceneLightGpu` (Directional=0, Point=1, Spot=2, RectArea=3).
struct ScLightEval {
  irradiance: vec3<f32>,
  ray_dir: vec3<f32>,
  ray_dist: f32,
  casts_shadow: bool,
};

fn sc_light_solar_scale(
  light_idx: u32,
  light_kind: u32,
  sun_light_idx: u32,
  solar_trans: vec3<f32>,
) -> vec3<f32> {
  if (light_kind == 0u && sun_light_idx != 0xffffffffu && light_idx == sun_light_idx) {
    return solar_trans;
  }
  return vec3<f32>(1.0);
}

fn sc_light_cast_shadow(light: SceneLightGpu) -> bool {
  return (light.flags_meta.y & 1u) != 0u;
}

fn sc_max_lights_per_tile(u: ScDirectUniforms) -> u32 {
  let raw = u32(max(u.solar_transmittance.w, 0.0) + 0.5);
  return select(SC_MAX_LIGHTS_PER_TILE_DEFAULT, clamp(raw, 1u, SC_MAX_LIGHTS_PER_TILE_CAP), raw > 0u);
}

fn sc_light_indirect_scale(light: SceneLightGpu) -> f32 {
  if ((light.flags_meta.y & 2u) == 0u) {
    return 1.0;
  }
  return max(unpack2x16float(light.flags_meta.y).y, 0.0);
}

fn sc_eval_light_irradiance(
  light: SceneLightGpu,
  light_idx: u32,
  world_pos: vec3<f32>,
  world_n: vec3<f32>,
  pre_view_translation: vec3<f32>,
  sun_light_idx: u32,
  solar_trans: vec3<f32>,
) -> ScLightEval {
  var out = ScLightEval(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0, false);
  let indirect_scale = sc_light_indirect_scale(light);
  if (indirect_scale <= 1e-6) {
    return out;
  }
  let casts_shadow = sc_light_cast_shadow(light);
  let kind = light.flags_meta.x;
  let lcol =
    light.color_outer_cos.rgb *
    (light.direction_intensity.w * indirect_scale) *
    sc_light_solar_scale(light_idx, kind, sun_light_idx, solar_trans);
  if (max(lcol.r, max(lcol.g, lcol.b)) <= 1e-6) {
    return out;
  }

  if (kind == 0u) {
    // Directional light: direction_intensity.xyz points light->scene, so L = -dir.
    let dlen = length(light.direction_intensity.xyz);
    let l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / dlen, dlen > 1e-6);
    let ndl = dot(world_n, l);
    if (ndl <= 0.001) {
      return out;
    }
    out.irradiance = lcol * ndl;
    out.ray_dir = l;
    // Unbounded directional ray distance; direct-hwrt clamps near-field & far-field TMax independently.
    out.ray_dist = 1e6;
    out.casts_shadow = casts_shadow;
    return out;
  }

  // card world_pos and s_lights positions are both already in translated-world space.
  let _unused_pvt = pre_view_translation;
  let tw_pos = world_pos;
  let to_light = light.position_range.xyz - tw_pos;
  let d_sq = dot(to_light, to_light);

  if (kind == 3u) {
    // RectArea light: position_range.w = half_width, direction_intensity.xyz = right axis,
    // extra.xyz = up axis, extra.w = half_height, flags_meta.z & 1 = two_sided.
    let half_w_len = max(light.position_range.w, 1e-4);
    let half_h_len = max(light.extra.w, 1e-4);
    let half_w = light.direction_intensity.xyz * half_w_len;
    let half_h = light.extra.xyz * half_h_len;
    let ln_raw = cross(half_w, half_h);
    let ln_len2 = dot(ln_raw, ln_raw);
    if (ln_len2 < 1e-10) {
      return out;
    }
    let side = dot(ln_raw, tw_pos - light.position_range.xyz);
    let two_sided = (light.flags_meta.z & 1u) != 0u;
    if (!two_sided && side <= 0.0) {
      return out;
    }
    let dist = sqrt(max(d_sq, 1e-4));
    let l = to_light / dist;
    let ndl = dot(world_n, l);
    if (ndl <= 0.001) {
      return out;
    }
    let light_n = ln_raw * inverseSqrt(ln_len2) * select(1.0, -1.0, side < 0.0);
    let cos_l = max(dot(light_n, -l), 0.0);
    if (cos_l <= 0.001) {
      return out;
    }
    let area = 4.0 * half_w_len * half_h_len;
    let solid_angle = area * cos_l / max(d_sq + area * (1.0 / SC_PI), 0.01);
    out.irradiance = lcol * (solid_angle * ndl);
    out.ray_dir = l;
    out.ray_dist = dist;
    out.casts_shadow = casts_shadow;
    return out;
  }

  let range = light.position_range.w;
  if (range > 0.0 && range < 1e8 && d_sq >= range * range) {
    return out;
  }
  let dist = sqrt(max(d_sq, 1e-4));
  let l = to_light / dist;
  let ndl = dot(world_n, l);
  if (ndl <= 0.001) {
    return out;
  }

  // Point (kind==1) or Spot (kind==2)
  let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
  var atten = sc_eval_distance_atten(d_sq, inv_rng_sq, light.extra.y);
  if (kind == 2u) {
    let sd_len = length(light.direction_intensity.xyz);
    let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
    let cos_theta = dot(-l, spot_dir);
    let outer_cos = light.color_outer_cos.w;
    let inner_cos = max(light.extra.x, outer_cos);
    atten *= sc_eval_spot_cone(inner_cos, outer_cos, cos_theta);
  }
  if (atten <= 1e-5) {
    return out;
  }
  out.irradiance = lcol * (atten * ndl);
  out.ray_dir = l;
  out.ray_dist = dist;
  out.casts_shadow = casts_shadow;
  return out;
}

fn sc_pcg_hash(v_in: u32) -> u32 {
  let state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn sc_make_finite3(v: vec3<f32>) -> vec3<f32> {
  // Clamp NaN/Inf cleanly without backend-dependent isnan/isinf quirks.
  let ok = (v >= vec3<f32>(-65000.0)) & (v <= vec3<f32>(65000.0));
  return select(vec3<f32>(0.0), v, ok);
}

// Compact shared-exponent RGB9E5 (4 bytes/ray) for persistent full-atlas Radiosity TraceRadianceAtlas.
fn sc_pack_rgb9e5(rgb_in: vec3<f32>) -> u32 {
  let finite_ok = (rgb_in >= vec3<f32>(-1e20)) & (rgb_in <= vec3<f32>(1e20));
  let rgb = clamp(select(vec3<f32>(0.0), rgb_in, finite_ok), vec3<f32>(0.0), vec3<f32>(65408.0));
  let max_c = max(rgb.r, max(rgb.g, rgb.b));
  if (max_c <= 0.0) {
    return 0u;
  }
  var exp_s = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  var denom = exp2(f32(exp_s - 24));
  if (floor(max_c / denom + 0.5) >= 512.0 && exp_s < 31) {
    exp_s += 1;
    denom *= 2.0;
  }
  let rm = min(u32(floor(rgb.r / denom + 0.5)), 511u);
  let gm = min(u32(floor(rgb.g / denom + 0.5)), 511u);
  let bm = min(u32(floor(rgb.b / denom + 0.5)), 511u);
  return rm | (gm << 9u) | (bm << 18u) | (u32(exp_s) << 27u);
}

fn sc_unpack_rgb9e5(p: u32) -> vec3<f32> {
  if (p == 0u) {
    return vec3<f32>(0.0);
  }
  let exp_s = i32((p >> 27u) & 31u);
  let scale = exp2(f32(exp_s - 24));
  return vec3<f32>(
    f32(p & 511u),
    f32((p >> 9u) & 511u),
    f32((p >> 18u) & 511u),
  ) * scale;
}

// UE 5.9.0 Radiosity scalability getters (defaults: ProbeSpacing = 4, HemisphereProbeResolution = 4).
fn sc_rad_probe_spacing(u: ScDirectUniforms) -> u32 {
  return select(4u, 8u, u.rad_params.x >= 8u);
}

fn sc_rad_probe_shift(probe_spacing: u32) -> u32 {
  return select(2u, 3u, probe_spacing >= 8u);
}

fn sc_rad_hemi_res(u: ScDirectUniforms) -> u32 {
  return select(4u, 3u, u.rad_params.y == 3u);
}

// Deterministic per-page temporal sub-texel jitter sequence index in [0, probe_spacing^2 - 1].
// Uses per-page IndirectLightingTemporalIndex with quadrant-visiting coprime strides (7 mod 16, 29 mod 64).
fn sc_rad_probe_jitter_seq(temporal_idx: u32, page_idx: u32, probe_spacing: u32) -> u32 {
  if (probe_spacing >= 8u) {
    return (temporal_idx * 29u + page_idx * 21u) & 63u;
  }
  return (temporal_idx * 7u + page_idx * 5u) & 15u;
}

// Deterministic per-page temporal sub-texel jitter in [0, probe_spacing - 1]^2.
fn sc_rad_probe_jitter(temporal_idx: u32, page_idx: u32, probe_spacing: u32) -> vec2<u32> {
  let j_seq = sc_rad_probe_jitter_seq(temporal_idx, page_idx, probe_spacing);
  if (probe_spacing >= 8u) {
    return vec2<u32>(j_seq & 7u, (j_seq >> 3u) & 7u);
  }
  return vec2<u32>(j_seq & 3u, (j_seq >> 2u) & 3u);
}

// Persistent per-probe metadata word (4B/probe):
//   bit 0     = valid
//   bits 1..3 = chosen_dx (0..7, supports ProbeSpacing 4 and 8)
//   bits 4..6 = chosen_dy (0..7, supports ProbeSpacing 4 and 8)
//   bit 7     = spacing_is_8 (0 = spacing 4, 1 = spacing 8)
//   bit 8     = hemi_is_3 (0 = hemi 4, 1 = hemi 3)
//   bits 9..31 = rad_frame_tag (23 bits)
fn sc_pack_rad_probe_meta(
  chosen_dx: u32,
  chosen_dy: u32,
  probe_spacing: u32,
  hemi_res: u32,
  frame_idx: u32,
) -> u32 {
  let sp8 = select(0u, 1u, probe_spacing >= 8u);
  let h3 = select(0u, 1u, hemi_res == 3u);
  return 1u |
    ((chosen_dx & 7u) << 1u) |
    ((chosen_dy & 7u) << 4u) |
    (sp8 << 7u) |
    (h3 << 8u) |
    ((frame_idx & 0x7fffffu) << 9u);
}

fn sc_rad_probe_meta_valid(pmeta: u32, last_rad_frame: u32) -> bool {
  return (last_rad_frame != 0u) && ((pmeta & 1u) != 0u) && ((pmeta >> 9u) == (last_rad_frame & 0x7fffffu));
}

fn sc_rad_probe_meta_matches_spacing(pmeta: u32, probe_spacing: u32) -> bool {
  let want_sp8 = select(0u, 1u, probe_spacing >= 8u);
  return ((pmeta >> 7u) & 1u) == want_sp8;
}

fn sc_rad_probe_meta_matches_config(pmeta: u32, probe_spacing: u32, hemi_res: u32) -> bool {
  let want_sp8 = select(0u, 1u, probe_spacing >= 8u);
  let want_h3 = select(0u, 1u, hemi_res == 3u);
  return (((pmeta >> 7u) & 1u) == want_sp8) && (((pmeta >> 8u) & 1u) == want_h3);
}

fn sc_rad_probe_meta_jitter(pmeta: u32) -> vec2<u32> {
  return vec2<u32>((pmeta >> 1u) & 7u, (pmeta >> 4u) & 7u);
}

// Per-probe spatio-temporal Blue Noise (orthogonal IGN + temporal R2 sequence), matching
// UE 5.9.0 LumenRadiosity.ush:203-214 GetProbeTexelCenter keyed by physical probe coord +
// per-page IndirectLightingTemporalIndex. Must stay bit-identical to radiosity-trace.wgsl.
fn sc_rad_probe_blue_noise(probe_coord: vec2<u32>, temporal_idx: u32) -> vec2<f32> {
  let p = vec2<f32>(f32(probe_coord.x), f32(probe_coord.y));
  let bu = fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
  let bv = fract(52.9829189 * fract(dot(vec2<f32>(-p.y + 17.0, p.x + 31.0), vec2<f32>(0.06711056, 0.00583715))));
  let t = f32(temporal_idx & 63u);
  return fract(vec2<f32>(bu, bv) + vec2<f32>(t * 0.7548776662, t * 0.5698402909));
}

// Deterministic Duff branchless ONB matching radiosity-trace.wgsl to the last ULP.
fn sc_rad_onb(n: vec3<f32>) -> mat3x3<f32> {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3<f32>(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3<f32>(b, s + n.y * n.y * a, -n.y);
  return mat3x3<f32>(t, bt, n);
}

fn sc_rad_hemisphere_dir(
  wn: vec3<f32>,
  rx: u32,
  ry: u32,
  hemi_res: u32,
  probe_coord: vec2<u32>,
  temporal_idx: u32,
) -> vec3<f32> {
  let bn = sc_rad_probe_blue_noise(probe_coord, temporal_idx);
  let inv_hemi = 1.0 / f32(hemi_res);
  let u = clamp((f32(rx) + bn.x) * inv_hemi, 0.02, 0.999);
  let v = fract((f32(ry) + bn.y) * inv_hemi);
  let sin_t = sqrt(max(1.0 - u * u, 0.0));
  let phi = 2.0 * SC_PI * v;
  let local_d = vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), u);
  let basis = sc_rad_onb(wn);
  return normalize(basis * local_d);
}

// Beer-Lambert cloud shadow transmittance matching `pbr/shared/cloud-shadow.wgsl::kernel_cloud_shadow`.
// Zero texture fetches when `cloud_shadow_up.w <= 0.0` (cloud shadow disabled) or non-matching light.
fn sc_eval_cloud_shadow(
  t_cloud_shadow: texture_2d<f32>,
  u: ScDirectUniforms,
  to_light: vec3<f32>,
  world_pos: vec3<f32>,
) -> f32 {
  let strength = u.cloud_shadow_up.w;
  let map_dir = u.cloud_shadow_dir.xyz;
  if (strength <= 0.0 || u.cloud_shadow_origin.w <= 0.0 || dot(to_light, map_dir) < 0.999) {
    return 1.0;
  }
  let offset = world_pos - u.cloud_shadow_origin.xyz;
  let uv = vec2<f32>(
    dot(offset, u.cloud_shadow_right.xyz),
    dot(offset, u.cloud_shadow_up.xyz),
  ) / u.cloud_shadow_origin.w + vec2<f32>(0.5);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(t_cloud_shadow, 0));
  if (dims.x <= 1 && dims.y <= 1) {
    return 1.0;
  }
  let texel = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(texel));
  let frac = fract(texel);
  let last = dims - vec2<i32>(1);
  let a = textureLoad(t_cloud_shadow, clamp(base, vec2<i32>(0), last), 0).xyz;
  let b = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0).xyz;
  let c = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0).xyz;
  let d = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0).xyz;
  // 65024 in the first lane marks an unencoded column: no occlusion known.
  if (max(max(a.x, b.x), max(c.x, d.x)) >= 65024.0) {
    return 1.0;
  }
  let column = mix(mix(a, b, frac.x), mix(c, d, frac.x), frac.y);
  let depth_m = clamp(dot(offset, -map_dir), 0.0, max(u.cloud_shadow_right.w, 0.0));
  let path_m = max(0.0, depth_m - column.x * 1000.0);
  let tau = min(column.z, column.y * path_m);
  return mix(1.0, exp(-tau), saturate(strength));
}

fn sc_get_frustum_plane(u: ScDirectUniforms, view_idx: u32, plane_idx: u32) -> vec4<f32> {
  if (view_idx == 0u) {
    return u.frustum_planes[plane_idx];
  }
  return u.extra_frustum_planes[(view_idx - 1u) * SC_FRUSTUM_PLANES_PER_VIEW + plane_idx];
}

// UE 5.9.0 LumenSceneLighting.usf:122-151 multi-view frustum prioritization with 5.0m (500cm) padding.
// Tests the card page's exact world OBB against up to SC_MAX_VIEWS (4) active view frustums.
fn sc_card_page_in_any_frustum(
  u: ScDirectUniforms,
  card: GpuCardData,
  page: GpuCardPageData,
) -> bool {
  let pad = u.frustum_padding.x;
  if (pad < 0.0) {
    return false;
  }
  let num_views = clamp(select(1u, u.rad_params.z, u.rad_params.z > 0u), 1u, SC_MAX_VIEWS);
  let ext = sc_card_local_extent(card);
  let uv_min = page.card_uv_rect.xy;
  let uv_max = page.card_uv_rect.zw;
  let uv_center = (uv_min + uv_max) * 0.5;
  let uv_half = max((uv_max - uv_min) * 0.5, vec2<f32>(0.0));
  let local_center = vec3<f32>(
    (uv_center.x * 2.0 - 1.0) * ext.x,
    (1.0 - uv_center.y * 2.0) * ext.y,
    0.0,
  );
  let page_ext = vec3<f32>(uv_half.x * 2.0 * ext.x, uv_half.y * 2.0 * ext.y, ext.z);
  let axes = sc_card_world_axes(card);
  let center = sc_card_world_origin(card) + axes * local_center;

  for (var v = 0u; v < num_views; v = v + 1u) {
    var in_view = true;
    for (var p = 0u; p < SC_FRUSTUM_PLANES_PER_VIEW; p = p + 1u) {
      let pl = sc_get_frustum_plane(u, v, p);
      let obb_r =
        abs(dot(axes[0], pl.xyz)) * page_ext.x +
        abs(dot(axes[1], pl.xyz)) * page_ext.y +
        abs(dot(axes[2], pl.xyz)) * page_ext.z;
      if (dot(pl.xyz, center) + pl.w < -(obb_r + pad)) {
        in_view = false;
        break;
      }
    }
    if (in_view) {
      return true;
    }
  }
  return false;
}

// Resolves the card's page grid dimensions (pages_x, pages_y) for the res level owning `page`.
fn sc_rad_card_res_pages(card: GpuCardData, page: GpuCardPageData) -> vec2<u32> {
  let pt_off = page.card_meta.y;
  let is_hires = (card.page_meta.w != 0xffffffffu) && (pt_off == card.page_meta.w);
  let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
  return select(
    vec2<u32>(max(card.page_meta.x & 0xffffu, 1u), max((card.page_meta.x >> 16u) & 0xffffu, 1u)),
    vec2<u32>(max((packed_meta >> 9u) & 0x3fu, 1u), max((packed_meta >> 26u) & 0x3fu, 1u)),
    is_hires,
  );
}

// Recovers exact (local_page_x, local_page_y) inside `res_pages` using UV center (immune to 0.5-texel border expansion).
fn sc_rad_page_coord_in_card(page: GpuCardPageData, res_pages: vec2<u32>) -> vec2<u32> {
  let uv_center = (page.card_uv_rect.xy + page.card_uv_rect.zw) * 0.5;
  let coord = vec2<u32>(floor(max(uv_center * vec2<f32>(res_pages), vec2<f32>(0.0))));
  return min(coord, res_pages - vec2<u32>(1u));
}

// UE 5.9.0 LumenRadiosity.usf:175 CalculatePlaneWeight (adapted to meters: +1e-3m epsilon).
fn sc_rad_plane_weight(world_pos: vec3<f32>, world_n: vec3<f32>, probe_pos: vec3<f32>) -> f32 {
  let plane_dist = abs(dot(world_pos - probe_pos, world_n));
  let rel_dist = max(plane_dist / (length(probe_pos - world_pos) + 0.001), 0.1);
  let depth_w = exp2(SC_RAD_PLANE_WEIGHT_DEPTH_SCALE * (rel_dist * rel_dist));
  return select(0.0, 1.0, depth_w > 0.01);
}
