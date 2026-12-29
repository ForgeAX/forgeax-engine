// Built-in GPU Seamless Multi-Scale Normal-to-Curvature filter (`forgeax::proc-normal-to-curvature`).
// Outputs linear curvature in [0, 1]: 0.5 = flat, > 0.5 = convex worn ridges/edges, < 0.5 = concave crevices.

struct ProcCurvatureParams {
  _textureSize : vec2<f32>,
  curvatureRadius : f32,
  curvatureStrength : f32,
};

@group(0) @binding(0) var<uniform> params : ProcCurvatureParams;
@group(0) @binding(1) var normal : texture_2d<f32>;

fn _procNormalDiv(p : vec2<i32>, size : vec2<i32>, r : i32) -> f32 {
  let nL = procLoadWrap(normal, p + vec2<i32>(-r, 0), size).xy * 2.0 - vec2<f32>(1.0);
  let nR = procLoadWrap(normal, p + vec2<i32>( r, 0), size).xy * 2.0 - vec2<f32>(1.0);
  let nT = procLoadWrap(normal, p + vec2<i32>(0, -r), size).xy * 2.0 - vec2<f32>(1.0);
  let nB = procLoadWrap(normal, p + vec2<i32>(0,  r), size).xy * 2.0 - vec2<f32>(1.0);
  // Positive divergence of tangent normal = convex ridge (normals point outward away from center).
  return ((nR.x - nL.x) + (nB.y - nT.y)) * 0.25;
}

@fragment
fn fs_normal_to_curvature(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let size = vec2<i32>(textureDimensions(normal, 0));
  let p = vec2<i32>(position.xy);
  let baseR = max(i32(round(max(params.curvatureRadius, 1.0) * (f32(size.x) / 512.0))), 1);
  let c1 = _procNormalDiv(p, size, baseR);
  let c2 = _procNormalDiv(p, size, baseR * 2);
  let c3 = _procNormalDiv(p, size, baseR * 4);
  let curv = clamp(0.5 + (c1 * 0.5 + c2 * 0.32 + c3 * 0.18) * params.curvatureStrength, 0.0, 1.0);
  return vec4<f32>(curv, curv, curv, 1.0);
}
