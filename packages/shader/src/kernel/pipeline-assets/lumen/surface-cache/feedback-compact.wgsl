// UE 5.9.0 GPUFeedbackCompaction.usf + LumenSceneLighting RWCardPageHighResLastUsed stamping.
// 3-stage open-addressed linear-probing hash table (HashTableSize = 2048, UniqueElements = 1024,
// MaxLinearProbingSteps = 32) matching FLumenSurfaceCacheFeedback exactly:
//   - s_fb_raw:       [0]=raw_count, [1]=reserved, [2+2*i]=PackedA, [3+2*i]=PackedB
//   - s_fb_hash:      [0..2048)=keys, [2048..4096)=elem_idx, [4096..6144)=counts
//   - s_fb_compacted: [0]=vec2(compacted_count, raw_count), [1..=1024]=vec2(PackedA, PackedB | (hits<<16))
//   - s_page_state:   upper 16 bits of .z stamped with current sc_frame_u16 for UE 5.9 UpdateSpeed=4.0 boost.

__FX_TPL_0__

const FB_UNIQUE_ELEMENTS: u32 = 1024u;
const FB_HASH_SIZE: u32 = 2048u;
const FB_HASH_MASK: u32 = 2047u;
const FB_MAX_PROBE_STEPS: u32 = 32u;

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(2) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(3) var<storage, read_write> s_page_state: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_fb_raw: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> s_fb_hash: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_fb_compacted: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read> s_page_table: array<vec2<u32>>;

fn fb_murmur_mix(h_in: u32) -> u32 {
  var h = h_in;
  h = h ^ (h >> 16u);
  h = h * 0x85ebca6bu;
  h = h ^ (h >> 13u);
  h = h * 0xc2b2ae35u;
  h = h ^ (h >> 16u);
  return h;
}

fn fb_murmur_add(h1_in: u32, elem_in: u32) -> u32 {
  var e = elem_in * 0xcc9e2d51u;
  e = (e << 15u) | (e >> 17u);
  e = e * 0x1b873593u;
  var h1 = h1_in ^ e;
  h1 = (h1 << 13u) | (h1 >> 19u);
  return h1 * 5u + 0xe6546b64u;
}

