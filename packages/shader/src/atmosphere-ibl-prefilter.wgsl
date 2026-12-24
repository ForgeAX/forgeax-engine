// GGX Filtered Importance Sampling PMREM + L2 Lambertian SH Diffuse Irradiance
// prefilter for the physical SkyAtmosphere + VolumetricCloud SkyLight cubemap.
//
// Uniform params:
//   x == 0.0 : NaN/Inf-safe FP16 copy of source mip 0 (sharp mirror reflection)
//   x >  0.0 : 64-sample GGX FIS specular convolution at perceptual roughness x
//              reading the box-mipmapped source cube pyramid (Křivánek & Colbert 2008)
//   x <  0.0 : deterministic L2 Lambertian SH diffuse irradiance (E / pi) over
//              a 16x16x6 solid-angle-weighted cube grid matching sky-sh.wgsl
//   y        : source base face resolution in texels (e.g. 128.0)
//   z        : source max mip level (e.g. 7.0)
//   w        : reserved (0.0)

const ATMOSPHERE_IBL_PI: f32 = 3.14159265359;
const ATMOSPHERE_IBL_SPEC_SAMPLES: u32 = 64u;
const ATMOSPHERE_IBL_IRR_GRID: u32 = 16u;

struct AtmosphereIblPrefilterParams {
  params: vec4<f32>,
};

struct AtmosphereIblPrefilterVsOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) direction: vec3<f32>,
};

@group(0) @binding(0) var t_src: texture_cube<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_prefilter: AtmosphereIblPrefilterParams;

@vertex
fn atmosphere_ibl_prefilter_vs(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) faceIndex: u32,
) -> AtmosphereIblPrefilterVsOut {
  var output: AtmosphereIblPrefilterVsOut;
  let x = select(-1.0, 3.0, vertexIndex == 1u);
  let y = select(-1.0, 3.0, vertexIndex == 2u);
  output.clip = vec4<f32>(x, y, 0.5, 1.0);
  // Standard WebGPU Y-up cubemap face orientation matching atmosphere_cubemap_vs.
  switch faceIndex {
    case 0u: { output.direction = vec3<f32>(1.0, y, -x); }
    case 1u: { output.direction = vec3<f32>(-1.0, y, x); }
    case 2u: { output.direction = vec3<f32>(x, 1.0, -y); }
    case 3u: { output.direction = vec3<f32>(x, -1.0, y); }
    case 4u: { output.direction = vec3<f32>(x, y, 1.0); }
    default: { output.direction = vec3<f32>(-x, y, -1.0); }
  }
  return output;
}

fn atmosphere_ibl_clamp_hdr(rgb: vec3<f32>) -> vec3<f32> {
  return select(vec3<f32>(0.0), min(rgb, vec3<f32>(65504.0)), rgb >= vec3<f32>(0.0));
}

// WebGL2 / GLSL ES 3.0 safe Van der Corput radical inverse (no reverseBits builtin).
fn atmosphere_ibl_vdc(bits_in: u32) -> f32 {
  var bits = (bits_in << 16u) | (bits_in >> 16u);
  bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
  bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
  bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
  bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
  return f32(bits) * 2.3283064365386963e-10;
}

