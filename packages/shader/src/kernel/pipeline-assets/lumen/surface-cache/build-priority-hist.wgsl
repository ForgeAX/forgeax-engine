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

fn sc_compute_page_bucket(page: GpuCardPageData, card: GpuCardData, last_frame: u32) -> u32 {
  let flags = page.temporal.z;
  let frame_idx = max(u_sc_dir.params0.x, 1u);
  let is_new = ((flags & SC_PAGE_FLAG_JUST_CAPTURED) != 0u) || (last_frame == 0u);
  let frames_since = select(
    max(frame_idx - min(last_frame, frame_idx), 1u),
    2048u,
    is_new,
  );
  var speed = select(1.0, 2.0, sc_card_in_frustum(card));
  if ((flags & SC_PAGE_FLAG_LIGHT_DIRTY) != 0u) {
    speed *= 8.0;
  }
  let score = max(4.0 * f32(frames_since) * speed, 1.0);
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
  let state_slot = page.temporal.x;
  let is_rad = u32(u_sc_dir.tuning.w + 0.5) != 0u;
  var last_frame = 0u;
  if (state_slot < arrayLength(&s_page_state)) {
    let st = s_page_state[state_slot];
    last_frame = select(st.x, st.y, is_rad);
  }
  let bucket = sc_compute_page_bucket(page, s_cards[card_idx], last_frame);
  let tx = max(page.card_meta.w & 0xffffu, 1u);
  let ty = max(page.card_meta.w >> 16u, 1u);
  atomicAdd(&ctx.histogram[bucket], tx * ty);
}
