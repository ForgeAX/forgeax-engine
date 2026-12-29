
enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__
__FX_TPL_2__

// Compact 20-byte Standard PBR Hit Bookmark Record (5 x u32, 4-byte aligned; 68 B/px -> 24 B/px).
// Written by Stage 1 (`cs_trace_stage1`) & Far-Field (`cs_trace_far_field`), sorted in 1 pass
// into 128 workgroup-local material bins (`cs_pbr_hit_sort_local`, zero global atomics), and
// shaded coherently in Stage 2 (`cs_shade_pbr_hits`) referencing live `refl_hwrt_rays[ray_idx]`.
const REFL_PBR_FLAG_FAR_FIELD: u32 = 1u << 31u;
const REFL_PBR_INST_MASK: u32 = 0x00ffffffu;
const REFL_PBR_NUM_BUCKETS: u32 = 128u;
const REFL_DISTANT_SCREEN_MAX_DIST: f32 = 2000.0;
const REFL_SAMPLE_SC_NORMAL_COS: f32 = 0.08715574; // cos(85 deg), UE SampleSceneColorNormalTreshold
const REFL_MAX_BOUNCES_LIMIT: u32 = 64u;
const REFL_MIN_THROUGHPUT: f32 = 0.01;
const REFL_RC_SKY_DIST_THRESHOLD: f32 = 50000.0;

struct ReflPbrHitBookmark {
  ray_idx: u32,      // index into refl_hwrt_rays -> origin, rd, max_dist, tp, jit, init_rough, cone_spread
  hit_t_bits: u32,   // bitcast<u32>(hit_t)
  inst_flags: u32,   // bits[0..23]=inst_idx, bits[24..30]=material_key(inst.ids.w & 127u), bit31=is_far_field
  prim_id: u32,
  bary_packed: u32,  // pack2x16unorm(bary)
};

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(4) var<storage, read> refl_ctrl: array<u32>;
@group(0) @binding(5) var<storage, read> refl_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(6) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(7) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(8) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(9) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_refl_raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(14) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(15) var<storage, read> s_light_tree: array<LightTreeNode>;
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(16) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(17) var t_sky_env: texture_cube<f32>;
@group(0) @binding(18) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(19) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(20) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(21) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(22) var t_sc_final: texture_2d<f32>;
@group(0) @binding(23) var s_rt_rep: sampler;
// UE 5.9.0 FLumenSurfaceCacheFeedback raw ring: [0]=count, [1]=cap, [2+2*i]=PackedA, [3+2*i]=PackedB.
@group(0) @binding(24) var<storage, read_write> s_sc_feedback: array<atomic<u32>>;
@group(0) @binding(25) var<storage, read> s_wlg: array<u32>;
@group(0) @binding(26) var far_field_tlas: acceleration_structure;
@group(0) @binding(27) var<storage, read> far_field_instances: array<SceneRtInstance>;
@group(0) @binding(28) var<storage, read_write> s_custom_ctrl: array<atomic<u32>>;
@group(0) @binding(29) var<storage, read_write> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(30) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(31) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(32) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(33) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(34) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(35) var s_light_modifier: sampler;
@group(0) @binding(36) var t_sc_indirect: texture_2d<f32>;
// Bound only by Stage 1 (`cs_trace_stage1`), Far-Field (`cs_trace_far_field`), & Stage 2 (`cs_shade_pbr_hits`).
// s_pbr_hit_ctrl: [0]=count, [1]=cap, [2..3]=reserved (16 bytes total).
@group(0) @binding(37) var<storage, read_write> s_pbr_hit_ctrl: array<atomic<u32>>;
@group(0) @binding(38) var<storage, read_write> s_pbr_hit_queue: array<ReflPbrHitBookmark>;
@group(0) @binding(39) var<storage, read> s_pbr_hit_indirect: array<u32>;
@group(0) @binding(40) var<storage, read> s_pbr_sorted_indices: array<u32>;
// Compacted Far-Field miss queue (written by cs_main_sc_only / cs_trace_stage1, read by cs_trace_far_field*).
@group(0) @binding(41) var<storage, read_write> s_ff_ctrl: array<atomic<u32>>;
@group(0) @binding(42) var<storage, read_write> s_ff_rays: array<u32>;
@group(0) @binding(43) var<storage, read> s_ff_rays_ro: array<u32>;
@group(0) @binding(44) var<storage, read> s_ff_indirect: array<u32>;
// SampleSceneColorAtHit & DistantScreenTraces inputs (pruned from cs_main / cs_shade_pbr_hits).
@group(0) @binding(45) var t_depth: texture_depth_2d;
@group(0) @binding(46) var t_hzb: texture_2d<f32>;
@group(0) @binding(47) var t_normal: texture_2d<f32>;
@group(0) @binding(48) var t_prev_scene_color: texture_2d<f32>;
@group(0) @binding(49) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(50) var t_scene_velocity: texture_2d<u32>;
// Cloud shadows for Hit Lighting (reads params from u_lumen.cloud_shadow_*; pruned from SC/stage1/FF passes).
@group(0) @binding(51) var t_cloud_shadow: texture_2d<f32>;

__FX_TPL_1__

fn refl_hit_vignette(screen_pos: vec2<f32>) -> f32 {
  let v = saturate(abs(screen_pos) * 5.0 - vec2<f32>(4.0));
  return saturate(1.0 - dot(v, v));
}

fn refl_safe_rcp(v: f32) -> f32 {
  if (abs(v) < 1e-7) {
    return select(1e9, -1e9, v < 0.0);
  }
  return 1.0 / v;
}

fn refl_line_box_tmax(p0: vec3<f32>, p1: vec3<f32>, bmin: vec3<f32>, bmax: vec3<f32>) -> f32 {
  let d = p1 - p0;
  let inv_d = vec3<f32>(refl_safe_rcp(d.x), refl_safe_rcp(d.y), refl_safe_rcp(d.z));
  let t0 = (bmin - p0) * inv_d;
  let t1 = (bmax - p0) * inv_d;
  let t_hi = max(t0, t1);
  return clamp(min(min(t_hi.x, t_hi.y), t_hi.z), 0.0, 1.0);
}

// Geometric face normal oriented toward `-ray_dir` for double-sided hits; w = -1.0 on invalid single-sided backface.
fn refl_hit_face_normal(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  tri_len: u32,
) -> vec4<f32> {
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let is_double_sided = (inst.geom.z & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;
  var face_wn = -ray_dir;
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    let face_ln = oct_unpack_snorm2x16(rt_triangles[tri_off + prim_idx].w2.y);
    face_wn = rt_transform_normal(inst.world, face_ln).xyz;
    has_tri = true;
  }
  let is_backface = has_tri && dot(face_wn, ray_dir) > 0.0;
  if (is_backface && !is_double_sided) {
    return vec4<f32>(-face_wn, -1.0);
  }
  if (is_backface) {
    face_wn = -face_wn;
  }
  return vec4<f32>(face_wn, 1.0);
}

