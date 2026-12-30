
// Standard equirectangular direction-to-UV projection (phi / 2*pi, theta / pi).
fn sampleSphericalMap(v: vec3<f32>) -> vec2<f32> {
  const INV_TWO_PI: f32 = 0.15915494309189535;
  const INV_PI: f32 = 0.3183098861837907;
  let phi = atan2(v.z, v.x);
  let theta = asin(clamp(v.y, -1.0, 1.0));
  return vec2<f32>(phi * INV_TWO_PI + 0.5, theta * INV_PI + 0.5);
}
