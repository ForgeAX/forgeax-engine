// Pass SC-11: LumenCardCombineLightingCS (UE 5.8.1 LumenSceneLighting).
// 1 8x8 workgroup per `ScCardTile` (`dispatchIndirect` at byte offset 16).
// Combines pre-exposed `t_sc_direct`, `t_sc_indirect`, `t_sc_albedo` (`A_lin = A_enc^2`),
// and `t_sc_emissive`:
//   L_final = max(MakeFinite((E_direct + E_indirect) * (A_lin / PI) + L_emissive), 0)
// Shared by both Direct Lighting (Phase 2) and Card Radiosity (Phase 3).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(2) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(3) var t_sc_albedo: texture_2d<f32>;
@group(0) @binding(4) var t_sc_emissive: texture_2d<f32>;
@group(0) @binding(5) var t_sc_direct: texture_2d<f32>;
@group(0) @binding(6) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(7) var out_sc_final: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles)) {
    return;
  }
  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let phys_coord = vec2<i32>(i32((ptx << 3u) + lid.x), i32((pty << 3u) + lid.y));
  let dims = textureDimensions(t_sc_depth, 0);
  if (phys_coord.x >= i32(dims.x) || phys_coord.y >= i32(dims.y)) {
    return;
  }

  let d = textureLoad(t_sc_depth, phys_coord, 0).r;
  if (d >= SC_DEPTH_INVALID) {
    textureStore(out_sc_final, phys_coord, vec4<f32>(0.0));
    return;
  }

  let enc_alb = textureLoad(t_sc_albedo, phys_coord, 0).rgb;
  let lin_alb = enc_alb * enc_alb;
  let e_direct = textureLoad(t_sc_direct, phys_coord, 0).rgb;
  let e_indirect = textureLoad(t_sc_indirect, phys_coord, 0).rgb;
  let emissive = textureLoad(t_sc_emissive, phys_coord, 0).rgb;

  let _unused = u_sc_dir.params0.x;
  let combined = (e_direct + e_indirect) * (lin_alb * (1.0 / SC_PI)) + emissive;
  let safe_final = max(sc_make_finite3(combined), vec3<f32>(0.0));
  textureStore(out_sc_final, phys_coord, vec4<f32>(safe_final, 1.0 + f32(_unused & 0u)));
}
