// &
// 8x8 Reflection Tile Classification & Indirect Dispatch Argument Builder:
//   - cs_init_indirect: zeros all 4 tile indirect dispatch arg buffers + refl_ctrl[0..3]
//   - cs_classify_tiles: classifies 8x8 full-res tiles into activeTiles vs clearTiles + s_tile_mask
//   - cs_classify_trace_tiles_2x2: builds 16x16 full-res (= 8x8 half-res) tracing tile lists from s_tile_mask

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(4) var t_shading_aux: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> s_active_tile_args: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_active_tiles: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_clear_tile_args: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> s_clear_tiles: array<u32>;
@group(0) @binding(9) var<storage, read_write> s_tile_mask: array<u32>;
@group(0) @binding(10) var<storage, read_write> s_trace_tile_args: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read_write> s_trace_tiles: array<u32>;
@group(0) @binding(12) var<storage, read_write> s_clear_trace_tile_args: array<atomic<u32>>;
@group(0) @binding(13) var<storage, read_write> s_clear_trace_tiles: array<u32>;
@group(0) @binding(14) var<storage, read_write> refl_ctrl: array<atomic<u32>>;

fn refl_pack_tile_coord(tile_xy: vec2<u32>) -> u32 {
  return (tile_xy.x & 0xffffu) | ((tile_xy.y & 0xffffu) << 16u);
}

@compute @workgroup_size(1, 1, 1)
fn cs_init_indirect() {
  atomicStore(&s_active_tile_args[0], 0u);
  atomicStore(&s_active_tile_args[1], 1u);
  atomicStore(&s_active_tile_args[2], 1u);
  atomicStore(&s_active_tile_args[3], 0u);

  atomicStore(&s_clear_tile_args[0], 0u);
  atomicStore(&s_clear_tile_args[1], 1u);
  atomicStore(&s_clear_tile_args[2], 1u);
  atomicStore(&s_clear_tile_args[3], 0u);

  atomicStore(&s_trace_tile_args[0], 0u);
  atomicStore(&s_trace_tile_args[1], 1u);
  atomicStore(&s_trace_tile_args[2], 1u);
  atomicStore(&s_trace_tile_args[3], 0u);

  atomicStore(&s_clear_trace_tile_args[0], 0u);
  atomicStore(&s_clear_trace_tile_args[1], 1u);
  atomicStore(&s_clear_trace_tile_args[2], 1u);
  atomicStore(&s_clear_trace_tile_args[3], 0u);

  atomicStore(&refl_ctrl[0], 0u);
  atomicStore(&refl_ctrl[1], 0u);
  atomicStore(&refl_ctrl[2], 0u);
  atomicStore(&refl_ctrl[3], 0u);
}