// UE 5.9.0 LumenReflectionHardwareRayTracing.usf:279-292 & LumenScreenTracing.ush:75-133:
// SampleSceneColorAtHit — projects an HWRT hit into screen space, validates depth (0.01 near / 0.1 far),
// normal (dot > cos(85 deg)), outer-20% vignette, and previous-frame history, returning pre-exposed
// PrevSceneColor (with w = 1.0) so callers skip Surface Cache / Hit Lighting and avoid double fog.
fn refl_sample_scene_color_at_hit(
  hit_pos: vec3<f32>,
  hit_n: vec3<f32>,
  tp: vec2<i32>,
  frame_u: u32,
  is_far_field: bool,
) -> vec4<f32> {
  let refl_flags = u32(max(u_lumen.refl_extra.w, 0.0) + 0.5);
  let prev_sc_dims = vec2<i32>(textureDimensions(t_prev_scene_color, 0));
  if (
    (refl_flags & LUMEN_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT) == 0u ||
    (prev_sc_dims.x <= 1 && prev_sc_dims.y <= 1) ||
    u_lumen.refl_params.w < 0.5 ||
    u_lumen.pre_exposure.w >= 0.5
  ) {
    return vec4<f32>(0.0);
  }
  if (
    u_lumen.local_dirty_sphere.w > 0.0 &&
    length(hit_pos - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w
  ) {
    return vec4<f32>(0.0);
  }
  let hit_clip = u_lumen.view_proj * vec4<f32>(hit_pos, 1.0);
  if (hit_clip.w <= 0.05) {
    return vec4<f32>(0.0);
  }
  let hit_ndc = hit_clip.xy / hit_clip.w;
  if (abs(hit_ndc.x) >= 1.0 || abs(hit_ndc.y) >= 1.0) {
    return vec4<f32>(0.0);
  }
  let hit_uv = vec2<f32>(hit_ndc.x * 0.5 + 0.5, 0.5 - hit_ndc.y * 0.5);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  if (d_dims.x <= 1 && d_dims.y <= 1) {
    return vec4<f32>(0.0);
  }
  let dp = clamp(vec2<i32>(hit_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let hit_dev_z = textureLoad(t_depth, dp, 0);
  if (hit_dev_z <= 0.0) {
    return vec4<f32>(0.0);
  }
  let scene_wp = lumen_reconstruct_world(hit_uv, hit_dev_z, u_lumen.inv_view_proj);
  let to_cam = u_lumen.cam_pos_maxdist.xyz - hit_pos;
  let hit_cam_d = max(length(to_cam), 0.01);
  let scene_cam_d = max(length(scene_wp - u_lumen.cam_pos_maxdist.xyz), 0.01);
  let rel_tol = select(0.01, 0.1, is_far_field);
  if (abs(hit_cam_d - scene_cam_d) >= rel_tol * scene_cam_d) {
    return vec4<f32>(0.0);
  }
  let to_cam_dir = to_cam / hit_cam_d;
  if (dot(to_cam_dir, hit_n) <= REFL_SAMPLE_SC_NORMAL_COS) {
    return vec4<f32>(0.0);
  }
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  if (n_dims.x > 1 || n_dims.y > 1) {
    let np = clamp(vec2<i32>(hit_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_n = textureLoad(t_normal, np, 0).xyz;
    if (dot(raw_n, raw_n) < 1e-4) {
      return vec4<f32>(0.0);
    }
    let gbuf_n = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
    if (dot(hit_n, gbuf_n) <= REFL_SAMPLE_SC_NORMAL_COS) {
      return vec4<f32>(0.0);
    }
  }
  let reproj = lumen_reproject_world_hit(hit_pos, hit_uv, hit_dev_z, t_scene_velocity, u_lumen);
  if (!reproj.valid) {
    return vec4<f32>(0.0);
  }
  let prev_uv = reproj.prev_uv;
  let prev_ndc = vec2<f32>(prev_uv.x * 2.0 - 1.0, (1.0 - prev_uv.y) * 2.0 - 1.0);
  let vignette = min(refl_hit_vignette(hit_ndc), refl_hit_vignette(prev_ndc));
  let noise = lumen_ign(vec2<f32>(tp) + vec2<f32>(0.5), f32(frame_u & 7u));
  if (vignette < noise) {
    return vec4<f32>(0.0);
  }
  let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
  if (g_dims.x <= 1 && g_dims.y <= 1) {
    return vec4<f32>(0.0);
  }
  let ghp = clamp(vec2<i32>(prev_uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
  let pg = textureLoad(t_gi_geom_hist, ghp, 0);
  let prev_hit_pos = select(
    hit_pos,
    lumen_reconstruct_prev_world_3d(hit_uv, prev_uv, hit_pos, t_scene_velocity, t_gi_geom_hist, u_lumen),
    reproj.has_obj_vel,
  );
  let exp_prev_d = max(length(prev_hit_pos - u_lumen.prev_cam_pos.xyz), 0.1);
  let hist_tol = max(rel_tol, 0.04) * exp_prev_d * mix(0.5, 2.0, noise);
  if (pg.z <= 1e-3 || abs(pg.z - exp_prev_d) >= hist_tol || lumen_unpack_gi_frames(pg.w) < 1.0) {
    return vec4<f32>(0.0);
  }
  let half_tex = vec2<f32>(0.5) / vec2<f32>(prev_sc_dims);
  let clamped_uv = clamp(prev_uv, half_tex, vec2<f32>(1.0) - half_tex);
  let prev_corr = lumen_prev_pre_exp_corr(u_lumen);
  let rad = textureSampleLevel(t_prev_scene_color, s_lin, clamped_uv, 0.0).rgb * prev_corr;
  return vec4<f32>(max(rad, vec3<f32>(0.0)), 1.0);
}

// UE 5.9.0 LumenReflectionHardwareRayTracing.usf:302-343 & LumenScreenTracing.ush:137-213:
// 16-step linear Furthest-HZB DistantScreenTrace up to 2000m when a ray misses near-field TLAS
// and Far-Field TLAS is disabled. Returns pre-exposed PrevSceneColor in rgb and hit_dist in a (>0 on hit).
fn refl_distant_screen_trace(
  origin_w: vec3<f32>,
  rd: vec3<f32>,
  start_radius: f32,
  tp: vec2<i32>,
  frame_u: u32,
) -> vec4<f32> {
  let refl_flags = u32(max(u_lumen.refl_extra.w, 0.0) + 0.5);
  let prev_sc_dims = vec2<i32>(textureDimensions(t_prev_scene_color, 0));
  let hzb_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  if (
    (refl_flags & LUMEN_REFL_FLAG_DISTANT_SCREEN_TRACES) == 0u ||
    (prev_sc_dims.x <= 1 && prev_sc_dims.y <= 1) ||
    (hzb_dims.x <= 1 && hzb_dims.y <= 1) ||
    u_lumen.refl_params.w < 0.5 ||
    u_lumen.pre_exposure.w >= 0.5
  ) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  var start_pos = origin_w;
  var rem_dist = REFL_DISTANT_SCREEN_MAX_DIST;
  if (start_radius > 0.0) {
    let rel = origin_w - u_lumen.cam_pos_maxdist.xyz;
    let b = dot(rel, rd);
    let c = dot(rel, rel) - start_radius * start_radius;
    let disc = b * b - c;
    if (disc > 0.0) {
      let sq = sqrt(disc);
      let t0 = -b - sq;
      let t1 = -b + sq;
      if (t0 < 0.0 && t1 > 0.0) {
        let pull = max((32.0 / 31.0) * t1 - (1.0 / 31.0) * rem_dist, 0.0);
        start_pos = origin_w + rd * pull;
        rem_dist = max(rem_dist - pull, 0.0);
      }
    }
  }
  if (rem_dist <= 1.0) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let p0 = u_lumen.view_proj * vec4<f32>(start_pos, 1.0);
  if (p0.w <= 0.05 || abs(p0.x) > p0.w || abs(p0.y) > p0.w) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let p1_raw = u_lumen.view_proj * vec4<f32>(start_pos + rd * rem_dist, 1.0);
  var p1 = p1_raw;
  if (p1_raw.w <= 0.05) {
    let denom = p0.w - p1_raw.w;
    if (denom <= 1e-4) {
      return vec4<f32>(0.0, 0.0, 0.0, -1.0);
    }
    p1 = mix(p0, p1_raw, saturate((p0.w - 0.08) / denom));
  }
  let ndc0 = p0.xyz / p0.w;
  let ndc1 = p1.xyz / p1.w;
  let start_uvz = vec3<f32>(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5, ndc0.z);
  let end_unclipped = vec3<f32>(ndc1.x * 0.5 + 0.5, 0.5 - ndc1.y * 0.5, ndc1.z);
  let clip_scale = refl_line_box_tmax(start_uvz, end_unclipped, vec3<f32>(0.0), vec3<f32>(1.0));
  if (clip_scale < 1e-4) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let end_uvz = start_uvz + (end_unclipped - start_uvz) * clip_scale;
  let noise = lumen_ign(vec2<f32>(tp) + vec2<f32>(0.5), f32(frame_u & 7u));
  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 3);
  let sample_mip = min(1, max_mip);
  for (var i = 0; i < 16; i = i + 1) {
    let s = (f32(i) + noise) * (1.0 / 16.0);
    let uvz = mix(start_uvz, end_uvz, s);
    let hzb_z = lumen_hzb_load_mip(t_hzb, uvz.xy, sample_mip).x;
    if (hzb_z > 0.0 && uvz.z < hzb_z) {
      let hit_wp = lumen_reconstruct_world(uvz.xy, hzb_z, u_lumen.inv_view_proj);
      let ray_wp = lumen_reconstruct_world(uvz.xy, uvz.z, u_lumen.inv_view_proj);
      let hit_cam_d = length(hit_wp - u_lumen.cam_pos_maxdist.xyz);
      let ray_cam_d = length(ray_wp - u_lumen.cam_pos_maxdist.xyz);
      if (ray_cam_d >= hit_cam_d && (ray_cam_d - hit_cam_d) < max(hit_cam_d * 0.15, 2.0)) {
        let hit_dist = length(hit_wp - origin_w);
        if (hit_dist > 0.5 && dot(hit_wp - origin_w, rd) > 0.0) {
          let hit_ndc = vec2<f32>(uvz.x * 2.0 - 1.0, (1.0 - uvz.y) * 2.0 - 1.0);
          let reproj = lumen_reproject_world_hit(hit_wp, uvz.xy, hzb_z, t_scene_velocity, u_lumen);
          if (reproj.valid) {
            let prev_ndc = vec2<f32>(reproj.prev_uv.x * 2.0 - 1.0, (1.0 - reproj.prev_uv.y) * 2.0 - 1.0);
            let vignette = min(refl_hit_vignette(hit_ndc), refl_hit_vignette(prev_ndc));
            if (vignette >= noise) {
              let half_tex = vec2<f32>(0.5) / vec2<f32>(prev_sc_dims);
              let clamped_uv = clamp(reproj.prev_uv, half_tex, vec2<f32>(1.0) - half_tex);
              let rad = textureSampleLevel(t_prev_scene_color, s_lin, clamped_uv, 0.0).rgb * lumen_prev_pre_exp_corr(u_lumen);
              return vec4<f32>(max(rad, vec3<f32>(0.0)), min(hit_dist, 65000.0));
            }
          }
          return vec4<f32>(0.0, 0.0, 0.0, -1.0);
        }
      }
    }
  }
  return vec4<f32>(0.0, 0.0, 0.0, -1.0);
}

// UE 5.9.0 LumenSurfaceCacheSampling.ush:150-163 (TileSize=16 bit-reversed Morton jitter, ResLevelBias=-0.5):
fn refl_emit_surface_cache_feedback(
  mc_idx: u32,
  card_idx: u32,
  card_max_ext: f32,
  hit_pos: vec3<f32>,
  hit_t: f32,
  cone_spread: f32,
  tp: vec2<i32>,
  frame_u: u32,
) {
  if (card_idx == SC_INVALID_MESH_CARDS || mc_idx == SC_INVALID_MESH_CARDS) {
    return;
  }
  if (card_idx >= arrayLength(&s_cards) || mc_idx >= arrayLength(&s_mesh_cards)) {
    return;
  }
  let jf = frame_u & 255u;
  let mx = (jf & 1u) | (((jf >> 2u) & 1u) << 1u) | (((jf >> 4u) & 1u) << 2u) | (((jf >> 6u) & 1u) << 3u);
  let my = ((jf >> 1u) & 1u) | (((jf >> 3u) & 1u) << 1u) | (((jf >> 5u) & 1u) << 2u) | (((jf >> 7u) & 1u) << 3u);
  let jx = reverseBits(mx) >> 28u;
  let jy = reverseBits(my) >> 28u;
  if ((u32(tp.x) & 15u) != jx || (u32(tp.y) & 15u) != jy) {
    return;
  }
  let cap = (arrayLength(&s_sc_feedback) - 2u) >> 1u;
  if (cap == 0u) {
    return;
  }
  let sample_radius = max(hit_t * cone_spread, 0.01);
  let sample_res = max(card_max_ext, 0.01) / sample_radius;
  let desired_res = clamp(u32(max(floor(log2(max(sample_res, 1.0)) - 0.5), 3.0)), 3u, 11u);

  let mc = s_mesh_cards[mc_idx];
  let mc_origin = vec3<f32>(mc.rot0_origin_x.w, mc.rot1_origin_y.w, mc.rot2_origin_z.w);
  let rel = hit_pos - mc_origin;
  let mc_pos = vec3<f32>(
    dot(mc.rot0_origin_x.xyz, rel),
    dot(mc.rot1_origin_y.xyz, rel),
    dot(mc.rot2_origin_z.xyz, rel),
  );
  let card = s_cards[card_idx];
  let packed_axes = bitcast<u32>(card.mc_origin_axes.w) & 0x1ffu;
  let local_p = scf_shuffle_axes(mc_pos - card.mc_origin_axes.xyz, packed_axes);
  let local_ext = max(scf_shuffle_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
  let card_uv = clamp(
    vec2<f32>(
      (local_p.x / local_ext.x) * 0.5 + 0.5,
      -(local_p.y / local_ext.y) * 0.5 + 0.5,
    ),
    vec2<f32>(0.0),
    vec2<f32>(0.999999),
  );
  let bias_x = card.page_meta.z & 0xffu;
  let bias_y = (card.page_meta.z >> 8u) & 0xffu;
  let res_lvl_x = clamp(select(0u, desired_res - bias_x, desired_res > bias_x), 3u, 11u);
  let res_lvl_y = clamp(select(0u, desired_res - bias_y, desired_res > bias_y), 3u, 11u);
  let level_pages = vec2<u32>(scf_res_level_to_pages(res_lvl_x), scf_res_level_to_pages(res_lvl_y));
  let local_page = min(vec2<u32>(floor(card_uv * vec2<f32>(level_pages))), level_pages - vec2<u32>(1u));

  let slot = atomicAdd(&s_sc_feedback[0], 1u);
  if (slot < cap) {
    let packed_a = (card_idx & 0xffffffu) | (desired_res << 24u);
    let packed_b = (local_page.x & 0xffu) | ((local_page.y & 0xffu) << 8u);
    atomicStore(&s_sc_feedback[2u + slot * 2u], packed_a);
    atomicStore(&s_sc_feedback[3u + slot * 2u], packed_b);
  }
}

fn refl_store_raw_fogged(
  tp: vec2<i32>,
  traced_rad: vec3<f32>,
  origin: vec3<f32>,
  rd: vec3<f32>,
  hit_dist: f32,
  b_is_hit: bool,
) {
  let pre_exp = lumen_pre_exposure(u_lumen);
  let safe_rad = lumen_sanitize_rgb(traced_rad);
  let safe_dist = lumen_sanitize_f32(hit_dist, 0.0, 65000.0, 60000.0);
  // UE 5.9.0 LumenReflectionHardwareRayTracing.usf:359-362: apply Exponential Height Fog + Aerial Perspective
  // along the primary reflection ray (evaluated at OpaqueHitDistance on hit, and at infinity on sky miss).
  let fogged_rad = lumen_get_fog_on_luminance(
    safe_rad * pre_exp,
    origin,
    rd,
    safe_dist,
    b_is_hit,
    pre_exp,
    u_lumen,
  );
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(lumen_sanitize_rgb(fogged_rad), 40.0), safe_dist));
}

// Direct store for pre-exposed PrevSceneColor hits (SampleSceneColorAtHit / DistantScreenTraces)
// which already contain camera-to-hit height fog & aerial perspective.
fn refl_store_raw_scene_color(tp: vec2<i32>, pre_exp_rad: vec3<f32>, hit_dist: f32) {
  let safe_dist = lumen_sanitize_f32(hit_dist, 0.0, 65000.0, 60000.0);
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(lumen_sanitize_rgb(pre_exp_rad), 40.0), safe_dist));
}

// UE 5.9.0 LumenReflectionHardwareRayTracing.usf:342-352 & LumenReflections.cpp:56-108:
// Samples Sparse Radiance Cache (`t_rc_final_rad` + `t_rc_occ` Chebyshev visibility & accurate
// SkyVisibility) with ReprojectionRadiusScale = 10.0 and roughness cone mip when a shortened rough
// reflection ray misses near-field TLAS. Uses ONLY u_rc(6), rc_indir(7), rc_meta(8), t_rc_occ(10),
// s_lin(11), t_rc_final_rad(16), t_sky_env(17), u_lumen(0) so Stage 1 stays free of t_rc_final_irr.
fn refl_sample_rc_miss_radiance(
  origin: vec3<f32>,
  rd: vec3<f32>,
  init_rough: f32,
  stoch: vec3<f32>,
) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let rc_max_mip = (u_rc.params4.w >> 16u) & 0xfu;
  let rc_oct_res = i32(max(u_rc.params0.w, 8u));
  let expected_oct = select(i32(round(u_rc.params3.y)), rc_oct_res + 2, rc_max_mip == 0u);
  let expected_rad_w = i32(u_rc.params2.z) * expected_oct;
  let rad_dims = vec2<i32>(textureDimensions(t_rc_final_rad, 0));
  if (expected_rad_w <= 0 || rad_dims.x < expected_rad_w) {
    return vec4<f32>(0.0);
  }
  let cone_half_angle = select(0.0, atan(init_rough * init_rough * 3.0), init_rough > 0.0);
  let res = i32(u_rc.params0.x);
  let num_clipmaps = u_rc.params0.y;
  let max_c = f32(res - 1);
  let enable_sky_vis = (u_rc.params4.w & 2u) != 0u;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let origin_f = u_rc.clipmap_origin[c];
    let origin_cell = vec3<i32>(round(origin_f.xyz));
    let spacing = origin_f.w;
    let f = origin / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
    if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
      continue;
    }
    let base = vec3<i32>(floor(f));
    let frac = fract(f);
    let sdx = select(0, 1, stoch.x < frac.x);
    let sdy = select(0, 1, stoch.y < frac.y);
    let sdz = select(0, 1, stoch.z < frac.z);
    let slc = clamp(base + vec3<i32>(sdx, sdy, sdz), vec3<i32>(0), vec3<i32>(res - 1));
    let sp_idx = rc_lookup_probe_index(slc, c);
    if (sp_idx != RC_INVALID_PROBE_INDEX && rc_meta[sp_idx].world_offset_valid.w > 0.1) {
      let sp_pos = rc_probe_world_pos(origin_cell + slc, spacing, sp_idx);
      if (sample_rc_probe_visibility(sp_idx, sp_pos, origin, spacing) > 0.25) {
        let ssamp = SampleRadianceCacheProbeWithParallaxCorrectionScale(
          sp_idx,
          sp_pos,
          origin,
          rd,
          spacing,
          10.0,
          cone_half_angle,
        );
        if (ssamp.a > 0.0005) {
          var rad = ssamp.rgb;
          if (enable_sky_vis) {
            let sky_vis = sample_rc_probe_sky_visibility(sp_idx, rd);
            if (sky_vis > 0.001) {
              let hi_sky = lumen_sample_sky(rd, init_rough, t_sky_env, s_lin, u_lumen);
              rad = mix(rad, hi_sky, sky_vis);
            }
          }
          return vec4<f32>(rad, ssamp.a);
        }
      }
    }
    var rad_sum = vec3<f32>(0.0);
    var dist_sum = 0.0;
    var sky_sum = 0.0;
    var w_sum = 0.0;
    for (var dz = 0; dz <= 1; dz = dz + 1) {
      let wz = select(1.0 - frac.z, frac.z, dz == 1);
      for (var dy = 0; dy <= 1; dy = dy + 1) {
        let wy = select(1.0 - frac.y, frac.y, dy == 1);
        for (var dx = 0; dx <= 1; dx = dx + 1) {
          let wx = select(1.0 - frac.x, frac.x, dx == 1);
          let trilin = wx * wy * wz;
          if (trilin <= 1e-5) {
            continue;
          }
          let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
          let p_idx = rc_lookup_probe_index(lc, c);
          let p_valid = select(0.0, saturate(rc_meta[p_idx].world_offset_valid.w), p_idx != RC_INVALID_PROBE_INDEX);
          if (p_valid <= 0.05) {
            continue;
          }
          let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
          let vis_w = sample_rc_probe_visibility(p_idx, probe_pos, origin, spacing);
          if (vis_w <= 1e-4) {
            continue;
          }
          let samp = SampleRadianceCacheProbeWithParallaxCorrectionScale(
            p_idx,
            probe_pos,
            origin,
            rd,
            spacing,
            10.0,
            cone_half_angle,
          );
          if (samp.a <= 0.0005) {
            continue;
          }
          let w = trilin * vis_w * p_valid;
          rad_sum += samp.rgb * w;
          dist_sum += samp.a * w;
          if (enable_sky_vis) {
            sky_sum += sample_rc_probe_sky_visibility(p_idx, rd) * w;
          }
          w_sum += w;
        }
      }
    }
    if (w_sum > 1e-5) {
      var rad = rad_sum / w_sum;
      if (enable_sky_vis) {
        let sky_vis = saturate(sky_sum / w_sum);
        if (sky_vis > 0.001) {
          let hi_sky = lumen_sample_sky(rd, init_rough, t_sky_env, s_lin, u_lumen);
          rad = mix(rad, hi_sky, sky_vis);
        }
      }
      return vec4<f32>(rad, dist_sum / w_sum);
    }
  }
  return vec4<f32>(0.0);
}

