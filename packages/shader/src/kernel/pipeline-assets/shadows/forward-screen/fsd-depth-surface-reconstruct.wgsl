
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