var<workgroup> wg_tile_active: atomic<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_classify_tiles(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_tile_active, 0u);
  }
  workgroupBarrier();

  let rw = i32(max(u_dynamic_gi.screen_frame.x, 1.0) + 0.5);
  let rh = i32(max(u_dynamic_gi.screen_frame.y, 1.0) + 0.5);
  let tiles_x = u32((rw + 7) / 8);
  let tiles_y = u32((rh + 7) / 8);
  if (wid.x >= tiles_x || wid.y >= tiles_y) {
    return;
  }

  let refl_enabled = u_dynamic_gi.refl_params.z > 0.5 && u_dynamic_gi.gi_params.z > 0.5;
  let p = vec2<i32>(wid.xy) * 8 + vec2<i32>(lid.xy);
  if (refl_enabled && p.x < rw && p.y < rh) {
    let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(f32(rw), f32(rh)), vec2<f32>(1.0));
    let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
    let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let depth = textureLoad(t_depth, dp, 0);
    if (depth > 0.0) {
      let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
      let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let raw_n4 = textureLoad(t_normal, np, 0);
      if (dot(raw_n4.xyz, raw_n4.xyz) >= 1e-4) {
        let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
        let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
        var roughness = clamp(raw_n4.w, 0.04, 1.0);
        var is_foliage = false;
        if (has_mr) {
          let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
          roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
          let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
          is_foliage = shading_model == DYNAMIC_GI_SM_TWO_SIDED_FOLIAGE;
          if (shading_model == DYNAMIC_GI_SM_CLEAR_COAT) {
            let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
            if (aux_dims.x > 1 || aux_dims.y > 1) {
              let aux_p = clamp(vec2<i32>(uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
              let aux = textureLoad(t_shading_aux, aux_p, 0);
              if (aux.x > 0.001) {
                roughness = clamp(aux.y, 0.04, 1.0);
              }
            }
          }
        }
        let base_max_rough = max(u_dynamic_gi.refl_params.y, 0.08);
        let refl_max_rough_foliage = select(
          min(base_max_rough, max(u_dynamic_gi.refl_extra.z, 0.0)),
          base_max_rough,
          u_dynamic_gi.refl_extra.x < 0.5 && u_dynamic_gi.refl_extra.z <= 0.0,
        );
        let max_rough = select(base_max_rough, refl_max_rough_foliage, is_foliage);
        if (roughness < max_rough) {
          atomicOr(&wg_tile_active, 1u);
        }
      }
    }
  }
  workgroupBarrier();

  if (flat == 0u) {
    let is_active = atomicLoad(&wg_tile_active) != 0u;
    let mask_idx = wid.y * tiles_x + wid.x;
    if (mask_idx < arrayLength(&s_tile_mask)) {
      s_tile_mask[mask_idx] = select(0u, 1u, is_active);
    }
    let packed = refl_pack_tile_coord(wid.xy);
    if (is_active) {
      let slot = atomicAdd(&s_active_tile_args[0], 1u);
      _ = atomicAdd(&s_active_tile_args[3], 1u);
      if (slot < arrayLength(&s_active_tiles)) {
        s_active_tiles[slot] = packed;
      }
    } else {
      let slot = atomicAdd(&s_clear_tile_args[0], 1u);
      _ = atomicAdd(&s_clear_tile_args[3], 1u);
      if (slot < arrayLength(&s_clear_tiles)) {
        s_clear_tiles[slot] = packed;
      }
    }
  }
}

var<workgroup> wg_tr_act_cnt: atomic<u32>;
var<workgroup> wg_tr_clr_cnt: atomic<u32>;
var<workgroup> wg_tr_act_base: u32;
var<workgroup> wg_tr_clr_base: u32;
var<workgroup> wg_tr_act_tiles: array<u32, 64>;
var<workgroup> wg_tr_clr_tiles: array<u32, 64>;

@compute @workgroup_size(8, 8, 1)
fn cs_classify_trace_tiles_2x2(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_tr_act_cnt, 0u);
    atomicStore(&wg_tr_clr_cnt, 0u);
    wg_tr_act_base = 0u;
    wg_tr_clr_base = 0u;
  }
  workgroupBarrier();

  let rw = u32(max(u_dynamic_gi.screen_frame.x, 1.0) + 0.5);
  let rh = u32(max(u_dynamic_gi.screen_frame.y, 1.0) + 0.5);
  let res_tiles_x = (rw + 7u) / 8u;
  let res_tiles_y = (rh + 7u) / 8u;
  let trace_tiles_x = (res_tiles_x + 1u) / 2u;
  let trace_tiles_y = (res_tiles_y + 1u) / 2u;
  let tt = gid.xy;

  if (tt.x < trace_tiles_x && tt.y < trace_tiles_y) {
    var used = false;
    let mask_len = arrayLength(&s_tile_mask);
    for (var dy = 0u; dy < 2u; dy = dy + 1u) {
      let ry = tt.y * 2u + dy;
      if (ry >= res_tiles_y) {
        continue;
      }
      for (var dx = 0u; dx < 2u; dx = dx + 1u) {
        let rx = tt.x * 2u + dx;
        if (rx >= res_tiles_x) {
          continue;
        }
        let idx = ry * res_tiles_x + rx;
        if (idx < mask_len && s_tile_mask[idx] != 0u) {
          used = true;
        }
      }
    }
    let packed = refl_pack_tile_coord(tt);
    if (used) {
      let li = atomicAdd(&wg_tr_act_cnt, 1u);
      wg_tr_act_tiles[li] = packed;
    } else {
      let li = atomicAdd(&wg_tr_clr_cnt, 1u);
      wg_tr_clr_tiles[li] = packed;
    }
  }
  workgroupBarrier();

  let act_total = atomicLoad(&wg_tr_act_cnt);
  let clr_total = atomicLoad(&wg_tr_clr_cnt);
  if (flat == 0u) {
    if (act_total > 0u) {
      wg_tr_act_base = atomicAdd(&s_trace_tile_args[0], act_total);
      _ = atomicAdd(&s_trace_tile_args[3], act_total);
    }
    if (clr_total > 0u) {
      wg_tr_clr_base = atomicAdd(&s_clear_trace_tile_args[0], clr_total);
      _ = atomicAdd(&s_clear_trace_tile_args[3], clr_total);
    }
  }
  workgroupBarrier();

  if (flat < act_total) {
    let dst = wg_tr_act_base + flat;
    if (dst < arrayLength(&s_trace_tiles)) {
      s_trace_tiles[dst] = wg_tr_act_tiles[flat];
    }
  }
  if (flat < clr_total) {
    let dst = wg_tr_clr_base + flat;
    if (dst < arrayLength(&s_clear_trace_tiles)) {
      s_clear_trace_tiles[dst] = wg_tr_clr_tiles[flat];
    }
  }
}