fn refl_eval_hit_fresnel(surf: RtHitSurface, ndv: f32) -> vec3<f32> {
  let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);
  let one_m = 1.0 - ndv;
  let f5 = one_m * one_m * one_m * one_m * one_m;
  let base_fresnel = f0 + (vec3<f32>(1.0) - f0) * f5;
  let cc_f = 0.04 + 0.96 * f5;
  let cc_val = surf.clearcoat;
  let hit_fresnel = base_fresnel * (1.0 - cc_val.x * cc_f) + vec3<f32>(cc_val.x * cc_f);
  return hit_fresnel;
}

// Smooth (1 - NextReflectionRayAlpha) rough specular complement in the 0.1 roughness transition
// band near MaxRoughnessToTrace (UE 5.9.0 LumenHardwareRayTracingCommon.ush:907-949).
fn refl_rough_spec_transition_complement(
  hit_pos: vec3<f32>,
  hit_n: vec3<f32>,
  hit_v: vec3<f32>,
  hit_t: f32,
  surf: RtHitSurface,
  stoch: vec3<f32>,
  next_refl_alpha: f32,
) -> vec3<f32> {
  let rough_w = saturate(1.0 - next_refl_alpha);
  if (rough_w <= 0.001 || (surf.mat_flags & RT_MAT_FLAG_UNLIT) != 0u) {
    return vec3<f32>(0.0);
  }
  let rc_mb = sample_rc_sh_stoch_fast(hit_pos, hit_n, hit_v, min(hit_t * 0.45, 0.75), stoch);
  var mb_irr = rc_mb.rgb;
  if (rc_mb.a < 0.5) {
    let sc_ind = sample_lumen_mesh_cards_indirect(surf.mc_idx, hit_pos, hit_n);
    let fb_irr = select(lumen_sample_sky(hit_n, 1.0, t_sky_env, s_lin, u_lumen), sc_ind.rgb, sc_ind.w > 0.5);
    mb_irr = mix(fb_irr, rc_mb.rgb, saturate(rc_mb.a * 2.0));
  }
  let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);
  let cc_f_mb = surf.clearcoat.x * 0.04;
  let spec_mb = f0 * (0.45 * (1.0 - cc_f_mb)) + vec3<f32>(cc_f_mb * 0.45);
  return rough_w * spec_mb * mb_irr;
}

