// Bilateral local exposure. Cells store (weighted log luminance, weight), X fastest.
// The storage-buffer representation avoids requiring filterable float32 3D textures.
struct LocalParams {
  // reciprocal pre-exposure, manual exposure, grey bias (EV), compensation (EV)
  exposure: vec4<f32>,
  // highlight contrast, shadow contrast, detail, blurred luminance blend
  contrast: vec4<f32>,
  // half size, destination size
  size: vec4<f32>,
  // Gaussian radius, horizontal direction, premultiplied alpha, unused
  filterInfo: vec4<f32>,
}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: LocalParams;
@group(0) @binding(2) var<storage, read_write> cellsOut: array<vec2<f32>>;
@group(0) @binding(3) var<uniform> candidate: vec4<f32>;
@group(0) @binding(4) var<storage, read> cells: array<vec2<f32>>;
@group(0) @binding(5) var blurred: texture_2d<f32>;
@group(0) @binding(6) var linearClamp: sampler;

fn sceneLog(sampleColor: vec4<f32>) -> f32 {
  var c = sampleColor.rgb;
  if (params.filterInfo.z != 0.0 && sampleColor.a > 0.0) { c /= saturate(sampleColor.a); }
  // Extended range, unit lens calibration, uniform RGB luminance.
  return log2(max(exp2(-10.0), dot(c, vec3<f32>(1.0 / 3.0)) * params.exposure.x));
}

fn normalizedLog(l: f32) -> f32 { return (l + 10.0) / 30.0; }
fn cellIndex(p: vec3<u32>, dims: vec2<u32>) -> u32 {
  return p.x + dims.x * (p.y + dims.y * p.z);
}

// One invocation owns 64 samples. Packing per lane keeps the fixed point
// accumulators independent until the tile reduction.
var<workgroup> histogram: array<u32, 2048>;
fn splat(index: u32, w: f32, l: f32) {
  let pair = vec2<u32>(vec2<f32>(w, w*l) * 512.0);
  histogram[index] += pair.x | (pair.y << 16u);
}

@compute @workgroup_size(8,8)
fn build_grid(@builtin(workgroup_id) group: vec3<u32>,
              @builtin(local_invocation_id) tid: vec3<u32>,
              @builtin(local_invocation_index) lane: u32,
              @builtin(num_workgroups) count: vec3<u32>) {
  let size = textureDimensions(source);
  for (var y = 0u; y < 64u; y += 16u) {
    for (var x = 0u; x < 64u; x += 16u) {
      let q = group.xy * 64u + tid.xy * 2u + vec2<u32>(x,y);
      if (all(q + 1u < size)) {
        for (var i = 0u; i < 4u; i++) {
          let pixel = q + vec2<u32>(i & 1u, i >> 1u);
          let l = normalizedLog(sceneLog(textureLoad(source, pixel, 0)));
          let z = saturate(l) * 31.0;
          let lo = u32(z);
          splat(lo * 64u + lane, 1.0 - fract(z), l);
          splat(min(lo+1u, 31u) * 64u + lane, fract(z), l);
        }
      }
    }
  }
  workgroupBarrier();
  if (lane < 32u) {
    var sum = vec2<u32>(0u);
    for (var i = 0u; i < 64u; i++) {
      let pair = histogram[lane * 64u + i];
      sum += vec2<u32>(pair >> 16u, pair & 65535u);
    }
    let unpacked = vec2<f32>(sum) / 512.0;
    cellsOut[cellIndex(vec3<u32>(group.xy,lane), count.xy)] =
      vec2<f32>(30.0 * unpacked.x - 10.0 * unpacked.y, unpacked.y);
  }
}

@vertex fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u))*2.0-1.0,0.0,1.0);
}

@fragment fn reduce_color(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  return textureSampleLevel(source,linearClamp,p.xy * 2.0 / vec2<f32>(textureDimensions(source)),0.0);
}
@fragment fn setup_log(@builtin(position) p: vec4<f32>) -> @location(0) f32 {
  let c = textureSampleLevel(source,linearClamp,p.xy * 2.0 / vec2<f32>(textureDimensions(source)),0.0);
  return sceneLog(c);
}
@fragment fn gaussian(@builtin(position) p: vec4<f32>) -> @location(0) f32 {
  let uv = p.xy / params.size.zw;
  let radius = params.filterInfo.x;
  let axis = vec2<f32>(params.filterInfo.y,1.0-params.filterInfo.y) / vec2<f32>(textureDimensions(source));
  var acc = vec2<f32>(0.0);
  for (var i = -i32(ceil(radius)); i <= i32(ceil(radius)); i++) {
    let d = f32(i) / radius;
    let w = exp(-16.7 * d * d);
    let coord = uv + axis * f32(i);
    let mirrored = 1.0 - abs(fract(coord * 0.5) * 2.0 - 1.0);
    let v = textureSampleLevel(source,linearClamp,mirrored,0.0).r;
    acc += w * vec2<f32>(v,1.0);
  }
  return acc.x / acc.y;
}

fn sampleGrid(uv: vec2<f32>, l: f32) -> vec2<f32> {
  let dims = (vec2<u32>(params.size.xy) + 63u) / 64u;
  let last = vec3<u32>(dims-1u,31u);
  let point = clamp(vec3<f32>(uv * params.size.xy / 64.0 - 0.5, normalizedLog(l)*31.0),
                    vec3<f32>(0.0),vec3<f32>(last));
  let f = fract(point);
  var result = vec2<f32>(0.0);
  for (var i = 0u; i < 8u; i++) {
    let corner = (vec3<u32>(i) >> vec3<u32>(0u,1u,2u)) & vec3<u32>(1u);
    let weights = select(1.0-f,f,corner != vec3<u32>(0u));
    let index = cellIndex(min(vec3<u32>(point) + corner,last), dims);
    result += cells[index] * (weights.x * weights.y * weights.z);
  }
  return result;
}

@fragment fn apply_local(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let color = textureLoad(source,vec2<i32>(p.xy),0);
  let uv = p.xy / vec2<f32>(textureDimensions(source));
  let logLum = sceneLog(color);
  let pair = sampleGrid(uv,logLum);
  // The half-resolution grid can miss an isolated bright pixel. With no blur,
  // its fallback is zero log luminance, equivalent to sampling a black texture.
  var low = 0.0;
  if (params.contrast.w > 0.0) {
    low = textureSampleLevel(blurred,linearClamp,uv,0.0).r;
  }
  var bilateral = low;
  if (pair.y >= 0.001) { bilateral = pair.x / pair.y; }
  let base = mix(bilateral,low,params.contrast.w);
  let exposure = params.exposure.y * candidate.x;
  if (exposure <= 0.0) { return color; }
  let centered = base + log2(exposure) - (log2(0.18) + params.exposure.z + params.exposure.w);
  let scale = select(params.contrast.y,params.contrast.x,centered > 0.0);
  // Zero thresholds. Subtract the original log signal before exponentiating.
  let gain = exp2(centered * (scale - 1.0) + (logLum - base) * (params.contrast.z - 1.0));
  return vec4<f32>(color.rgb * gain,color.a);
}
