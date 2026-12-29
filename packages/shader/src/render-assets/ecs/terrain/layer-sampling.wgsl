
struct TerrainLayerSample {
  color: vec4<f32>,
  normalHeight: vec4<f32>,
  orm: vec3<f32>,
  emission: vec3<f32>,
};

struct TerrainResolvedSample {
  color: vec4<f32>,
  worldNormal: vec3<f32>,
  height: f32,
  orm: vec3<f32>,
  emission: vec3<f32>,
};

struct TerrainMacroSample {
  color: vec3<f32>,
  worldNormal: vec3<f32>,
};

fn _trn_layer(index: i32, uv: vec2<f32>, ddx: vec2<f32>, ddy: vec2<f32>) -> TerrainLayerSample {
  let layer = max(0, index + 1);
  return TerrainLayerSample(
    textureSampleGrad(terrainColorLayers, terrainLayerSampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainNormalHeightLayers, terrainLayerSampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainOrmLayers, terrainLayerSampler, uv, layer, ddx, ddy).xyz,
    textureSampleGrad(terrainEmissionLayers, terrainLayerSampler, uv, layer, ddx, ddy).xyz,
  );
}

fn _trn_layer_macro_tap(
  index: i32,
  uv: vec2<f32>,
  ddx: vec2<f32>,
  ddy: vec2<f32>,
) -> array<vec4<f32>, 2> {
  let layer = max(0, index + 1);
  return array<vec4<f32>, 2>(
    textureSampleGrad(terrainColorLayers, terrainLayerSampler, uv, layer, ddx, ddy),
    textureSampleGrad(terrainNormalHeightLayers, terrainLayerSampler, uv, layer, ddx, ddy),
  );
}

fn _trn_planar_world_normal(nt_raw: vec3<f32>, gn: vec3<f32>, t: vec3<f32>, b: vec3<f32>) -> vec3<f32> {
  let nt = select(vec3<f32>(0.0, 0.0, 1.0), normalize(nt_raw), dot(nt_raw, nt_raw) > 1e-8);
  return normalize(t * nt.x + b * nt.y + gn * nt.z);
}

// Whiteout triplanar normal mapping aligned with ForgeAX Standard PBR / createTerrainGrids
// (+nt.y points along +dP/dv; side planes use v = -local_pos.y so textures stand upright).
fn _trn_sample_at_freq(
  index: i32,
  local_pos: vec3<f32>,
  dpx: vec3<f32>,
  dpy: vec3<f32>,
  freq: f32,
  tri_sharp: f32,
  gn: vec3<f32>,
  t: vec3<f32>,
  b: vec3<f32>,
) -> TerrainResolvedSample {
  if (tri_sharp <= 0.0) {
    let s = _trn_layer(index, local_pos.xz * freq, dpx.xz * freq, dpy.xz * freq);
    return TerrainResolvedSample(
      s.color,
      _trn_planar_world_normal(s.normalHeight.xyz, gn, t, b),
      s.normalHeight.w,
      s.orm,
      s.emission,
    );
  }
  let tw_raw = pow(max(abs(gn), vec3<f32>(1e-5)), vec3<f32>(tri_sharp));
  let tw = tw_raw / max(tw_raw.x + tw_raw.y + tw_raw.z, 1e-5);
  var col = vec4<f32>(0.0);
  var wn = vec3<f32>(0.0);
  var h = 0.0;
  var orm = vec3<f32>(0.0);
  var em = vec3<f32>(0.0);
  var wsum = 0.0;
  if (tw.x > 0.005) {
    let uvx = vec2<f32>(local_pos.z, -local_pos.y) * freq;
    let dux = vec2<f32>(dpx.z, -dpx.y) * freq;
    let dvx = vec2<f32>(dpy.z, -dpy.y) * freq;
    let sx = _trn_layer(index, uvx, dux, dvx);
    let ntx = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sx.normalHeight.xyz), dot(sx.normalHeight.xyz, sx.normalHeight.xyz) > 1e-8);
    let wnx = vec3<f32>(abs(ntx.z) * gn.x, -ntx.y + gn.y, ntx.x + gn.z);
    col = col + sx.color * tw.x;
    wn = wn + wnx * tw.x;
    h = h + sx.normalHeight.w * tw.x;
    orm = orm + sx.orm * tw.x;
    em = em + sx.emission * tw.x;
    wsum = wsum + tw.x;
  }
  if (tw.y > 0.005) {
    let sy = _trn_layer(index, local_pos.xz * freq, dpx.xz * freq, dpy.xz * freq);
    let nty = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sy.normalHeight.xyz), dot(sy.normalHeight.xyz, sy.normalHeight.xyz) > 1e-8);
    let wny = vec3<f32>(nty.x + gn.x, abs(nty.z) * gn.y, nty.y + gn.z);
    col = col + sy.color * tw.y;
    wn = wn + wny * tw.y;
    h = h + sy.normalHeight.w * tw.y;
    orm = orm + sy.orm * tw.y;
    em = em + sy.emission * tw.y;
    wsum = wsum + tw.y;
  }
  if (tw.z > 0.005) {
    let uvz = vec2<f32>(local_pos.x, -local_pos.y) * freq;
    let duz = vec2<f32>(dpx.x, -dpx.y) * freq;
    let dvz = vec2<f32>(dpy.x, -dpy.y) * freq;
    let sz = _trn_layer(index, uvz, duz, dvz);
    let ntz = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sz.normalHeight.xyz), dot(sz.normalHeight.xyz, sz.normalHeight.xyz) > 1e-8);
    let wnz = vec3<f32>(ntz.x + gn.x, -ntz.y + gn.y, abs(ntz.z) * gn.z);
    col = col + sz.color * tw.z;
    wn = wn + wnz * tw.z;
    h = h + sz.normalHeight.w * tw.z;
    orm = orm + sz.orm * tw.z;
    em = em + sz.emission * tw.z;
    wsum = wsum + tw.z;
  }
  let inv = 1.0 / max(wsum, 1e-5);
  return TerrainResolvedSample(
    col * inv,
    select(gn, normalize(wn), dot(wn, wn) > 1e-8),
    h * inv,
    orm * inv,
    em * inv,
  );
}

