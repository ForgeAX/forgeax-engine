
fn eval_tier1_slot_uv(
  rec_idx: u32,
  uvs: array<vec2<f32>, 8>,
  frame_time: f32,
  parallax_delta: vec2<f32>,
  parallax_ch: u32,
) -> vec2<f32> {
  let base_i = 10u + rec_idx * 3u;
  let rec0 = u_mat.extra[base_i];
  let rec1 = u_mat.extra[base_i + 1u];
  let rec2 = u_mat.extra[base_i + 2u];
  let ch = min(u32(max(rec1.x, 0.0) + 0.5), 7u);
  let uv01 = select(uvs[0], uvs[1], (ch & 1u) != 0u);
  let uv23 = select(uvs[2], uvs[3], (ch & 1u) != 0u);
  let uv45 = select(uvs[4], uvs[5], (ch & 1u) != 0u);
  let uv67 = select(uvs[6], uvs[7], (ch & 1u) != 0u);
  let uv03 = select(uv01, uv23, (ch & 2u) != 0u);
  let uv47 = select(uv45, uv67, (ch & 2u) != 0u);
  let eff_px = select(vec2<f32>(0.0), parallax_delta, ch == parallax_ch);
  let raw_uv = select(uv03, uv47, (ch & 4u) != 0u) + eff_px;
  let transformed = (materialUvLinear(raw_uv, rec0, rec2) + materialUvOffset(rec0, rec2, frame_time)) * rec1.zw;
  return select(transformed, vec2<f32>(transformed.x, 1.0 - transformed.y), rec1.y > 0.5);
}
__FX_TPL_0__