fn refl_sample_next_bounce_dir(
  cur_rd: vec3<f32>,
  hit_n: vec3<f32>,
  hit_v: vec3<f32>,
  ndv: f32,
  hit_rough: f32,
  base_seed: u32,
  bounce_idx: u32,
  frame_u: u32,
) -> vec3<f32> {
  var next_rd = reflect(cur_rd, hit_n);
  if (hit_rough > 0.045) {
    let rnd = lumen_pcg3d(vec3<u32>(base_seed, bounce_idx, frame_u));
    let u2 = vec2<f32>(rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
    let onb = lumen_onb(hit_n);
    let v_local = vec3<f32>(dot(hit_v, onb[0]), dot(hit_v, onb[1]), ndv);
    let h_local = sample_ggx_vndf(v_local, hit_rough * hit_rough, vec2<f32>(u2.x * 0.9, u2.y));
    let h_world = lumen_safe_normalize(onb * h_local, hit_n);
    let cand_rd = reflect(cur_rd, h_world);
    if (dot(cand_rd, hit_n) > 0.01) {
      next_rd = lumen_safe_normalize(cand_rd, next_rd);
    }
  }
  return lumen_safe_normalize(next_rd, hit_n);
}

// =============================================================================
// Single-pass backwards-compatible reflection HWRT entry point (`cs_main`).
// Used only when neither pure-SC (`cs_main_sc_only`) nor two-stage PBR Hit Lighting is active.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));
  if (ray_idx >= ray_count) {
    return;
  }

  let ray = refl_hwrt_rays[ray_idx];
  var cur_origin = ray.origin_tmin.xyz;
  var cur_tmin = ray.origin_tmin.w;
  var cur_rd = ray.dir_tmax.xyz;
  let max_dist = ray.dir_tmax.w;
  let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
  let jit = unpack2x16unorm(ray.probe_info.z);
  let signed_rough = bitcast<f32>(ray.probe_info.w);
  let use_rc_fallback = signed_rough < 0.0;
  let init_rough = clamp(abs(signed_rough), 0.04, 1.0);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));

  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let max_bounces = clamp(u32(u_lumen.rc_origin1.w + 0.5), 1u, REFL_MAX_BOUNCES_LIMIT);
  let frame_u = u32(u_lumen.screen_frame.z);
  let inst_len = arrayLength(&rt_instances);
  let tri_len = arrayLength(&rt_triangles);
  let base_seed = u32(tp.y) * 4096u + u32(tp.x);

  var traced_rad = vec3<f32>(0.0);
  var throughput = vec3<f32>(1.0);
  var path_rough = init_rough;
  var cone_spread = max(init_rough * init_rough * 0.5, 0.015);
  var hit_dist = max_dist;
  var b_is_hit = false;

  for (var bounce: u32 = 0u; bounce < max_bounces; bounce = bounce + 1u) {
    let tp_max = max(throughput.x, max(throughput.y, throughput.z));
    if (bounce > 0u && tp_max < REFL_MIN_THROUGHPUT) {
      break;
    }
    if (bounce >= 3u) {
      let rr_survive = clamp(tp_max, 0.05, 0.95);
      let rr_rnd = f32(lumen_pcg3d(vec3<u32>(base_seed, bounce ^ 0x517cc1b7u, frame_u)).z & 0xffffu) * (1.0 / 65536.0);
      if (rr_rnd >= rr_survive) {
        break;
      }
      throughput = throughput / rr_survive;
    }
    let near_tmax = select(
      max_dist,
      rt_clip_and_dither_near_field(
        cur_origin,
        cur_rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      ),
      u_lumen.far_field0.x > 0.5,
    );
    let hit = rt_trace_primary_masked(cur_origin, cur_rd, cur_tmin, near_tmax, RT_MASK_OPAQUE_REFLECTION);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      if (bounce == 0u && use_rc_fallback) {
        let rc_miss = refl_sample_rc_miss_radiance(cur_origin, cur_rd, init_rough, stoch);
        if (rc_miss.a > 0.001) {
          let rc_is_sky = rc_miss.a >= REFL_RC_SKY_DIST_THRESHOLD;
          hit_dist = select(max(max_dist, min(rc_miss.a, 60000.0)), min(max(max_dist, u_lumen.far_field0.z), 60000.0), rc_is_sky);
          b_is_hit = !rc_is_sky;
          traced_rad += throughput * rc_miss.rgb;
          break;
        }
      }
      let lighting_mode_ff = u32(u_lumen.prev_cam_pos.w + 0.5);
      let ff_allow_hl = lighting_mode_ff != 0u && bounce == 0u;
      let ff = rt_trace_far_field_continuation_cloud(
        cur_origin,
        cur_rd,
        near_tmax,
        RT_MASK_OPAQUE_REFLECTION,
        cone_spread,
        base_seed ^ (bounce * 0x9e3779b9u),
        ff_allow_hl,
        stoch,
        t_cloud_shadow,
      );
      if (ff.w >= 0.0) {
        if (bounce == 0u) {
          hit_dist = ff.w;
          b_is_hit = true;
        }
        traced_rad += throughput * ff.rgb;
      } else {
        // UE 5.9.0 LumenReflectionHardwareRayTracing.usf:353 -> EvaluateSkyRadiance(ConeDirection, 4096.0f):
        // sample sky cubemap at mip 0.0 so glossy sky/sun/cloud reflections are not double-blurred.
        if (bounce == 0u) {
          hit_dist = min(max(max_dist, u_lumen.far_field0.z), 60000.0);
        }
        traced_rad += throughput * lumen_sample_sky(cur_rd, 0.0, t_sky_env, s_lin, u_lumen);
      }
      break;
    }
    if (bounce == 0u) {
      hit_dist = hit.t;
      b_is_hit = true;
    }
    let inst_idx = hit.instance_custom_data;
    if (inst_idx >= inst_len) {
      break;
    }
    let inst = rt_instances[inst_idx];
    let hit_pos = cur_origin + cur_rd * hit.t;
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    let is_custom_surf = (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
    let custom_bin = select(RT_CUSTOM_BIN_NONE, rt_lookup_custom_bin(inst.ids.w), is_custom_surf);
    let want_sc =
      (lighting_mode == 0u) ||
      (lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE));
    if (want_sc) {
      // UE 5.9.0 LumenReflectionHardwareRayTracing.cpp: reflections pass MinTraceDistanceToSampleSurfaceCache = 0.0
      // so contact reflections (< 10cm, e.g. objects resting on a plinth) never black-out on HWRT fallback.
      let sc_fast = lumen_eval_surface_cache_fast_core(
        inst,
        hit.primitive_index,
        cur_rd,
        hit_pos,
        tri_len,
        lighting_mode == 0u,
      );
      if (sc_fast.status < -0.5) {
        break;
      }
      if (sc_fast.status > 0.5) {
        if (bounce == 0u) {
          refl_emit_surface_cache_feedback(
            inst.tex_slots.w,
            sc_fast.card_idx,
            sc_fast.card_max_ext,
            hit_pos,
            hit.t,
            cone_spread,
            tp,
            frame_u,
          );
        }
        traced_rad += throughput * sc_fast.radiance;
        break;
      }
    }
    if (lighting_mode != 0u && custom_bin != RT_CUSTOM_BIN_NONE) {
      let packed_bin_meta =
        (custom_bin & 0xffffu) |
        ((bounce & 0xffu) << 16u) |
        ((u32(saturate(path_rough) * 255.0 + 0.5) & 0xffu) << 24u);
      let rec = RtCustomHitRecord(
        vec4<f32>(cur_origin, hit.t),
        vec4<f32>(cur_rd, cone_spread),
        vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), packed_bin_meta),
        vec4<u32>(u32(tp.x), u32(tp.y), base_seed ^ (bounce * 0x9e3779b9u), ray.probe_info.z),
        vec4<f32>(throughput, hit_dist),
        vec4<f32>(traced_rad, max_dist),
      );
      if (rt_enqueue_custom_hit(custom_bin, rec)) {
        return;
      }
    }
    let surf = rt_eval_hit_surface(inst, hit.primitive_index, hit.barycentrics, cur_rd, hit.t, cone_spread, tri_len, true);
    if (surf.invalid_backface > 0.5) {
      break;
    }

    let hit_n = surf.world_normal;
    let hit_v = -cur_rd;
    let cc_val = surf.clearcoat;
    let hit_rough = clamp(select(surf.roughness, cc_val.y, cc_val.x > 0.001), 0.04, 1.0);
    // UE 5.9.0 LumenHardwareRayTracingCommon.ush:1080-1088: smooth multi-bounce roughness
    // accumulation & LumenCombineReflectionsAlpha falloff near MaxRoughnessToTrace.
    let next_path_rough = clamp(1.0 - (1.0 - path_rough) * (1.0 - hit_rough), 0.04, 1.0);
    let ndv = clamp(dot(hit_n, hit_v), 0.001, 1.0);
    let hit_fresnel = refl_eval_hit_fresnel(surf, ndv);
    var next_refl_alpha = 0.0;
    if (
      (lighting_mode != 0u) &&
      (bounce + 1u < max_bounces) &&
      ((surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u)
    ) {
      next_refl_alpha = lumen_combine_reflections_alpha(next_path_rough, max_rough);
    }
    let next_throughput = throughput * hit_fresnel * next_refl_alpha;
    let can_bounce =
      (next_refl_alpha > 0.0) &&
      max(next_throughput.x, max(next_throughput.y, next_throughput.z)) >= REFL_MIN_THROUGHPUT;

    var hit_rad = lumen_eval_hit_lighting_cloud(
      hit_pos,
      hit_v,
      surf,
      hit.t,
      max_dist,
      stoch,
      base_seed ^ (bounce * 0x9e3779b9u),
      true,
      !can_bounce,
      t_cloud_shadow,
    );
    if (can_bounce && next_refl_alpha < 0.999) {
      hit_rad += refl_rough_spec_transition_complement(hit_pos, hit_n, hit_v, hit.t, surf, stoch, next_refl_alpha);
    }
    traced_rad += throughput * hit_rad;

    if (!can_bounce) {
      break;
    }

    let next_rd = refl_sample_next_bounce_dir(cur_rd, hit_n, hit_v, ndv, hit_rough, base_seed, bounce + 1u, frame_u);
    let b2_geom_n = select(hit_n, surf.geometry_normal, dot(surf.geometry_normal, surf.geometry_normal) > 0.5);
    cur_origin = hit_pos + b2_geom_n * (0.012 + hit.t * 0.0008);
    cur_rd = next_rd;
    cur_tmin = 0.006;
    throughput = next_throughput;
    path_rough = next_path_rough;
    cone_spread = max(cone_spread, hit_rough * hit_rough * 0.5);
  }

  refl_store_raw_fogged(tp, traced_rad, ray.origin_tmin.xyz, ray.dir_tmax.xyz, hit_dist, b_is_hit);
}