// Orthonormal UV rotation for macro anti-tiling + exact inverse rotation for tangent-space normals.
fn _trn_rot_uv_37(v: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(v.x * 0.7986355 - v.y * 0.6018150, v.x * 0.6018150 + v.y * 0.7986355);
}

fn _trn_unrot_nxy_37(v: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(v.x * 0.7986355 + v.y * 0.6018150, -v.x * 0.6018150 + v.y * 0.7986355);
}

fn _trn_rot_uv_23(v: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(v.x * 0.9205049 - v.y * 0.3907311, v.x * 0.3907311 + v.y * 0.9205049);
}

fn _trn_unrot_nxy_23(v: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(v.x * 0.9205049 + v.y * 0.3907311, -v.x * 0.3907311 + v.y * 0.9205049);
}

// Color + normal-only rotated macro sampler (50% fewer texture fetches than full 4-array macro sampling;
// rotating macro UVs breaks axis-aligned repetition with 0 extra taps and unrotates tangent normals).
fn _trn_sample_macro_cn(
  index: i32,
  local_pos: vec3<f32>,
  dpx: vec3<f32>,
  dpy: vec3<f32>,
  freq: f32,
  tri_sharp: f32,
  gn: vec3<f32>,
  t: vec3<f32>,
  b: vec3<f32>,
) -> TerrainMacroSample {
  if (tri_sharp <= 0.0) {
    let s = _trn_layer_macro_tap(
      index,
      _trn_rot_uv_37(local_pos.xz * freq),
      _trn_rot_uv_37(dpx.xz * freq),
      _trn_rot_uv_37(dpy.xz * freq),
    );
    let nt = vec3<f32>(_trn_unrot_nxy_37(s[1].xy), s[1].z);
    return TerrainMacroSample(s[0].rgb, _trn_planar_world_normal(nt, gn, t, b));
  }
  let tw_raw = pow(max(abs(gn), vec3<f32>(1e-5)), vec3<f32>(tri_sharp));
  let tw = tw_raw / max(tw_raw.x + tw_raw.y + tw_raw.z, 1e-5);
  var col = vec3<f32>(0.0);
  var wn = vec3<f32>(0.0);
  var wsum = 0.0;
  if (tw.x > 0.005) {
    let sx = _trn_layer_macro_tap(
      index,
      _trn_rot_uv_23(vec2<f32>(local_pos.z, -local_pos.y) * freq),
      _trn_rot_uv_23(vec2<f32>(dpx.z, -dpx.y) * freq),
      _trn_rot_uv_23(vec2<f32>(dpy.z, -dpy.y) * freq),
    );
    let ntx_r = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sx[1].xyz), dot(sx[1].xyz, sx[1].xyz) > 1e-8);
    let ntx = vec3<f32>(_trn_unrot_nxy_23(ntx_r.xy), ntx_r.z);
    col = col + sx[0].rgb * tw.x;
    wn = wn + vec3<f32>(abs(ntx.z) * gn.x, -ntx.y + gn.y, ntx.x + gn.z) * tw.x;
    wsum = wsum + tw.x;
  }
  if (tw.y > 0.005) {
    let sy = _trn_layer_macro_tap(
      index,
      _trn_rot_uv_37(local_pos.xz * freq),
      _trn_rot_uv_37(dpx.xz * freq),
      _trn_rot_uv_37(dpy.xz * freq),
    );
    let nty_r = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sy[1].xyz), dot(sy[1].xyz, sy[1].xyz) > 1e-8);
    let nty = vec3<f32>(_trn_unrot_nxy_37(nty_r.xy), nty_r.z);
    col = col + sy[0].rgb * tw.y;
    wn = wn + vec3<f32>(nty.x + gn.x, abs(nty.z) * gn.y, nty.y + gn.z) * tw.y;
    wsum = wsum + tw.y;
  }
  if (tw.z > 0.005) {
    let sz = _trn_layer_macro_tap(
      index,
      _trn_rot_uv_23(vec2<f32>(local_pos.x, -local_pos.y) * freq),
      _trn_rot_uv_23(vec2<f32>(dpx.x, -dpx.y) * freq),
      _trn_rot_uv_23(vec2<f32>(dpy.x, -dpy.y) * freq),
    );
    let ntz_r = select(vec3<f32>(0.0, 0.0, 1.0), normalize(sz[1].xyz), dot(sz[1].xyz, sz[1].xyz) > 1e-8);
    let ntz = vec3<f32>(_trn_unrot_nxy_23(ntz_r.xy), ntz_r.z);
    col = col + sz[0].rgb * tw.z;
    wn = wn + vec3<f32>(ntz.x + gn.x, -ntz.y + gn.y, abs(ntz.z) * gn.z) * tw.z;
    wsum = wsum + tw.z;
  }
  let inv = 1.0 / max(wsum, 1e-5);
  return TerrainMacroSample(col * inv, select(gn, normalize(wn), dot(wn, wn) > 1e-8));
}

