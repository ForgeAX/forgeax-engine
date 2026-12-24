// Pure 3D Card-Reconstructed Scene Compaction CS (`surface-cache-cards-3d`).
// Scans every allocated Surface Cache Card Page directly from `s_card_pages` (completely detached
// from scene mesh triangles / TLAS), frustum- and backface-culls valid captured card texels,
// and appends compact `(page_idx, tx, ty)` entries into `s_vis_texels` + `s_draw_args` for
// `drawIndirect` rendering in `007.wgsl`.

struct ScCards3dUniforms {
  view_proj: mat4x4<f32>,
  // xyz = camera world pos, w = exposure
  cam_pos_exp: vec4<f32>,
  // x = width, y = height, z = 0, w = 0
  params: vec4<f32>,
};

__FX_RTPL_SC_DIRECT_COMMON__

// Keep `s_draw_args` at binding 0 so `cs_clear` binds only slot 0 cleanly under auto-layout.
@group(0) @binding(0) var<storage, read_write> s_draw_args: array<atomic<u32>, 4>;
@group(0) @binding(1) var<uniform> u_c3d: ScCards3dUniforms;
@group(0) @binding(2) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(3) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(4) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(5) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(6) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> s_vis_texels: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_clear() {
  atomicStore(&s_draw_args[0], 6u);
  atomicStore(&s_draw_args[1], 0u);
  atomicStore(&s_draw_args[2], 0u);
  atomicStore(&s_draw_args[3], 0u);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let tx = wid.x * 8u + lid.x;
  let ty = wid.y * 8u + lid.y;
  let pages_count = min(u_sc.counts.z, arrayLength(&s_card_pages));
  let cards_count = min(u_sc.counts.y, arrayLength(&s_cards));
  let max_texels = arrayLength(&s_vis_texels);
  let atlas_dims = vec2<i32>(textureDimensions(t_sc_depth, 0));

  for (var page_idx = wid.z; page_idx < pages_count; page_idx = page_idx + 64u) {
    let page = s_card_pages[page_idx];
    let pw = page.card_meta.z & 0xffffu;
    let ph = page.card_meta.z >> 16u;
    let card_idx = page.card_meta.x;
    if (
      tx >= pw ||
      ty >= ph ||
      card_idx >= cards_count ||
      (page.temporal.z & SC_PAGE_FLAG_UNCAPTURED) != 0u
    ) {
      continue;
    }

    let phys_x = page.temporal.y & 0xffffu;
    let phys_y = page.temporal.y >> 16u;
    let phys_px = vec2<i32>(i32(phys_x + tx), i32(phys_y + ty));
    if (phys_px.x >= atlas_dims.x || phys_px.y >= atlas_dims.y) {
      continue;
    }

    let d = textureLoad(t_sc_depth, phys_px, 0).r;
    if (d >= SC_DEPTH_INVALID) {
      continue;
    }

    let card = s_cards[card_idx];
    let wp = sc_reconstruct_world_pos(card, page, vec2<f32>(f32(tx), f32(ty)), d);
    let clip = u_c3d.view_proj * vec4<f32>(wp, 1.0);
    if (clip.w <= 0.02 || abs(clip.x) > clip.w * 1.25 || abs(clip.y) > clip.w * 1.25) {
      continue;
    }

    let raw_n = textureLoad(t_sc_normal, phys_px, 0).rg;
    let wn = sc_decode_card_normal_world(card, raw_n);
    let to_cam = u_c3d.cam_pos_exp.xyz - wp;
    let cam_dist = length(to_cam);
    if (cam_dist > 1e-4 && dot(wn, to_cam) < -0.15 * cam_dist) {
      continue;
    }

    if (atomicLoad(&s_draw_args[1]) >= max_texels) {
      continue;
    }
    let slot = atomicAdd(&s_draw_args[1], 1u);
    if (slot < max_texels) {
      s_vis_texels[slot] = (page_idx << 14u) | ((ty & 0x7fu) << 7u) | (tx & 0x7fu);
    }
  }
}
