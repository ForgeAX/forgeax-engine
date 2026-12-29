// GPU equirectangular 2D texture -> cubemap face projection pass.
// Matches `env-sync.ts` `writeFaceDir` and `projectEquirectToCubemapRgb32f` conventions.

@group(0) @binding(0) var<uniform> u_face : vec4<f32>;
@group(0) @binding(1) var t_equirect : texture_2d<f32>;
@group(0) @binding(2) var s_linear : sampler;

@vertex
fn vs_main(@builtin(vertex_index) idx : u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn _cubeFaceDir(face : u32, u : f32, v : f32) -> vec3<f32> {
  switch face {
    case 0u: { return vec3<f32>(1.0, -v, -u); }
    case 1u: { return vec3<f32>(-1.0, -v, u); }
    case 2u: { return vec3<f32>(u, 1.0, v); }
    case 3u: { return vec3<f32>(u, -1.0, -v); }
    case 4u: { return vec3<f32>(u, -v, 1.0); }
    default: { return vec3<f32>(-u, -v, -1.0); }
  }
}

@fragment
fn fs_main(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
  let uv = pos.xy / max(u_face.y, 1.0);
  let u = uv.x * 2.0 - 1.0;
  let v = uv.y * 2.0 - 1.0;
  let dir = normalize(_cubeFaceDir(u32(u_face.x + 0.5), u, v));
  let eu = atan2(dir.z, dir.x) * 0.15915494309189535 + 0.5;
  let ev = acos(clamp(dir.y, -1.0, 1.0)) * 0.3183098861837907;
  let rgb = textureSampleLevel(t_equirect, s_linear, vec2<f32>(eu, ev), 0.0).rgb;
  let safe = clamp(select(vec3<f32>(0.0), rgb, rgb == rgb), vec3<f32>(0.0), vec3<f32>(65504.0));
  return vec4<f32>(safe, 1.0);
}
