fn endpoint(a: ControlNode, b: ControlNode, c: ControlNode, weights: vec3f) -> vec3f {
  let d = weights.z;
  return (1.0 - weights.x - weights.y) * (a.position + d * a.normal)
       + weights.x * (b.position + d * b.normal)
       + weights.y * (c.position + d * c.normal);
}
struct DeformedFrame { position: vec3f, normal: vec3f, tangent: vec3f }
fn reconstruct(ids: vec3u, positionWeights: vec3f, normalWeights: vec3f, tangentWeights: vec3f,
               fallbackNormal: vec3f, fallbackTangent: vec3f, handedness: f32, fourth: u32) -> DeformedFrame {
#ifdef DEFORM_VOLUME
  let origin = loadNode(ids.x).position;
  let edges = mat3x3f(loadNode(ids.y).position - origin, loadNode(ids.z).position - origin, loadNode(fourth).position - origin);
  let t = edges * normalWeights;
  let n = handedness * cross(t, edges * tangentWeights);
  var normal = fallbackNormal;
  var tangent = fallbackTangent;
  if (dot(n, n) > 1e-12 && dot(t, t) > 1e-12) { normal = normalize(n); tangent = normalize(t); }
  return DeformedFrame(origin + edges * positionWeights, normal, tangent);
#else
  let a = loadNode(ids.x);
  let b = loadNode(ids.y);
  let c = loadNode(ids.z);
  let wb = positionWeights.x;
  let wc = positionWeights.y;
  let lift = positionWeights.z;
  let wa = 1.0 - wb - wc;
  let nBar = wa * a.normal + wb * b.normal + wc * c.normal;
  let p = wa * a.position + wb * b.position + wc * c.position + lift * nBar;
  let e1 = (b.position - a.position) + lift * (b.normal - a.normal);
  let e2 = (c.position - a.position) + lift * (c.normal - a.normal);
  let dn = normalWeights - positionWeights;
  let normal = dn.x * e1 + dn.y * e2 + dn.z * nBar;
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(normal, normal) > 1e-12) {
    n = normalize(normal);
    let dt = tangentWeights - positionWeights;
    let tangent = dt.x * e1 + dt.y * e2 + dt.z * nBar;
    let projected = tangent - n * dot(n, tangent);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  return DeformedFrame(p, n, t);
#endif
}