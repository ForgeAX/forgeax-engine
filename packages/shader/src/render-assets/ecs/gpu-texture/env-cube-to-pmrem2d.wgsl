// GPU cubemap PMREM -> 2D CubeUV atlas blit pass (`envPrefilter2dTextureId`).
// Matches `env-sync.ts` `buildCpuCubeUvPrefilter2d` and `ibl-pmrem.wgsl` tile layout exactly.

struct CubeToPmrem2dParams {
  face : f32,
  specMip : f32,
  originX : f32,
  originY : f32,
  tileSize : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};

@group(0) @binding(0) var<uniform> u_tile : CubeToPmrem2dParams;
@group(0) @binding(1) var t_env_cube : texture_cube<f32>;
@group(0) @binding(2) var s_linear : sampler;

@vertex
fn vs_main(@builtin(vertex_index) idx : u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn _cubeUvFaceDir(face : u32, pX : f32, pY : f32) -> vec3<f32> {
  switch face {
    case 0u: { return vec3<f32>(1.0, pY, pX); }
    case 1u: { return vec3<f32>(-pX, 1.0, -pY); }
    case 2u: { return vec3<f32>(-pX, pY, 1.0); }
    case 3u: { return vec3<f32>(-1.0, pY, -pX); }
    case 4u: { return vec3<f32>(-pX, -1.0, pY); }
    default: { return vec3<f32>(pX, pY, -1.0); }
  }
}

@fragment
fn fs_main(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
  let local = pos.xy - vec2<f32>(u_tile.originX, u_tile.originY);
  let f = saturate((local - vec2<f32>(1.0)) / max(u_tile.tileSize - 2.0, 1.0));
  let p = f * 2.0 - vec2<f32>(1.0);
  let d = _cubeUvFaceDir(u32(u_tile.face + 0.5), p.x, p.y);
  // ibl-sampling.wgsl flips Y before calling samplePmrem; unflip back to cubemap convention.
  let dir = normalize(vec3<f32>(d.x, -d.y, d.z));
  let rgb = textureSampleLevel(t_env_cube, s_linear, dir, u_tile.specMip).rgb;
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
}
