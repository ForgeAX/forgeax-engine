// Pass SC-4: BuildCardsUpdateListCS + SetCardPageIndexIndirectArgsCS (UE 5.9.0 LumenSceneDirectLighting).
// Admits pages within `max_update_bucket` (and residual `max_update_bucket_max_tiles`), records
// `s_page_state[slot * 2u]` frame/epoch metadata and advances per-page temporal indices in
// `s_page_state[slot * 2u + 1u]` (.x = DirectLightingTemporalIndex, .y = IndirectLightingTemporalIndex),
// appends `page_idx` to `s_update_pages`, and sets `sc_indirect_args[0]`.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(3) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(4) var<storage, read_write> s_page_state: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read_write> ctx: ScUpdateContext;
@group(0) @binding(6) var<storage, read_write> s_update_pages: array<u32>;
@group(0) @binding(7) var<storage, read_write> sc_indirect_args: array<atomic<u32>>;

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
  // Must match build-priority-hist.wgsl identically (UE 5.9.0 LumenSceneLighting.usf:153-173).
  let dist_m = f32(page.temporal.w) * 0.01;
  let dist_w = 1.0 / (1.0 + dist_m * 0.04);
  let front_facing = sc_card_front_facing(card);
  let in_frustum = sc_card_page_in_any_frustum(u_sc_dir, card, page);
  let vis_weight = select(select(0.5, 1.0, front_facing), 2.0, in_frustum);
  var speed = vis_weight * dist_w;
  if (high_res_last_used_u16 != 0u) {
    let cur_u16 = max(frame_idx & 0xffffu, 1u);
    let age_u16 = (cur_u16 - high_res_last_used_u16) & 0xffffu;
    if (age_u16 <= 2u) {
      speed = max(speed, 4.0);
    }
  }
  let light_dirty = needs_local_update || (!is_rad && (flags & SC_PAGE_FLAG_LIGHT_DIRTY) != 0u);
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
  let valid_state = state_slot < (arrayLength(&s_page_state) >> 1u);
  let meta_idx = state_slot * 2u;
  let temp_idx = meta_idx + 1u;
  let is_rad = u32(u_sc_dir.tuning.w + 0.5) != 0u;
  let target_epoch = u_sc_dir.solar_meta.y & 0xffffu;
  let local_change_frame = u_sc_dir.solar_meta.z;
  let local_rad_sweep_frame = u_sc_dir.solar_meta.w;
  let in_local_dirty = (local_change_frame != 0u) && sc_card_in_local_dirty(card);
  var last_frame = 0u;
  var high_res_last_used_u16 = 0u;
  var prev_dir_frame = 0u;
  var prev_rad_frame = 0u;
  var dir_epoch = 0u;
  var rad_epoch = 0u;
  var needs_global_update = false;
  var needs_local_update = false;
  if (valid_state) {
    let st = s_page_state[meta_idx];
    prev_dir_frame = st.x;
    prev_rad_frame = st.y;
    last_frame = select(st.x, st.y, is_rad);
    high_res_last_used_u16 = (st.z >> 16u) & 0xffffu;
    dir_epoch = st.w & 0xffffu;
    rad_epoch = (st.w >> 16u) & 0xffffu;
    needs_global_update =
      (target_epoch != 0u) &&
      select(
        dir_epoch != target_epoch,
        (dir_epoch == target_epoch) && (rad_epoch != target_epoch),
        is_rad,
      );
    if (in_local_dirty) {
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
  let max_bucket = ctx.max_update_bucket;
  if (bucket > max_bucket) {
    return;
  }
  let tx = max(page.card_meta.w & 0xffffu, 1u);
  let ty = max(page.card_meta.w >> 16u, 1u);
  let num_tiles = tx * ty;
  // Reserve whole pages before changing history (UE 5.9 LumenSceneLighting.usf).
  // A rejected page consumes its position in the monotonic reservation order.
  if (bucket == max_bucket) {
    let prev = atomicAdd(&ctx.bucket_tile_accum, num_tiles);
    if (prev + num_tiles > ctx.max_update_bucket_max_tiles) {
      return;
    }
  }
  let tile_base = atomicAdd(&ctx.reserved_tile_count, num_tiles);
  if (tile_base + num_tiles > min(u_sc_dir.params0.y, u_sc_dir.params0.z)) {
    return;
  }
  let dst = atomicAdd(&ctx.update_page_count, 1u);
  let cap = arrayLength(&s_update_pages);
  if (dst < cap) {
    s_update_pages[dst] = page_idx;
    if (valid_state) {
      let cur_frame = max(u_sc_dir.params0.x, 1u);
      let just_captured = (page.temporal.z & SC_PAGE_FLAG_JUST_CAPTURED) != 0u;
      let is_resampled = (page.temporal.z & SC_PAGE_FLAG_RESAMPLED) != 0u;
      if (is_rad) {
        let dir_is_fresh = (target_epoch == 0u) || (dir_epoch == target_epoch);
        let local_rad_reset =
          in_local_dirty &&
          (prev_dir_frame >= local_change_frame) &&
          (local_rad_sweep_frame != 0u) &&
          (prev_rad_frame < local_rad_sweep_frame);
        // UE 5.9.0 LumenSceneLighting.usf:783-863 & LumenRadiosity.usf:485-545:
        // Resampled mip reallocations & sparse hi-res upgrades preserve RadiosityNumFramesAccumulated
        // instead of resetting history to 1 (which would wipe converged resampled indirect lighting).
        let reset_hist =
          (just_captured && !is_resampled) ||
          (prev_rad_frame == 0u && !is_resampled) ||
          (target_epoch != 0u && rad_epoch != target_epoch && dir_is_fresh) ||
          local_rad_reset;
        s_page_state[meta_idx].y = cur_frame;
        let prev_z = s_page_state[meta_idx].z;
        let prev_hist = prev_z & 0xffffu;
        let seeded_hist = select(min(prev_hist + 1u, 1024u), 5u, is_resampled && prev_hist == 0u);
        let next_hist = select(seeded_hist, 1u, reset_hist);
        s_page_state[meta_idx].z = (prev_z & 0xffff0000u) | next_hist;
        if (dir_is_fresh) {
          let prev_w = s_page_state[meta_idx].w;
          s_page_state[meta_idx].w = (prev_w & 0xffffu) | (target_epoch << 16u);
        }
        let prev_ind_temporal = s_page_state[temp_idx].y;
        s_page_state[temp_idx].y = select(prev_ind_temporal + 1u, 0u, just_captured);
      } else {
        s_page_state[meta_idx].x = cur_frame;
        let prev_rad_hi = select(
          s_page_state[meta_idx].w & 0xffff0000u,
          0u,
          just_captured && !is_resampled,
        );
        s_page_state[meta_idx].w = prev_rad_hi | target_epoch;
        let prev_dir_temporal = s_page_state[temp_idx].x;
        s_page_state[temp_idx].x = select(prev_dir_temporal + 1u, 0u, just_captured);
      }
    }
    atomicMax(&sc_indirect_args[0], dst + 1u);
  }
}