@fragment
fn atmosphere_ibl_prefilter_fs(input: AtmosphereIblPrefilterVsOut) -> @location(0) vec4<f32> {
  let n = normalize(input.direction);
  let mode_r = u_prefilter.params.x;

  if (mode_r == 0.0) {
    let raw = textureSampleLevel(t_src, s_src, n, 0.0).rgb;
    return vec4<f32>(atmosphere_ibl_clamp_hdr(raw), 1.0);
  }

  let up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.999);
  let tangent = normalize(cross(up, n));
  let bitangent = cross(n, tangent);

  // Exact L2 Lambertian SH diffuse irradiance (E(N) / pi) via the Funk-Hecke
  // zonal kernel K_L2(N.L) = 1 + 2*(N.L) + (5/8)*(3*(N.L)^2 - 1), integrated over
  // a deterministic 16x16x6 solid-angle-weighted cube grid so WebGL2/raster fallback
  // matches WebGPU sky-sh.wgsl L2 SH irradiance without Monte-Carlo variance.
  if (mode_r < 0.0) {
    let inv_grid = 2.0 / f32(ATMOSPHERE_IBL_IRR_GRID);
    let irr_lod = max(u_prefilter.params.z - 4.0, 0.0);
    var irr_sum = vec3<f32>(0.0);
    var weight_sum = 0.0;
    for (var face = 0u; face < 6u; face = face + 1u) {
      for (var iy = 0u; iy < ATMOSPHERE_IBL_IRR_GRID; iy = iy + 1u) {
        let v = (f32(iy) + 0.5) * inv_grid - 1.0;
        for (var ix = 0u; ix < ATMOSPHERE_IBL_IRR_GRID; ix = ix + 1u) {
          let u = (f32(ix) + 0.5) * inv_grid - 1.0;
          var dir = vec3<f32>(-u, v, -1.0);
          switch face {
            case 0u: { dir = vec3<f32>(1.0, v, -u); }
            case 1u: { dir = vec3<f32>(-1.0, v, u); }
            case 2u: { dir = vec3<f32>(u, 1.0, -v); }
            case 3u: { dir = vec3<f32>(u, -1.0, v); }
            case 4u: { dir = vec3<f32>(u, v, 1.0); }
            default: {}
          }
          let inv_len = inverseSqrt(dot(dir, dir));
          let l = dir * inv_len;
          let sa = inv_len * inv_len * inv_len;
          let nl = dot(n, l);
          let sh_k = 1.0 + 2.0 * nl + 0.625 * (3.0 * nl * nl - 1.0);
          let rgb = atmosphere_ibl_clamp_hdr(textureSampleLevel(t_src, s_src, l, irr_lod).rgb);
          irr_sum = irr_sum + rgb * (sh_k * sa);
          weight_sum = weight_sum + sa;
        }
      }
    }
    return vec4<f32>(
      atmosphere_ibl_clamp_hdr(max(irr_sum / max(weight_sum, 1e-12), vec3<f32>(0.0))),
      1.0,
    );
  }

  // GGX Filtered Importance Sampling specular prefilter (Karis 2013 / UE 5.9 FilterCubeMap).
  let r = clamp(mode_r, 0.001, 1.0);
  let a = r * r;
  let a2 = max(a * a, 1e-6);
  let src_size = max(u_prefilter.params.y, 1.0);
  let src_max_mip = max(u_prefilter.params.z, 0.0);
  let sa_texel = 4.0 * ATMOSPHERE_IBL_PI / (6.0 * src_size * src_size);

  var spec_sum = vec3<f32>(0.0);
  var spec_weight = 0.0;
  for (var i = 0u; i < ATMOSPHERE_IBL_SPEC_SAMPLES; i = i + 1u) {
    let xi_x = (f32(i) + 0.5) / f32(ATMOSPHERE_IBL_SPEC_SAMPLES);
    let xi_y = atmosphere_ibl_vdc(i);
    let phi = 2.0 * ATMOSPHERE_IBL_PI * xi_x;
    let cos_theta = sqrt((1.0 - xi_y) / max(1.0 + (a2 - 1.0) * xi_y, 1e-6));
    let sin_theta = sqrt(max(1.0 - cos_theta * cos_theta, 0.0));
    let h = normalize(
      tangent * (cos(phi) * sin_theta) + bitangent * (sin(phi) * sin_theta) + n * cos_theta,
    );
    let l = normalize(2.0 * dot(n, h) * h - n);
    let ndotl = max(dot(n, l), 0.0);
    if (ndotl > 0.0) {
      let ndoth = max(dot(n, h), 0.0);
      let d_denom = (ndoth * a2 - ndoth) * ndoth + 1.0;
      let d_val = a2 / max(ATMOSPHERE_IBL_PI * d_denom * d_denom, 1e-12);
      let pdf = max(d_val * 0.25, 1e-6);
      let sa_sample = 1.0 / (f32(ATMOSPHERE_IBL_SPEC_SAMPLES) * pdf);
      let mip_lod = clamp(0.5 * log2(sa_sample / sa_texel), 0.0, src_max_mip);
      spec_sum = spec_sum +
        atmosphere_ibl_clamp_hdr(textureSampleLevel(t_src, s_src, l, mip_lod).rgb) * ndotl;
      spec_weight = spec_weight + ndotl;
    }
  }
  return vec4<f32>(atmosphere_ibl_clamp_hdr(spec_sum / max(spec_weight, 1e-6)), 1.0);
}