// =============================================================================
// Shared workgroup compaction buffers for Far-Field misses & Standard PBR Hit Lighting
// =============================================================================
var<workgroup> wg_ff_cnt: atomic<u32>;
var<workgroup> wg_ff_base: u32;
var<workgroup> wg_pbr_hit_cnt: atomic<u32>;
var<workgroup> wg_pbr_hit_base: u32;

// =============================================================================
// Lightweight Pure-Surface-Cache Entry Point (`cs_main_sc_only`)
// Strips s_lights, s_wlg, s_light_tree, light modifiers, custom hit, PBR sort, cloud shadows,
// and far_field_tlas for low VGPR pressure while keeping alpha-masked cutouts (`t_rt_textures`)
// and Sparse RC irradiance fallback (`u_rc`, `rc_indir`, `rc_meta`, `t_rc_final_irr`, `t_rc_occ`).
// Near-field misses compact into `s_ff_rays` when FarField is enabled, or run 16-step
// DistantScreenTraces before falling back to Sky.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_main_sc_only(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (lid.x == 0u) {
    atomicStore(&wg_ff_cnt, 0u);
    wg_ff_base = 0u;
  }
  workgroupBarrier();

  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));

  var has_ff_miss = false;
  var local_ff_idx = 0u;
  var miss_tp = vec2<i32>(0, 0);
  var miss_origin = vec3<f32>(0.0);
  var miss_rd = vec3<f32>(0.0, 1.0, 0.0);
  var miss_max_dist = 100.0;

  if (ray_idx < ray_count) {
    let ray = refl_hwrt_rays[ray_idx];
    let origin = ray.origin_tmin.xyz;
    let tmin = ray.origin_tmin.w;
    let rd = ray.dir_tmax.xyz;
    let max_dist = ray.dir_tmax.w;
    let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
    let jit = unpack2x16unorm(ray.probe_info.z);
    let signed_rough = bitcast<f32>(ray.probe_info.w);
    let use_rc_fallback = signed_rough < 0.0;
    let init_rough = clamp(abs(signed_rough), 0.04, 1.0);
    let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let cone_spread = max(init_rough * init_rough * 0.5, 0.015);
    let frame_u = u32(u_lumen.screen_frame.z);
    let inst_len = arrayLength(&rt_instances);
    let tri_len = arrayLength(&rt_triangles);
    let ff_enabled = u_lumen.far_field0.x > 0.5;

    let near_tmax = select(
      max_dist,
      rt_clip_and_dither_near_field(
        origin,
        rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      ),
      ff_enabled,
    );
    let hit = rt_trace_primary_masked(origin, rd, tmin, near_tmax, RT_MASK_OPAQUE_REFLECTION);

    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      var rc_resolved = false;
      if (use_rc_fallback) {
        let rc_miss = refl_sample_rc_miss_radiance(origin, rd, init_rough, stoch);
        if (rc_miss.a > 0.001) {
          let rc_is_sky = rc_miss.a >= REFL_RC_SKY_DIST_THRESHOLD;
          let rc_d = select(max(max_dist, min(rc_miss.a, 60000.0)), min(max(max_dist, u_lumen.far_field0.z), 60000.0), rc_is_sky);
          refl_store_raw_fogged(tp, rc_miss.rgb, origin, rd, rc_d, !rc_is_sky);
          rc_resolved = true;
        }
      }
      if (!rc_resolved) {
        if (ff_enabled) {
          local_ff_idx = atomicAdd(&wg_ff_cnt, 1u);
          has_ff_miss = true;
          miss_tp = tp;
          miss_origin = origin;
          miss_rd = rd;
          miss_max_dist = max_dist;
        } else {
          let ds_hit = refl_distant_screen_trace(origin, rd, near_tmax, tp, frame_u);
          if (ds_hit.w > 0.0) {
            refl_store_raw_scene_color(tp, ds_hit.rgb, ds_hit.w);
          } else {
            let sky_d = min(max(max_dist, u_lumen.far_field0.z), 60000.0);
            let sky_r = lumen_sample_sky(rd, 0.0, t_sky_env, s_lin, u_lumen);
            refl_store_raw_fogged(tp, sky_r, origin, rd, sky_d, false);
          }
        }
      }
    } else {
      let inst_idx = hit.instance_custom_data;
      if (inst_idx >= inst_len) {
        refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, hit.t, true);
      } else {
        let inst = rt_instances[inst_idx];
        let hit_pos = origin + rd * hit.t;
        let face_n4 = refl_hit_face_normal(inst, hit.primitive_index, rd, tri_len);
        if (face_n4.w < 0.0) {
          refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, hit.t, true);
        } else {
          let sc_col = refl_sample_scene_color_at_hit(hit_pos, face_n4.xyz, tp, frame_u, false);
          if (sc_col.w > 0.5) {
            refl_store_raw_scene_color(tp, sc_col.rgb, hit.t);
          } else {
            // UE 5.9.0 LumenReflectionHardwareRayTracing.cpp: reflections use MinTraceDistanceToSampleSurfaceCache = 0.0.
            let sc_fast = lumen_eval_surface_cache_fast_core(inst, hit.primitive_index, rd, hit_pos, tri_len, true);
            if (sc_fast.status > 0.5) {
              refl_emit_surface_cache_feedback(
                inst.tex_slots.w,
                sc_fast.card_idx,
                sc_fast.card_max_ext,
                hit_pos,
                hit.t,
                cone_spread,
                tp,
                frame_u,
              );
              refl_store_raw_fogged(tp, sc_fast.radiance, origin, rd, hit.t, true);
            } else if (sc_fast.status < -0.5) {
              refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, hit.t, true);
            } else {
              // Lightweight SC-miss fallback: use Sparse RC irradiance so indoor uncached hits
              // never leak unshadowed outdoor sky; fall back to attenuated sky only if RC has no coverage.
              let is_unlit = (inst.geom.z & RT_MAT_FLAG_UNLIT) != 0u;
              var fb_rad = max(inst.albedo_roughness.rgb + inst.emissive_metallic.rgb, vec3<f32>(0.0));
              if (!is_unlit) {
                let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
                let rc_mb = sample_rc_sh_stoch_fast(hit_pos, face_n4.xyz, -rd, min(hit.t * 0.45, 0.75), stoch);
                var fb_irr = rc_mb.rgb;
                if (rc_mb.a < 0.5) {
                  let atten_sky = lumen_sample_sky(face_n4.xyz, 1.0, t_sky_env, s_lin, u_lumen) * 0.25;
                  fb_irr = mix(atten_sky, rc_mb.rgb, saturate(rc_mb.a * 2.0));
                }
                fb_rad =
                  max(inst.emissive_metallic.rgb, vec3<f32>(0.0)) +
                  rt_effective_albedo(inst.albedo_roughness.rgb) * (1.0 - saturate(inst.emissive_metallic.w)) * fb_irr;
              }
              refl_store_raw_fogged(tp, fb_rad, origin, rd, hit.t, true);
            }
          }
        }
      }
    }
  }

  workgroupBarrier();
  let ff_total = atomicLoad(&wg_ff_cnt);
  if (lid.x == 0u && ff_total > 0u) {
    wg_ff_base = atomicAdd(&s_ff_ctrl[0], ff_total);
  }
  workgroupBarrier();

  if (has_ff_miss) {
    let ff_cap = min(atomicLoad(&s_ff_ctrl[1]), arrayLength(&s_ff_rays));
    let ff_dst = wg_ff_base + local_ff_idx;
    if (ff_dst < ff_cap) {
      s_ff_rays[ff_dst] = ray_idx;
    } else {
      let sky_d = min(max(miss_max_dist, u_lumen.far_field0.z), 60000.0);
      let sky_r = lumen_sample_sky(miss_rd, 0.0, t_sky_env, s_lin, u_lumen);
      refl_store_raw_fogged(miss_tp, sky_r, miss_origin, miss_rd, sky_d, false);
    }
  }
}

