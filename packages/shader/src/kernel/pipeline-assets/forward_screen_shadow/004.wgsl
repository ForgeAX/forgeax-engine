
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

struct SsaoVsOut {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

struct ReconstructedDepthSurface {
  position : vec3<f32>,
  normal : vec3<f32>,
};

fn depthSurfaceCameraFacing(worldViewProj : mat4x4<f32>, orthographic : bool) -> vec3<f32> {
  let perspective = -vec3<f32>(worldViewProj[0].w, worldViewProj[1].w, worldViewProj[2].w);
  let parallel = vec3<f32>(worldViewProj[0].z, worldViewProj[1].z, worldViewProj[2].z);
  return normalize(select(perspective, parallel, orthographic));
}

fn depthSurfacePosition(pixel : vec2<f32>, inverseExtent : vec2<f32>, deviceZ : f32,
    inverseProjection : mat4x4<f32>) -> vec3<f32> {
  let ndc = (pixel + 0.5) * inverseExtent * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let p = inverseProjection * vec4<f32>(ndc, deviceZ, 1.0);
  return p.xyz / p.w;
}

fn depthSurfaceSlope(source : texture_depth_2d, pixel : vec2<i32>, axis : vec2<i32>,
    extent : vec2<i32>, center : f32) -> f32 {
  let previous = pixel - axis;
  let next = pixel + axis;
  let previousDepth = textureLoad(source, clamp(previous, vec2<i32>(0), extent - 1), 0);
  let nextDepth = textureLoad(source, clamp(next, vec2<i32>(0), extent - 1), 0);
  let previousValid = all(previous >= vec2<i32>(0)) && previousDepth > 0.0;
  let nextValid = all(next < extent) && nextDepth > 0.0;
  let d0 = center - previousDepth;
  let d1 = nextDepth - center;
  return select(
    select(0.0, d1, nextValid), d0,
    previousValid && (!nextValid || abs(d0) <= abs(d1)),
  );
}

fn reconstructDepthSurface(source : texture_depth_2d, pixel : vec2<i32>, deviceZ : f32,
    inverseProjection : mat4x4<f32>, fallbackNormal : vec3<f32>) -> ReconstructedDepthSurface {
  let extent = vec2<i32>(textureDimensions(source));
  let inverseExtent = 1.0 / vec2<f32>(extent);
  let dx = depthSurfaceSlope(source, pixel, vec2<i32>(1, 0), extent, deviceZ);
  let dy = depthSurfaceSlope(source, pixel, vec2<i32>(0, 1), extent, deviceZ);
  let centerPixel = vec2<f32>(pixel);
  let center = depthSurfacePosition(centerPixel, inverseExtent, deviceZ, inverseProjection);
  let right = depthSurfacePosition(centerPixel + vec2<f32>(1.0, 0.0), inverseExtent,
    max(deviceZ + dx, 1e-8), inverseProjection);
  let down = depthSurfacePosition(centerPixel + vec2<f32>(0.0, 1.0), inverseExtent,
    max(deviceZ + dy, 1e-8), inverseProjection);
  let normal = cross(down - center, right - center);
  let length2 = dot(normal, normal);
  return ReconstructedDepthSurface(center,
    select(fallbackNormal, normal * inverseSqrt(max(length2, 1e-20)), length2 > 1e-20));
}

fn sceneFragmentViewZ(position : vec4<f32>, temporalProjection : vec4<f32>) -> f32 {
  let orthographicViewZ = -(temporalProjection.y -
    position.z * (temporalProjection.y - temporalProjection.x));
  return select(
    -1.0 / position.w,
    orthographicViewZ,
    temporalProjection.z >= 0.5,
  );
}

fn depthPyramidLevelSize(pyramid : texture_2d<f32>, level : u32) -> vec2<u32> {
  return max(textureDimensions(pyramid, 0) >> vec2<u32>(level), vec2<u32>(1u));
}

fn depthPyramidViewportCells(pyramid : texture_2d<f32>, level : u32, sourceSize : vec2<u32>) -> vec2<f32> {
  let levelSize = vec2<f32>(depthPyramidLevelSize(pyramid, level));
  let padded = any(textureDimensions(pyramid, 0) > max(sourceSize / 2u, vec2<u32>(1u)));
  return select(levelSize, vec2<f32>(sourceSize) / exp2(f32(level + 1u)), padded);
}

fn depthPyramidViewportCell(uv : vec2<f32>, pyramid : texture_2d<f32>, level : u32, sourceSize : vec2<u32>) -> vec2<u32> {
  let maxCell = depthPyramidLevelSize(pyramid, level) - 1u;
  return min(vec2<u32>(max(uv * depthPyramidViewportCells(pyramid, level, sourceSize), vec2<f32>(0.0))), maxCell);
}
