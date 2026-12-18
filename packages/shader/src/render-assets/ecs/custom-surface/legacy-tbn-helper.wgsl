
fn decodeTangentSpaceNormalRg(rg: vec2<f32>) -> vec3<f32> {
  let xy = rg * 2.0 - vec2<f32>(1.0);
  let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
  return normalize(vec3<f32>(xy, z));
}
