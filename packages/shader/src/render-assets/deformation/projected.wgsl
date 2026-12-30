@group(0) @binding(0) var<storage, read> bindingRows: array<f32>;
@group(0) @binding(2) var<storage, read_write> vertices: array<f32>;
fn row(i: u32) -> vec3f { return vec3f(bindingRows[i], bindingRows[i + 1u], bindingRows[i + 2u]); }
fn current(i: u32) -> vec3f { return vec3f(vertices[i], vertices[i + 1u], vertices[i + 2u]); }
fn store3(i: u32, v: vec3f) { vertices[i] = v.x; vertices[i + 1u] = v.y; vertices[i + 2u] = v.z; }
@compute @workgroup_size(64) fn deform(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x * DEFORM_BINDING_STRIDE;
  let out = id.x * 12u;
  if (i >= arrayLength(&bindingRows)) { return; }
#ifdef DEFORM_MULTI_INFLUENCE
  var posSum = vec3f(0.0);
  var nrmSum = vec3f(0.0);
  var tanSum = vec3f(0.0);
  let fallbackNormal = current(out + 3u);
  let fallbackTangent = current(out + 8u);
  for (var j: u32 = 0u; j < DEFORM_INFLUENCE_COUNT; j = j + 1u) {
    let base = i + j * 13u;
    let w = bindingRows[base + 12u];
    if (w <= 0.0) { continue; }
    let frame = reconstruct(vec3u(row(base)), row(base + 3u), row(base + 6u), row(base + 9u), fallbackNormal, fallbackTangent, vertices[out + 11u], 0u);
    posSum = posSum + w * frame.position;
    nrmSum = nrmSum + w * frame.normal;
    tanSum = tanSum + w * frame.tangent;
  }
  var n = fallbackNormal;
  var t = fallbackTangent;
  if (dot(nrmSum, nrmSum) > 1e-12) {
    n = normalize(nrmSum);
    let projected = tanSum - n * dot(n, tanSum);
    if (dot(projected, projected) > 1e-12) { t = normalize(projected); }
  }
  store3(out, posSum);
  store3(out + 3u, n);
  store3(out + 8u, t);
#else
#ifdef DEFORM_VOLUME
  let fourth = u32(bindingRows[i + 12u]);
#else
  let fourth = 0u;
#endif
  let frame = reconstruct(vec3u(row(i)), row(i + 3u), row(i + 6u), row(i + 9u), current(out + 3u), current(out + 8u), vertices[out + 11u], fourth);
  store3(out, frame.position);
  store3(out + 3u, frame.normal);
  store3(out + 8u, frame.tangent);
#endif
}