@compute @workgroup_size(64, 1, 1)
fn cs_clear_feedback_hash(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx == 0u) {
    atomicStore(&s_fb_compacted[0], 0u);
    atomicStore(&s_fb_compacted[1], 0u);
  }
  if (idx < FB_HASH_SIZE) {
    atomicStore(&s_fb_hash[idx], 0u);
    atomicStore(&s_fb_hash[FB_HASH_SIZE + idx], 0u);
    atomicStore(&s_fb_hash[FB_HASH_SIZE * 2u + idx], 0u);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_build_feedback_hash(@builtin(global_invocation_id) gid: vec3<u32>) {
  let raw_cap = (arrayLength(&s_fb_raw) - 2u) >> 1u;
  let raw_count = min(atomicLoad(&s_fb_raw[0]), raw_cap);
  if (raw_count == 0u) {
    return;
  }
  // Stride across all raw elements (64 groups x 64 threads = 4096 threads) without needing indirect args.
  for (var i = gid.x; i < raw_count; i = i + 4096u) {
    let packed_a = atomicLoad(&s_fb_raw[2u + i * 2u]);
    let packed_b = atomicLoad(&s_fb_raw[3u + i * 2u]);
    // Ensure key != 0 (0 marks empty bucket in UE GPUFeedbackCompaction.usf).
    var key = fb_murmur_add(fb_murmur_mix(packed_a), packed_b);
    if (key == 0u) {
      key = 1u;
    }
    var h = key & FB_HASH_MASK;
    for (var step = 0u; step < FB_MAX_PROBE_STEPS; step = step + 1u) {
      let cas = atomicCompareExchangeWeak(&s_fb_hash[h], 0u, key);
      if (cas.exchanged) {
        atomicStore(&s_fb_hash[FB_HASH_SIZE + h], i);
        atomicAdd(&s_fb_hash[FB_HASH_SIZE * 2u + h], 1u);
        break;
      }
      if (cas.old_value == key) {
        atomicAdd(&s_fb_hash[FB_HASH_SIZE * 2u + h], 1u);
        break;
      }
      h = (h + 1u) & FB_HASH_MASK;
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_compact_feedback_hash(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx == 0u) {
    let raw_cap = (arrayLength(&s_fb_raw) - 2u) >> 1u;
    let raw_count = min(atomicLoad(&s_fb_raw[0]), raw_cap);
    atomicStore(&s_fb_compacted[1], raw_count);
  }
  if (idx >= FB_HASH_SIZE) {
    return;
  }
  let count = atomicLoad(&s_fb_hash[FB_HASH_SIZE * 2u + idx]);
  if (count == 0u) {
    return;
  }
  let elem_idx = atomicLoad(&s_fb_hash[FB_HASH_SIZE + idx]);
  let packed_a = atomicLoad(&s_fb_raw[2u + elem_idx * 2u]);
  let packed_b = atomicLoad(&s_fb_raw[3u + elem_idx * 2u]);

  // Write compacted unique entry (UE 5.9.0 GPUFeedbackCompaction.usf: slot 0 = header, 1..=1024 = entries).
  let dst = atomicAdd(&s_fb_compacted[0], 1u);
  if (dst < FB_UNIQUE_ELEMENTS) {
    let hits_u16 = min(count, 0xffffu);
    let out_b = (packed_b & 0xffffu) | (hits_u16 << 16u);
    let word_off = (dst + 1u) * 2u;
    atomicStore(&s_fb_compacted[word_off], packed_a);
    atomicStore(&s_fb_compacted[word_off + 1u], out_b);
  }

  // Stamp GPU high-res last-used frame in s_page_state[slot].z bits [31:16]
  // (UE 5.9.0 LumenSurfaceCacheSampling.ush:121,150-163,557 + LumenSceneLighting.usf:163-173):
  // compute the requested multi-page grid at `desired_res` with `res_level_xy_bias`, map
  // `(local_px, local_py)` cleanly onto the resident hi-res or locked page table, and resolve
  // `CardPageIndex = s_page_table[pt_idx].y` before indexing `s_card_pages`.
  let card_idx = packed_a & 0xffffffu;
  let desired_res = clamp((packed_a >> 24u) & 0xffu, 3u, 11u);
  let local_px = packed_b & 0xffu;
  let local_py = (packed_b >> 8u) & 0xffu;
  if (card_idx < arrayLength(&s_cards)) {
    let card = s_cards[card_idx];
    let bias_x = card.page_meta.z & 0xffu;
    let bias_y = (card.page_meta.z >> 8u) & 0xffu;
    let des_rx = clamp(select(0u, desired_res - bias_x, desired_res > bias_x), 3u, 11u);
    let des_ry = clamp(select(0u, desired_res - bias_y, desired_res > bias_y), 3u, 11u);
    let des_px = select(1u, 1u << (des_rx - 7u), des_rx > 7u);
    let des_py = select(1u, 1u << (des_ry - 7u), des_ry > 7u);
    let fb_px = min(local_px, des_px - 1u);
    let fb_py = min(local_py, des_py - 1u);

    let packed_meta = bitcast<u32>(card.mc_origin_axes.w);
    let hires_px = (packed_meta >> 9u) & 0x3fu;
    let hires_py = (packed_meta >> 26u) & 0x3fu;
    let hires_pt_off = card.page_meta.w;
    var pt_idx = 0xffffffffu;
    if (hires_px > 0u && hires_py > 0u && hires_pt_off != 0xffffffffu) {
      let mapped_hx = min((fb_px * hires_px) / des_px, hires_px - 1u);
      let mapped_hy = min((fb_py * hires_py) / des_py, hires_py - 1u);
      pt_idx = hires_pt_off + mapped_hy * hires_px + mapped_hx;
    } else {
      let pages_x = card.page_meta.x & 0xffffu;
      let pages_y = (card.page_meta.x >> 16u) & 0xffffu;
      if (pages_x > 0u && pages_y > 0u) {
        let mapped_lx = min((fb_px * pages_x) / des_px, pages_x - 1u);
        let mapped_ly = min((fb_py * pages_y) / des_py, pages_y - 1u);
        pt_idx = card.page_meta.y + mapped_ly * pages_x + mapped_lx;
      }
    }
    if (pt_idx < arrayLength(&s_page_table)) {
      let pt = s_page_table[pt_idx];
      let res_lvl_x = (pt.x >> 24u) & 0xfu;
      let card_page_idx = pt.y;
      if (res_lvl_x >= 3u && card_page_idx < arrayLength(&s_card_pages)) {
        let page = s_card_pages[card_page_idx];
        let state_slot = page.temporal.x;
        if (state_slot < (arrayLength(&s_page_state) >> 3u)) {
          let z_word_idx = (state_slot * 2u) * 4u + 2u;
          let frame_u16 = max(u_sc_dir.params0.x & 0xffffu, 1u);
          var old_z = atomicLoad(&s_page_state[z_word_idx]);
          loop {
            let next_z = (old_z & 0xffffu) | (frame_u16 << 16u);
            if (next_z == old_z) {
              break;
            }
            let res = atomicCompareExchangeWeak(&s_page_state[z_word_idx], old_z, next_z);
            if (res.exchanged) {
              break;
            }
            old_z = res.old_value;
          }
        }
      }
    }
  }
}
