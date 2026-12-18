#define_import_path volumetric_clouds::body_noise_volume

#import volumetric_clouds::cloud_noise_common::{perlin3_periodic, worley3_periodic}

const SEED: u32 = 0x534b5931u;

fn volumeValue(position: vec3<u32>, extent: vec3<u32>) -> vec4<f32> {
  let uvw = (vec3<f32>(position) + 0.5) / vec3<f32>(extent);

  // R: Crisp horizontal wind-shear warp field
  let r_warp = clamp(
    0.55 + 0.42 * perlin3_periodic(uvw, 4, SEED + 601u)
         + 0.22 * perlin3_periodic(uvw, 8, SEED + 607u)
         + 0.10 * perlin3_periodic(uvw, 16, SEED + 613u),
    0.0,
    1.0,
  );

  // G: High-definition Perlin-Worley cauliflower billowing body
  let p_base = clamp(
    0.52 + 0.56 * perlin3_periodic(uvw, 4, SEED + 701u)
         + 0.28 * perlin3_periodic(uvw, 8, SEED + 709u)
         + 0.14 * perlin3_periodic(uvw, 16, SEED + 719u),
    0.0,
    1.0,
  );
  let w_fbm = 0.55 * worley3_periodic(uvw, 6, SEED + 733u)
            + 0.30 * worley3_periodic(uvw, 12, SEED + 739u)
            + 0.15 * worley3_periodic(uvw, 24, SEED + 743u);
  let pw = clamp(mix(p_base, w_fbm, 0.72), 0.0, 1.0);
  let g_body = smoothstep(0.18, 0.86, pw);

  // B: High-frequency Worley micro-erosion detail
  let b_raw = 0.58 * worley3_periodic(uvw, 10, SEED + 809u)
            + 0.28 * worley3_periodic(uvw, 20, SEED + 811u)
            + 0.14 * worley3_periodic(uvw, 32, SEED + 821u);
  let b_detail = smoothstep(0.16, 0.88, b_raw);

  // A: Fine cellular filigree
  let a_filigree = 0.65 * worley3_periodic(uvw, 12, SEED + 907u)
                 + 0.25 * worley3_periodic(uvw, 24, SEED + 911u)
                 + 0.10 * (0.5 + 0.5 * perlin3_periodic(uvw, 24, SEED + 919u));

  return vec4<f32>(r_warp, g_body, b_detail, a_filigree);
}
