
struct ControlNode { position: vec3f, normal: vec3f }
__FX_RTPL_0__
fn endpoint(a: ControlNode, b: ControlNode, c: ControlNode, weights: vec3f) -> vec3f {
  let d = weights.z;
  return (1.0-weights.x-weights.y) * (a.position + d*a.normal)
       + weights.x * (b.position + d*b.normal)
       + weights.y * (c.position + d*c.normal);
}
struct DeformedFrame { position: vec3f, normal: vec3f, tangent: vec3f }
fn reconstruct(ids: vec3u, positionWeights: vec3f, normalWeights: vec3f, tangentWeights: vec3f,
               fallbackNormal: vec3f, fallbackTangent: vec3f, handedness: f32, fourth: u32) -> DeformedFrame {
  __FX_RTPL_1__
}