// Lightweight secondary-surface (SLW / Front-Layer) 8x8 tile classifier reading only
// secondary depth (binding 1) + packed world normal/roughness (binding 2).
@compute @workgroup_size(8, 8, 1)
fn cs_classify_secondary_tiles(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_tile_active, 0u);
  }
  workgroupBarrier();

  let rw = i32(max(u_dynamic_gi.screen_frame.x, 1.0) + 0.5);
  let rh = i32(max(u_dynamic_gi.screen_frame.y, 1.0) + 0.5);
  let tiles_x = u32((rw + 7) / 8);
  let tiles_y = u32((rh + 7) / 8);
  if (wid.x >= tiles_x || wid.y >= tiles_y) {
    return;
  }

  let refl_enabled = u_dynamic_gi.refl_params.z > 0.5 && u_dynamic_gi.gi_params.z > 0.5;
  let p = vec2<i32>(wid.xy) * 8 + vec2<i32>(lid.xy);
  if (refl_enabled && p.x < rw && p.y < rh) {
    let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(f32(rw), f32(rh)), vec2<f32>(1.0));
    let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
    let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let depth = textureLoad(t_depth, dp, 0);
    if (depth > 0.0) {
      let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
      let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let raw_n4 = textureLoad(t_normal, np, 0);
      if (dot(raw_n4.xyz, raw_n4.xyz) >= 1e-4) {
        let roughness = clamp(raw_n4.w, 0.04, 1.0);
        let max_rough = max(u_dynamic_gi.refl_params.y, 0.08);
        if (roughness < max_rough) {
          atomicOr(&wg_tile_active, 1u);
        }
      }
    }
  }
  workgroupBarrier();

  if (flat == 0u) {
    let is_active = atomicLoad(&wg_tile_active) != 0u;
    let mask_idx = wid.y * tiles_x + wid.x;
    if (mask_idx < arrayLength(&s_tile_mask)) {
      s_tile_mask[mask_idx] = select(0u, 1u, is_active);
    }
    let packed = refl_pack_tile_coord(wid.xy);
    if (is_active) {
      let slot = atomicAdd(&s_active_tile_args[0], 1u);
      _ = atomicAdd(&s_active_tile_args[3], 1u);
      if (slot < arrayLength(&s_active_tiles)) {
        s_active_tiles[slot] = packed;
      }
    } else {
      let slot = atomicAdd(&s_clear_tile_args[0], 1u);
      _ = atomicAdd(&s_clear_tile_args[3], 1u);
      if (slot < arrayLength(&s_clear_tiles)) {
        s_clear_tiles[slot] = packed;
      }
    }
  }
}