// =============================================================================
// UE 5.9.0 Two-Stage Material-Sorted Standard PBR Hit Lighting + Compacted Far-Field
//   Stage 1 (`cs_trace_stage1`): Near-field traversal + SampleSceneColorAtHit + SurfaceCache +
//     DistantScreenTraces (when !farField) or compact FF miss enqueue (when farField).
//     Enqueues compact 20B `ReflPbrHitBookmark` with `material_key = inst.ids.w & 127u`
//     (zero global histogram atomics).
//   Compacted Far-Field (`cs_trace_far_field` / `cs_trace_far_field_sc`): Traces ONLY compacted
//     near-field misses against `far_field_tlas` (zero inline near-wave stalls).
//   Local 128-Bin Sort (`cs_pbr_hit_count` + `cs_pbr_hit_sort_local`): 1-pass workgroup-local
//     sort (4,096 hits/WG, 1 KiB WGSM, zero global atomics) preserving Morton spatial locality.
//   Stage 2 (`cs_shade_pbr_hits`): Executes coherent material-sorted Hit Lighting + bounce-2.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_trace_stage1(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (lid.x == 0u) {
    atomicStore(&wg_pbr_hit_cnt, 0u);
    wg_pbr_hit_base = 0u;
    atomicStore(&wg_ff_cnt, 0u);
    wg_ff_base = 0u;
  }
  workgroupBarrier();

  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));

  var has_pbr_hit = false;
  var local_pbr_idx = 0u;
  var pbr_rec = ReflPbrHitBookmark(0u, 0u, 0u, 0u, 0u);
  var pbr_tp = vec2<i32>(0, 0);
  var has_ff_miss = false;
  var local_ff_idx = 0u;
  var miss_tp = vec2<i32>(0, 0);
  var miss_origin = vec3<f32>(0.0);
  var miss_rd = vec3<f32>(0.0, 1.0, 0.0);
  var miss_max_dist = 100.0;

  if (ray_idx < ray_count) {
    let ray = refl_hwrt_rays[ray_idx];
    let origin = ray.origin_tmin.xyz;
    let tmin = ray.origin_tmin.w;
    let rd = ray.dir_tmax.xyz;
    let max_dist = ray.dir_tmax.w;
    let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
    let jit = unpack2x16unorm(ray.probe_info.z);
    let signed_rough = bitcast<f32>(ray.probe_info.w);
    let use_rc_fallback = signed_rough < 0.0;
    let init_rough = clamp(abs(signed_rough), 0.04, 1.0);
    let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let cone_spread = max(init_rough * init_rough * 0.5, 0.015);
    let frame_u = u32(u_lumen.screen_frame.z);
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    let inst_len = arrayLength(&rt_instances);
    let tri_len = arrayLength(&rt_triangles);
    let base_seed = u32(tp.y) * 4096u + u32(tp.x);
    let ff_enabled = u_lumen.far_field0.x > 0.5;

    let near_tmax = select(
      max_dist,
      rt_clip_and_dither_near_field(
        origin,
        rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      ),
      ff_enabled,
    );
    let hit = rt_trace_primary_masked(origin, rd, tmin, near_tmax, RT_MASK_OPAQUE_REFLECTION);

    var write_fogged = false;
    var traced_rad = vec3<f32>(0.0);
    var hit_dist = max_dist;
    var b_is_hit = false;

    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      var rc_resolved = false;
      if (use_rc_fallback) {
        let rc_miss = refl_sample_rc_miss_radiance(origin, rd, init_rough, stoch);
        if (rc_miss.a > 0.001) {
          let rc_is_sky = rc_miss.a >= REFL_RC_SKY_DIST_THRESHOLD;
          hit_dist = select(max(max_dist, min(rc_miss.a, 60000.0)), min(max(max_dist, u_lumen.far_field0.z), 60000.0), rc_is_sky);
          b_is_hit = !rc_is_sky;
          traced_rad = rc_miss.rgb;
          write_fogged = true;
          rc_resolved = true;
        }
      }
      if (!rc_resolved) {
        if (ff_enabled) {
          local_ff_idx = atomicAdd(&wg_ff_cnt, 1u);
          has_ff_miss = true;
          miss_tp = tp;
          miss_origin = origin;
          miss_rd = rd;
          miss_max_dist = max_dist;
        } else {
          let ds_hit = refl_distant_screen_trace(origin, rd, near_tmax, tp, frame_u);
          if (ds_hit.w > 0.0) {
            refl_store_raw_scene_color(tp, ds_hit.rgb, ds_hit.w);
          } else {
            hit_dist = min(max(max_dist, u_lumen.far_field0.z), 60000.0);
            traced_rad = lumen_sample_sky(rd, 0.0, t_sky_env, s_lin, u_lumen);
            write_fogged = true;
          }
        }
      }
    } else {
      hit_dist = hit.t;
      b_is_hit = true;
      let inst_idx = hit.instance_custom_data;
      if (inst_idx >= inst_len) {
        write_fogged = true;
      } else {
        let inst = rt_instances[inst_idx];
        let hit_pos = origin + rd * hit.t;
        let face_n4 = refl_hit_face_normal(inst, hit.primitive_index, rd, tri_len);
        if (face_n4.w < 0.0) {
          write_fogged = true;
        } else {
          let sc_col = refl_sample_scene_color_at_hit(hit_pos, face_n4.xyz, tp, frame_u, false);
          if (sc_col.w > 0.5) {
            refl_store_raw_scene_color(tp, sc_col.rgb, hit.t);
          } else {
            let is_custom_surf = (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
            let custom_bin = select(RT_CUSTOM_BIN_NONE, rt_lookup_custom_bin(inst.ids.w), is_custom_surf);
            let want_sc =
              (lighting_mode == 0u) ||
              (lighting_mode == 2u && (is_custom_surf && custom_bin == RT_CUSTOM_BIN_NONE));
            if (want_sc) {
              // UE 5.9.0 LumenReflectionHardwareRayTracing.cpp: reflections use MinTraceDistanceToSampleSurfaceCache = 0.0.
              let sc_fast = lumen_eval_surface_cache_fast_core(inst, hit.primitive_index, rd, hit_pos, tri_len, false);
              if (sc_fast.status < -0.5) {
                write_fogged = true;
              } else if (sc_fast.status > 0.5) {
                refl_emit_surface_cache_feedback(
                  inst.tex_slots.w,
                  sc_fast.card_idx,
                  sc_fast.card_max_ext,
                  hit_pos,
                  hit.t,
                  cone_spread,
                  tp,
                  frame_u,
                );
                traced_rad = sc_fast.radiance;
                write_fogged = true;
              }
            }
            if (!write_fogged) {
              var routed_custom = false;
              if (lighting_mode != 0u && custom_bin != RT_CUSTOM_BIN_NONE) {
                let packed_bin_meta =
                  (custom_bin & 0xffffu) |
                  ((u32(saturate(init_rough) * 255.0 + 0.5) & 0xffu) << 24u);
                let rec = RtCustomHitRecord(
                  vec4<f32>(origin, hit.t),
                  vec4<f32>(rd, cone_spread),
                  vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), packed_bin_meta),
                  vec4<u32>(u32(tp.x), u32(tp.y), base_seed, ray.probe_info.z),
                  vec4<f32>(vec3<f32>(1.0), hit_dist),
                  vec4<f32>(vec3<f32>(0.0), max_dist),
                );
                routed_custom = rt_enqueue_custom_hit(custom_bin, rec);
              }
              if (!routed_custom) {
                let material_key = inst.ids.w & (REFL_PBR_NUM_BUCKETS - 1u);
                let inst_flags = (inst_idx & REFL_PBR_INST_MASK) | ((material_key & 127u) << 24u);
                pbr_rec = ReflPbrHitBookmark(
                  ray_idx,
                  bitcast<u32>(hit.t),
                  inst_flags,
                  hit.primitive_index,
                  pack2x16unorm(hit.barycentrics),
                );
                pbr_tp = tp;
                local_pbr_idx = atomicAdd(&wg_pbr_hit_cnt, 1u);
                has_pbr_hit = true;
              }
            }
          }
        }
      }
    }

    if (write_fogged) {
      refl_store_raw_fogged(tp, traced_rad, origin, rd, hit_dist, b_is_hit);
    }
  }

  workgroupBarrier();
  let local_total = atomicLoad(&wg_pbr_hit_cnt);
  let ff_total = atomicLoad(&wg_ff_cnt);
  if (lid.x == 0u) {
    if (local_total > 0u) {
      wg_pbr_hit_base = atomicAdd(&s_pbr_hit_ctrl[0], local_total);
    }
    if (ff_total > 0u) {
      wg_ff_base = atomicAdd(&s_ff_ctrl[0], ff_total);
    }
  }
  workgroupBarrier();

  if (has_pbr_hit) {
    let cap = min(atomicLoad(&s_pbr_hit_ctrl[1]), arrayLength(&s_pbr_hit_queue));
    let dst = wg_pbr_hit_base + local_pbr_idx;
    if (dst < cap) {
      s_pbr_hit_queue[dst] = pbr_rec;
    } else {
      textureStore(out_refl_raw, pbr_tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    }
  }
  if (has_ff_miss) {
    let ff_cap = min(atomicLoad(&s_ff_ctrl[1]), arrayLength(&s_ff_rays));
    let ff_dst = wg_ff_base + local_ff_idx;
    if (ff_dst < ff_cap) {
      s_ff_rays[ff_dst] = ray_idx;
    } else {
      let sky_d = min(max(miss_max_dist, u_lumen.far_field0.z), 60000.0);
      let sky_r = lumen_sample_sky(miss_rd, 0.0, t_sky_env, s_lin, u_lumen);
      refl_store_raw_fogged(miss_tp, sky_r, miss_origin, miss_rd, sky_d, false);
    }
  }
}

