#define_import_path volumetric_clouds::layout_mask

#import volumetric_clouds::cloud_noise_common::{perlin2_periodic}

const SEED: u32 = 0x534b5931u;
const SIZE: i32 = 512;

@group(0) @binding(0) var patternTex: texture_2d<f32>;

@fragment
fn fs_layout_mask(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let id = vec2<i32>(pos.xy);
  let px = (id.x + SIZE / 2) % SIZE;
  let py = (id.y + SIZE / 2) % SIZE;
  let pat = textureLoad(patternTex, vec2<i32>(px, py), 0);
  let uv = (vec2<f32>(f32(px), f32(py)) + 0.5) / f32(SIZE);

  let env = smoothstep(0.28, 0.80, 0.5 + 0.72 * perlin2_periodic(uv, 3, SEED + 503u)
                                      + 0.28 * perlin2_periodic(uv, 6, SEED + 509u));
  let r_m = smoothstep(0.12, 0.55, pat.r) * env * 0.16;
  let g_m = smoothstep(0.12, 0.55, pat.g) * env * 0.14;
  let b_m = smoothstep(0.12, 0.55, pat.b) * env * 0.10;
  return vec4<f32>(r_m, g_m, b_m, 0.0);
}
