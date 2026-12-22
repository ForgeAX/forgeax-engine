// Pass SC-2: BuildPageUpdatePriorityHistogramCS (UE 5.8.1 LumenSceneDirectLighting).
// Scores every captured Surface Cache page into 16 priority buckets:
//   Bucket = 15 - clamp(log2(max(4 * FramesSinceUpdate * UpdateSpeed, 1)), 0, 15)
// Newly captured pages force FramesSinceUpdate = 2048 (Bucket 0); in-frustum pages receive 2x
// speed boost; dynamic light changes apply an 8x boost for fast dynamic light convergence.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(3) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(4) var<storage, read> s_page_state: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read_write> ctx: ScUpdateContext;

fn sc_card_in_frustum(card: GpuCardData) -> bool {
  let center = sc_card_world_origin(card);
  let ext = sc_card_local_extent(card);
  let radius = length(ext);
  for (var p = 0u; p < 6u; p = p + 1u) {
    let pl = u_sc_dir.frustum_planes[p];
    if (dot(pl.xyz, center) + pl.w < -radius) {
      return false;
    }
  }
  return true;
}

fn sc_card_front_facing(card: GpuCardData) -> bool {
  let card_n = vec3<f32>(card.rot0_origin_x.z, card.rot1_origin_y.z, card.rot2_origin_z.z);
  let to_cam = u_sc_dir.cam_pos_pre_exp.xyz - sc_card_world_origin(card);
  let local_ext = sc_card_local_extent(card);
  return dot(to_cam, card_n) >= -(local_ext.z + 0.1);
}

fn sc_card_in_local_dirty(card: GpuCardData) -> bool {
  let r = u_sc_dir.local_dirty_sphere.w;
  if (r <= 0.0) {
    return false;
  }
  let center = sc_card_world_origin(card);
  let card_r = length(sc_card_local_extent(card));
  return length(center - u_sc_dir.local_dirty_sphere.xyz) <= r + card_r;
}

fn sc_compute_page_bucket(
  page: GpuCardPageData,
  card: GpuCardData,
  last_frame: u32,
  high_res_last_used_u16: u32,
  needs_global_update: bool,
  needs_local_update: bool,
  is_rad: bool,
) -> u32 {
  let flags = page.temporal.z;
  let frame_idx = max(u_sc_dir.params0.x, 1u);
  let is_new = ((flags & SC_PAGE_FLAG_JUST_CAPTURED) != 0u) || (last_frame == 0u);
  let frames_since = select(
    max(frame_idx - min(last_frame, frame_idx), 1u),
    2048u,
    is_new,
  );
  // UE 5.9.0 LumenSceneLighting.usf:153-173: FirstClipmapWorldExtentRcp (1 / 25m = 0.04) distance
  // weight + 2x boost for camera-facing in-frustum pages; recently reflection-sampled hi-res pages
  // (`CardPageHighResLastUsed + 2 >= frame`) receive UE's `UpdateSpeed = max(speed, 4.0)` boost.
  let dist_m = f32(page.temporal.w) * 0.01;
  let dist_w = 1.0 / (1.0 + dist_m * 0.04);
  let front_facing = sc_card_front_facing(card);
  let in_frustum = sc_card_in_frustum(card);
  let vis_weight = select(0.5, select(1.0, 2.0, in_frustum), front_facing);
  var speed = vis_weight * dist_w;
  if (high_res_last_used_u16 != 0u) {
    let cur_u16 = max(frame_idx & 0xffffu, 1u);
    let age_u16 = (cur_u16 - high_res_last_used_u16) & 0xffffu;
    if (age_u16 <= 2u) {
      speed = max(speed, 4.0);
    }
  }
  let light_dirty = needs_local_update || (!is_rad && (flags & SC_PAGE_FLAG_LIGHT_DIRTY) != 0u);
  // Preserve strict UE 5.9.0 FramesSinceLastUpdated LRU ordering (LumenSceneLighting.usf:182)
  // during smooth local-light motion; on one-shot global or discontinuous local jumps, enforce a
  // minimum stale floor so freshly-lit affected pages immediately preempt distant background cards.
  let local_jump =
    needs_local_update &&
    (u_sc_dir.solar_meta.w >= u_sc_dir.solar_meta.z) &&
    (u_sc_dir.solar_meta.w != 0u);
  let eff_frames = select(
    frames_since,
    max(frames_since, 32u),
    (needs_global_update || local_jump) && !is_new,
  );
  if (needs_global_update || light_dirty) {
    speed *= 8.0;
  }
  let score = max(4.0 * f32(eff_frames) * speed, 1.0);
  let log_score = clamp(u32(floor(log2(score))), 0u, 15u);
  return 15u - log_score;
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let page_idx = gid.x;
  if (page_idx >= u_sc.counts.z) {
    return;
  }
  let page = s_card_pages[page_idx];
  if ((page.temporal.z & SC_PAGE_FLAG_UNCAPTURED) != 0u) {
    return;
  }
  let card_idx = page.card_meta.x;
  if (card_idx >= u_sc.counts.y) {
    return;
  }
  let card = s_cards[card_idx];
  let state_slot = page.temporal.x;
  let is_rad = u32(u_sc_dir.tuning.w + 0.5) != 0u;
  let target_epoch = u_sc_dir.solar_meta.y & 0xffffu;
  let local_change_frame = u_sc_dir.solar_meta.z;
  let local_rad_sweep_frame = u_sc_dir.solar_meta.w;
  var last_frame = 0u;
  var high_res_last_used_u16 = 0u;
  var needs_global_update = false;
  var needs_local_update = false;
  if (state_slot < arrayLength(&s_page_state)) {
    let st = s_page_state[state_slot];
    last_frame = select(st.x, st.y, is_rad);
    high_res_last_used_u16 = (st.z >> 16u) & 0xffffu;
    let dir_epoch = st.w & 0xffffu;
    let rad_epoch = (st.w >> 16u) & 0xffffu;
    needs_global_update =
      (target_epoch != 0u) &&
      select(
        dir_epoch != target_epoch,
        (dir_epoch == target_epoch) && (rad_epoch != target_epoch),
        is_rad,
      );
    if (local_change_frame != 0u && sc_card_in_local_dirty(card)) {
      needs_local_update = select(
        st.x < local_change_frame,
        (st.x >= local_change_frame) && (local_rad_sweep_frame != 0u) && (st.y < local_rad_sweep_frame),
        is_rad,
      );
    }
  }
  let bucket = sc_compute_page_bucket(
    page,
    card,
    last_frame,
    high_res_last_used_u16,
    needs_global_update,
    needs_local_update,
    is_rad,
  );
  let tx = max(page.card_meta.w & 0xffffu, 1u);
  let ty = max(page.card_meta.w >> 16u, 1u);
  atomicAdd(&ctx.histogram[bucket], tx * ty);
}