// =============================================================================
// Dedicated Compacted Far-Field Pass — Pure Surface Cache (`cs_trace_far_field_sc`)
// Zero PBR Hit Lighting buffers bound; evaluates SampleSceneColorAtHit (0.1 tol) -> SC -> Sky.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_trace_far_field_sc(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ff_idx = gid.x;
  let ff_count = min(s_ff_indirect[3], arrayLength(&s_ff_rays_ro));
  if (ff_idx >= ff_count) {
    return;
  }
  let ray_idx = s_ff_rays_ro[ff_idx];
  if (ray_idx >= arrayLength(&refl_hwrt_rays)) {
    return;
  }
  let ray = refl_hwrt_rays[ray_idx];
  let origin = ray.origin_tmin.xyz;
  let rd = ray.dir_tmax.xyz;
  let max_dist = ray.dir_tmax.w;
  let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
  let frame_u = u32(u_lumen.screen_frame.z);
  let near_tmax = rt_clip_and_dither_near_field(
    origin,
    rd,
    vec2<u32>(tp),
    u_lumen.far_field1.x,
    max_dist,
    u_lumen.far_field1.y,
    frame_u,
  );
  let ff_max = max(u_lumen.far_field0.z, near_tmax + 1.0);
  let ff_bias = max(u_lumen.far_field0.w, 0.05);
  let ff_tmin = max(near_tmax - 0.08, ff_bias);
  if (ff_tmin < ff_max) {
    let occ_only = u_lumen.far_field0.y > 0.5;
    let ff_flags = select(0x01u, 0x05u, occ_only);
    var ff_rq: ray_query;
    rayQueryInitialize(&ff_rq, far_field_tlas, RayDesc(ff_flags, RT_MASK_OPAQUE_REFLECTION, ff_tmin, ff_max, origin, rd));
    rayQueryProceed(&ff_rq);
    let ff_hit = rayQueryGetCommittedIntersection(&ff_rq);
    if (ff_hit.kind != RAY_QUERY_INTERSECTION_NONE) {
      let ff_inst_idx = ff_hit.instance_custom_data;
      if (occ_only || ff_inst_idx >= arrayLength(&far_field_instances)) {
        refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, ff_hit.t, true);
        return;
      }
      let ff_inst = far_field_instances[ff_inst_idx];
      let ff_pos = origin + rd * ff_hit.t;
      let tri_len = arrayLength(&rt_triangles);
      let face_n4 = refl_hit_face_normal(ff_inst, ff_hit.primitive_index, rd, tri_len);
      if (face_n4.w < 0.0) {
        refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, ff_hit.t, true);
        return;
      }
      let sc_col = refl_sample_scene_color_at_hit(ff_pos, face_n4.xyz, tp, frame_u, true);
      if (sc_col.w > 0.5) {
        refl_store_raw_scene_color(tp, sc_col.rgb, ff_hit.t);
        return;
      }
      let sc_ff = lumen_eval_surface_cache_fast_core(ff_inst, ff_hit.primitive_index, rd, ff_pos, tri_len, true);
      if (sc_ff.status > 0.5) {
        refl_store_raw_fogged(tp, sc_ff.radiance, origin, rd, ff_hit.t, true);
      } else {
        refl_store_raw_fogged(tp, max(ff_inst.emissive_metallic.rgb, vec3<f32>(0.0)), origin, rd, ff_hit.t, true);
      }
      return;
    }
  }
  let sky_d = min(ff_max, 60000.0);
  let sky_r = lumen_sample_sky(rd, 0.0, t_sky_env, s_lin, u_lumen);
  refl_store_raw_fogged(tp, sky_r, origin, rd, sky_d, false);
}

// =============================================================================
// Dedicated Compacted Far-Field Pass — Hit Lighting (`cs_trace_far_field`)
// Evaluates SampleSceneColorAtHit (0.1 tol) -> Surface Cache -> PBR Hit Bookmark enqueue -> Sky.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_trace_far_field(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (lid.x == 0u) {
    atomicStore(&wg_pbr_hit_cnt, 0u);
    wg_pbr_hit_base = 0u;
  }
  workgroupBarrier();

  let ff_idx = gid.x;
  let ff_count = min(s_ff_indirect[3], arrayLength(&s_ff_rays_ro));
  var has_pbr_hit = false;
  var local_pbr_idx = 0u;
  var pbr_rec = ReflPbrHitBookmark(0u, 0u, 0u, 0u, 0u);
  var pbr_tp = vec2<i32>(0, 0);

  if (ff_idx < ff_count) {
    let ray_idx = s_ff_rays_ro[ff_idx];
    if (ray_idx < arrayLength(&refl_hwrt_rays)) {
      let ray = refl_hwrt_rays[ray_idx];
      let origin = ray.origin_tmin.xyz;
      let rd = ray.dir_tmax.xyz;
      let max_dist = ray.dir_tmax.w;
      let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
      let frame_u = u32(u_lumen.screen_frame.z);
      let near_tmax = rt_clip_and_dither_near_field(
        origin,
        rd,
        vec2<u32>(tp),
        u_lumen.far_field1.x,
        max_dist,
        u_lumen.far_field1.y,
        frame_u,
      );
      let ff_max = max(u_lumen.far_field0.z, near_tmax + 1.0);
      let ff_bias = max(u_lumen.far_field0.w, 0.05);
      let ff_tmin = max(near_tmax - 0.08, ff_bias);
      var handled = false;
      if (ff_tmin < ff_max) {
        let occ_only = u_lumen.far_field0.y > 0.5;
        let ff_flags = select(0x01u, 0x05u, occ_only);
        var ff_rq: ray_query;
        rayQueryInitialize(&ff_rq, far_field_tlas, RayDesc(ff_flags, RT_MASK_OPAQUE_REFLECTION, ff_tmin, ff_max, origin, rd));
        rayQueryProceed(&ff_rq);
        let ff_hit = rayQueryGetCommittedIntersection(&ff_rq);
        if (ff_hit.kind != RAY_QUERY_INTERSECTION_NONE) {
          handled = true;
          let ff_inst_idx = ff_hit.instance_custom_data;
          if (occ_only || ff_inst_idx >= arrayLength(&far_field_instances)) {
            refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, ff_hit.t, true);
          } else {
            let ff_inst = far_field_instances[ff_inst_idx];
            let ff_pos = origin + rd * ff_hit.t;
            let tri_len = arrayLength(&rt_triangles);
            let face_n4 = refl_hit_face_normal(ff_inst, ff_hit.primitive_index, rd, tri_len);
            if (face_n4.w < 0.0) {
              refl_store_raw_fogged(tp, vec3<f32>(0.0), origin, rd, ff_hit.t, true);
            } else {
              let sc_col = refl_sample_scene_color_at_hit(ff_pos, face_n4.xyz, tp, frame_u, true);
              if (sc_col.w > 0.5) {
                refl_store_raw_scene_color(tp, sc_col.rgb, ff_hit.t);
              } else {
                let sc_ff = lumen_eval_surface_cache_fast_core(ff_inst, ff_hit.primitive_index, rd, ff_pos, tri_len, true);
                if (sc_ff.status > 0.5) {
                  refl_store_raw_fogged(tp, sc_ff.radiance, origin, rd, ff_hit.t, true);
                } else {
                  let material_key = ff_inst.ids.w & (REFL_PBR_NUM_BUCKETS - 1u);
                  let inst_flags =
                    (ff_inst_idx & REFL_PBR_INST_MASK) |
                    ((material_key & 127u) << 24u) |
                    REFL_PBR_FLAG_FAR_FIELD;
                  pbr_rec = ReflPbrHitBookmark(
                    ray_idx,
                    bitcast<u32>(ff_hit.t),
                    inst_flags,
                    ff_hit.primitive_index,
                    pack2x16unorm(ff_hit.barycentrics),
                  );
                  pbr_tp = tp;
                  local_pbr_idx = atomicAdd(&wg_pbr_hit_cnt, 1u);
                  has_pbr_hit = true;
                }
              }
            }
          }
        }
      }
      if (!handled) {
        let sky_d = min(ff_max, 60000.0);
        let sky_r = lumen_sample_sky(rd, 0.0, t_sky_env, s_lin, u_lumen);
        refl_store_raw_fogged(tp, sky_r, origin, rd, sky_d, false);
      }
    }
  }

  workgroupBarrier();
  let local_total = atomicLoad(&wg_pbr_hit_cnt);
  if (lid.x == 0u && local_total > 0u) {
    wg_pbr_hit_base = atomicAdd(&s_pbr_hit_ctrl[0], local_total);
  }
  workgroupBarrier();

  if (has_pbr_hit) {
    let cap = min(atomicLoad(&s_pbr_hit_ctrl[1]), arrayLength(&s_pbr_hit_queue));
    let dst = wg_pbr_hit_base + local_pbr_idx;
    if (dst < cap) {
      s_pbr_hit_queue[dst] = pbr_rec;
    } else {
      textureStore(out_refl_raw, pbr_tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    }
  }
}