fn _trn_sample_layer_resolved(
  index: i32,
  local_pos: vec3<f32>,
  dpx: vec3<f32>,
  dpy: vec3<f32>,
  freq: f32,
  tri_sharp: f32,
  macro_freq: f32,
  macro_strength: f32,
  last_mip: f32,
  gn: vec3<f32>,
  t: vec3<f32>,
  b: vec3<f32>,
) -> TerrainResolvedSample {
  let fine = _trn_sample_at_freq(index, local_pos, dpx, dpy, freq, tri_sharp, gn, t, b);
  if (macro_freq <= 0.0 || macro_strength <= 0.0) {
    return fine;
  }
  let macro_pos = local_pos + vec3<f32>(17.31, 9.73, 29.53);
  let macro_s = _trn_sample_macro_cn(index, macro_pos, dpx, dpy, macro_freq, tri_sharp, gn, t, b);
  let strength = clamp(macro_strength, 0.0, 1.0);
  let layer = max(0, index + 1);
  let mean_rgb = textureSampleLevel(
    terrainColorLayers,
    terrainLayerSampler,
    vec2<f32>(0.5),
    layer,
    max(0.0, last_mip),
  ).rgb;
  let luma_w = vec3<f32>(0.2126, 0.7152, 0.0722);
  let macro_luma = dot(macro_s.color, luma_w);
  let mean_luma = max(dot(mean_rgb, luma_w), 0.04);
  let luma_ratio = clamp(macro_luma / mean_luma, 0.55, 1.45);
  let rgb_ratio = clamp(macro_s.color / max(mean_rgb, vec3<f32>(0.04)), vec3<f32>(0.65), vec3<f32>(1.38));
  let mod_factor = mix(vec3<f32>(luma_ratio), rgb_ratio, 0.35);
  let mod_rgb = saturate(fine.color.rgb * mix(vec3<f32>(1.0), mod_factor, strength * 0.85));
  let m_n = strength * 0.28;
  let blended_n = mix(fine.worldNormal, macro_s.worldNormal, m_n);
  return TerrainResolvedSample(
    vec4<f32>(mod_rgb, fine.color.a),
    select(gn, normalize(blended_n), dot(blended_n, blended_n) > 1e-8),
    fine.height,
    fine.orm,
    fine.emission,
  );
}

fn _trn_authored_weights(uv: vec2<f32>) -> vec4<f32> {
  let control_size = vec2<f32>(textureDimensions(t_albedo, 0));
  let control_uv = (saturate(uv) * (control_size - vec2<f32>(1.0)) + vec2<f32>(0.5)) / max(control_size, vec2<f32>(1.0));
  return textureSampleLevel(t_albedo, s_albedo, control_uv, 0.0);
}
