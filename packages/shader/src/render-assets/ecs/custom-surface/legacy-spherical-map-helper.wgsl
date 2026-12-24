
fn sampleSphericalMap(v: vec3<f32>) -> vec2<f32> {
  let uv = vec2<f32>(atan2(v.z, v.x), asin(clamp(v.y, -1.0, 1.0)));
  return uv * vec2<f32>(0.1591, 0.3183) + 0.5;
}