// =============================================================================
// Stage 2: Material-Sorted Coherent Standard PBR Hit Lighting (`cs_shade_pbr_hits`)
// Reads `s_pbr_sorted_indices[gid.x]` (sorted across 128 workgroup-local material bins) so
// adjacent lanes sample coherent bindless textures and material states while preserving
// 4096-hit Morton spatial locality, with Cloud Shadows, full normal/MR evaluation on bounce 1 & 2,
// and ClearCoat top-layer Fresnel throughput.
// =============================================================================
@compute @workgroup_size(64, 1, 1)
fn cs_shade_pbr_hits(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dispatch_idx = gid.x;
  let hit_count = min(s_pbr_hit_indirect[3], arrayLength(&s_pbr_hit_queue));
  if (dispatch_idx >= hit_count) {
    return;
  }
  let hit_idx = select(
    dispatch_idx,
    s_pbr_sorted_indices[dispatch_idx],
    dispatch_idx < arrayLength(&s_pbr_sorted_indices),
  );
  if (hit_idx >= arrayLength(&s_pbr_hit_queue)) {
    return;
  }

  let rec = s_pbr_hit_queue[hit_idx];
  if (rec.ray_idx >= arrayLength(&refl_hwrt_rays)) {
    return;
  }
  let ray = refl_hwrt_rays[rec.ray_idx];
  let origin = ray.origin_tmin.xyz;
  let hit_t = bitcast<f32>(rec.hit_t_bits);
  let rd = ray.dir_tmax.xyz;
  let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
  let jit = unpack2x16unorm(ray.probe_info.z);
  let init_rough = clamp(abs(bitcast<f32>(ray.probe_info.w)), 0.04, 1.0);
  let cone_spread = max(init_rough * init_rough * 0.5, 0.015);
  let inst_idx = rec.inst_flags & REFL_PBR_INST_MASK;
  let is_ff = (rec.inst_flags & REFL_PBR_FLAG_FAR_FIELD) != 0u;
  let prim_idx = rec.prim_id;
  let bary = unpack2x16unorm(rec.bary_packed);
  let max_dist = select(ray.dir_tmax.w, max(u_lumen.far_field0.z, ray.dir_tmax.w + 1.0), is_ff);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));

  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let max_bounces = clamp(u32(u_lumen.rc_origin1.w + 0.5), 1u, REFL_MAX_BOUNCES_LIMIT);
  let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
  let frame_u = u32(u_lumen.screen_frame.z);
  let tri_len = arrayLength(&rt_triangles);
  let base_seed = u32(tp.y) * 4096u + u32(tp.x);

  var traced_rad = vec3<f32>(0.0);
  var inst_valid = false;
  var inst: SceneRtInstance;
  if (is_ff) {
    if (inst_idx < arrayLength(&far_field_instances)) {
      inst = far_field_instances[inst_idx];
      inst_valid = true;
    }
  } else if (inst_idx < arrayLength(&rt_instances)) {
    inst = rt_instances[inst_idx];
    inst_valid = true;
  }

  if (inst_valid) {
    let surf = rt_eval_hit_surface(inst, prim_idx, bary, rd, hit_t, cone_spread, tri_len, !is_ff);
    if (surf.invalid_backface <= 0.5) {
      let hit_pos = origin + rd * hit_t;
      let hit_n = surf.world_normal;
      let hit_v = -rd;
      let cc_val = surf.clearcoat;
      let hit_rough = clamp(select(surf.roughness, cc_val.y, cc_val.x > 0.001), 0.04, 1.0);
      let next_path_rough = clamp(1.0 - (1.0 - init_rough) * (1.0 - hit_rough), 0.04, 1.0);
      let ndv = clamp(dot(hit_n, hit_v), 0.001, 1.0);
      let hit_fresnel = refl_eval_hit_fresnel(surf, ndv);
      var next_refl_alpha = 0.0;
      if (
        !is_ff &&
        (lighting_mode != 0u) &&
        (max_bounces > 1u) &&
        ((surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u)
      ) {
        next_refl_alpha = lumen_combine_reflections_alpha(next_path_rough, max_rough);
      }
      var throughput = hit_fresnel * next_refl_alpha;
      let can_bounce =
        (next_refl_alpha > 0.0) &&
        max(throughput.x, max(throughput.y, throughput.z)) >= REFL_MIN_THROUGHPUT;

      traced_rad = lumen_eval_hit_lighting_cloud(
        hit_pos,
        hit_v,
        surf,
        hit_t,
        max_dist,
        stoch,
        select(base_seed, base_seed ^ 0x517cc1b7u, is_ff),
        !is_ff,
        !is_ff && !can_bounce,
        t_cloud_shadow,
      );
      if (can_bounce && next_refl_alpha < 0.999) {
        traced_rad += refl_rough_spec_transition_complement(hit_pos, hit_n, hit_v, hit_t, surf, stoch, next_refl_alpha);
      }

      // UE 5.9.0 LumenHardwareRayTracingCommon.ush:994-1140: bounded smooth 1..64 multi-bounce
      // reflection flux loop with accumulated roughness, LumenCombineReflectionsAlpha, and
      // Russian roulette / throughput < 0.01 early termination (zero overhead for 1..2 bounces).
      if (can_bounce) {
        var cur_rd = refl_sample_next_bounce_dir(rd, hit_n, hit_v, ndv, hit_rough, base_seed, 1u, frame_u);
        let b0_geom_n = select(hit_n, surf.geometry_normal, dot(surf.geometry_normal, surf.geometry_normal) > 0.5);
        var cur_origin = hit_pos + b0_geom_n * (0.012 + hit_t * 0.0008);
        var path_rough = next_path_rough;
        var cur_cone = max(cone_spread, hit_rough * hit_rough * 0.5);
        let inst_len = arrayLength(&rt_instances);
        let bounce_max_dist = max(u_lumen.cam_pos_maxdist.w, max_dist);

        for (var bounce: u32 = 1u; bounce < max_bounces; bounce = bounce + 1u) {
          let tp_max = max(throughput.x, max(throughput.y, throughput.z));
          if (tp_max < REFL_MIN_THROUGHPUT) {
            break;
          }
          if (bounce >= 3u) {
            let rr_survive = clamp(tp_max, 0.05, 0.95);
            let rr_rnd = f32(lumen_pcg3d(vec3<u32>(base_seed, bounce ^ 0x517cc1b7u, frame_u)).z & 0xffffu) * (1.0 / 65536.0);
            if (rr_rnd >= rr_survive) {
              break;
            }
            throughput = throughput / rr_survive;
          }
          let b_seed = base_seed ^ (bounce * 0x9e3779b9u);
          let b_near_tmax = select(
            bounce_max_dist,
            rt_clip_and_dither_near_field(
              cur_origin,
              cur_rd,
              vec2<u32>(tp),
              u_lumen.far_field1.x,
              bounce_max_dist,
              u_lumen.far_field1.y,
              frame_u,
            ),
            u_lumen.far_field0.x > 0.5,
          );
          let b_hit = rt_trace_primary_masked(cur_origin, cur_rd, 0.006, b_near_tmax, RT_MASK_OPAQUE_REFLECTION);
          if (b_hit.kind == RAY_QUERY_INTERSECTION_NONE) {
            let ff = rt_trace_far_field_continuation_cloud(
              cur_origin,
              cur_rd,
              b_near_tmax,
              RT_MASK_OPAQUE_REFLECTION,
              cur_cone,
              b_seed,
              false,
              stoch,
              t_cloud_shadow,
            );
            if (ff.w >= 0.0) {
              traced_rad += throughput * ff.rgb;
            } else {
              traced_rad += throughput * lumen_sample_sky(cur_rd, 0.0, t_sky_env, s_lin, u_lumen);
            }
            break;
          }
          let b_inst_idx = b_hit.instance_custom_data;
          if (b_inst_idx >= inst_len) {
            break;
          }
          let b_inst = rt_instances[b_inst_idx];
          let b_hit_pos = cur_origin + cur_rd * b_hit.t;
          let b_is_custom = (b_inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
          if (lighting_mode == 2u && b_is_custom) {
            let sc_b = lumen_eval_surface_cache_fast_core(b_inst, b_hit.primitive_index, cur_rd, b_hit_pos, tri_len, false);
            if (sc_b.status < -0.5) {
              break;
            }
            if (sc_b.status > 0.5) {
              traced_rad += throughput * sc_b.radiance;
              break;
            }
          }
          let b_surf = rt_eval_hit_surface(
            b_inst,
            b_hit.primitive_index,
            b_hit.barycentrics,
            cur_rd,
            b_hit.t,
            cur_cone,
            tri_len,
            true,
          );
          if (b_surf.invalid_backface > 0.5) {
            break;
          }
          let b_n = b_surf.world_normal;
          let b_v = -cur_rd;
          let b_cc = b_surf.clearcoat;
          let b_rough = clamp(select(b_surf.roughness, b_cc.y, b_cc.x > 0.001), 0.04, 1.0);
          let b_next_path_rough = clamp(1.0 - (1.0 - path_rough) * (1.0 - b_rough), 0.04, 1.0);
          let b_ndv = clamp(dot(b_n, b_v), 0.001, 1.0);
          let b_fresnel = refl_eval_hit_fresnel(b_surf, b_ndv);
          var b_next_alpha = 0.0;
          if ((bounce + 1u < max_bounces) && ((b_surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u)) {
            b_next_alpha = lumen_combine_reflections_alpha(b_next_path_rough, max_rough);
          }
          let b_next_tp = throughput * b_fresnel * b_next_alpha;
          let b_can_continue =
            (b_next_alpha > 0.0) &&
            max(b_next_tp.x, max(b_next_tp.y, b_next_tp.z)) >= REFL_MIN_THROUGHPUT;

          var b_rad = lumen_eval_hit_lighting_cloud(
            b_hit_pos,
            b_v,
            b_surf,
            b_hit.t,
            bounce_max_dist,
            stoch,
            b_seed,
            true,
            !b_can_continue,
            t_cloud_shadow,
          );
          if (b_can_continue && b_next_alpha < 0.999) {
            b_rad += refl_rough_spec_transition_complement(b_hit_pos, b_n, b_v, b_hit.t, b_surf, stoch, b_next_alpha);
          }
          traced_rad += throughput * b_rad;

          if (!b_can_continue) {
            break;
          }
          cur_rd = refl_sample_next_bounce_dir(cur_rd, b_n, b_v, b_ndv, b_rough, base_seed, bounce + 1u, frame_u);
          let b_geom_n = select(b_n, b_surf.geometry_normal, dot(b_surf.geometry_normal, b_surf.geometry_normal) > 0.5);
          cur_origin = b_hit_pos + b_geom_n * (0.012 + b_hit.t * 0.0008);
          throughput = b_next_tp;
          path_rough = b_next_path_rough;
          cur_cone = max(cur_cone, b_rough * b_rough * 0.5);
        }
      }
    }
  }

  refl_store_raw_fogged(tp, traced_rad, origin, rd, hit_t, true);
}
