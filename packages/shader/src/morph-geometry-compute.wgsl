// Canonical GPU compute morph-target (blend-shape) vertex deformation kernel.
// Evaluates per-vertex base attributes + weighted target deltas directly into each
// entity's interleaved vertex buffer, leaving unselected attributes (UVs, colors,
// skin indices/weights) untouched and preserving zero extra vertex-stage storage bindings.

@group(0) @binding(0) var<storage, read> params : array<u32>;
@group(0) @binding(1) var<storage, read> source : array<f32>;
@group(0) @binding(2) var<storage, read_write> vertices : array<f32>;

@compute @workgroup_size(64)
fn morphPositions(@builtin(global_invocation_id) id : vec3<u32>) {
  let count = params[0];
  let vertex = id.x;
  if (vertex >= count) { return; }
  let stride = params[1];
  let targets = params[2];
  let mask = params[3];
  let channels = countOneBits(mask);
  let hasTangent = (mask & 4u) != 0u;
  let inputStride = channels * 3u + select(0u, 1u, hasTangent);
  for (var channel = 0u; channel < channels; channel++) {
    let components = select(3u, 4u, hasTangent && channel + 1u == channels);
    let outOffset = vertex * stride + params[4u + channel];
    for (var lane = 0u; lane < components; lane++) {
      let start = vertex * inputStride + channel * 3u + lane;
      var value = source[start];
      for (var t = 0u; t < targets; t++) {
        let weight = bitcast<f32>(params[4u + channels + t]);
        let at = (t + 1u) * count * inputStride + start;
        value += weight * source[at];
      }
      vertices[outOffset + lane] = value;
    }
  }
}
