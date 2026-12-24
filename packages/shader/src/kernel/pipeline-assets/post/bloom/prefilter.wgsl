
struct BloomPrefilterUniform {
  // x = threshold (< 0 bypasses threshold), y = smoothWidth, z = invInputWidth, w = invInputHeight
  params0: vec4<f32>,
  // x = packed (rg11b10ufloat), y = useKaris13Tap, z = clampMax (65504.0), w = halfResInput
  params1: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_prefilter: BloomPrefilterUniform;
__FX_TPL_0__
__FX_TPL_1__

fn bloomKarisLuma(color: vec3<f32>) -> f32 {
  return min(dot(color, vec3<f32>(0.2126, 0.7152, 0.0722)), u_prefilter.params1.z);
}

fn bloomKarisBox(a: vec3<f32>, b: vec3<f32>, c: vec3<f32>, d: vec3<f32>) -> vec3<f32> {
  let avg = (a + b + c + d) * 0.25;
  return avg / (1.0 + bloomKarisLuma(avg));
}

fn bloomKarisWeight(a: vec3<f32>, b: vec3<f32>, c: vec3<f32>, d: vec3<f32>) -> f32 {
  let avg = (a + b + c + d) * 0.25;
  return 1.0 / (1.0 + bloomKarisLuma(avg));
}

fn sampleClampedBloomInput(uv: vec2<f32>) -> vec3<f32> {
  let raw = textureSampleLevel(t_src, s_src, uv, 0.0).rgb;
  return clamp(raw, vec3<f32>(0.0), vec3<f32>(u_prefilter.params1.z));
}

fn bloomPrefilterSample(uv: vec2<f32>, pixelPos: vec2<f32>) -> vec3<f32> {
  if (u_prefilter.params1.y <= 0.5) {
    if (u_prefilter.params1.w > 0.5) {
      let edge = vec2<i32>(textureDimensions(t_src)) - vec2<i32>(1);
      let coord = clamp(vec2<i32>(pixelPos), vec2<i32>(0), edge);
      return clamp(textureLoad(t_src, coord, 0).rgb, vec3<f32>(0.0), vec3<f32>(u_prefilter.params1.z));
    }
    return sampleClampedBloomInput(uv);
  }
  // Jiminez 13-tap Karis-weighted filter (5 overlapping 2x2 groups).
  let dx = vec2<f32>(u_prefilter.params0.z, 0.0);
  let dy = vec2<f32>(0.0, u_prefilter.params0.w);
  let a = sampleClampedBloomInput(uv - dx * 2.0 - dy * 2.0);
  let b = sampleClampedBloomInput(uv - dy * 2.0);
  let c = sampleClampedBloomInput(uv + dx * 2.0 - dy * 2.0);
  let d = sampleClampedBloomInput(uv - dx - dy);
  let e = sampleClampedBloomInput(uv + dx - dy);
  let f = sampleClampedBloomInput(uv - dx * 2.0);
  let g = sampleClampedBloomInput(uv);
  let h = sampleClampedBloomInput(uv + dx * 2.0);
  let i = sampleClampedBloomInput(uv - dx + dy);
  let j = sampleClampedBloomInput(uv + dx + dy);
  let k = sampleClampedBloomInput(uv - dx * 2.0 + dy * 2.0);
  let l = sampleClampedBloomInput(uv + dy * 2.0);
  let m = sampleClampedBloomInput(uv + dx * 2.0 + dy * 2.0);

  let g0 = bloomKarisBox(d, e, i, j) * 0.5;
  let g1 = bloomKarisBox(a, b, f, g) * 0.125;
  let g2 = bloomKarisBox(b, c, g, h) * 0.125;
  let g3 = bloomKarisBox(f, g, k, l) * 0.125;
  let g4 = bloomKarisBox(g, h, l, m) * 0.125;
  let wSum =
    bloomKarisWeight(d, e, i, j) * 0.5 +
    bloomKarisWeight(a, b, f, g) * 0.125 +
    bloomKarisWeight(b, c, g, h) * 0.125 +
    bloomKarisWeight(f, g, k, l) * 0.125 +
    bloomKarisWeight(g, h, l, m) * 0.125;
  return (g0 + g1 + g2 + g3 + g4) / max(wSum, 1e-5);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let color = bloomPrefilterSample(in.uv, in.pos.xy);
  let packed = u_prefilter.params1.x > 0.5;
  let thresh = u_prefilter.params0.x;
  if (thresh < 0.0) {
    return vec4<f32>(bloomAttachmentColor(color, packed), 1.0);
  }
  let luminance = bloomKarisLuma(color);
  let smoothWidth = u_prefilter.params0.y;
  var weight = select(0.0, 1.0, luminance > thresh);
  if (smoothWidth > 0.0) {
    weight = smoothstep(thresh, thresh + smoothWidth, luminance);
  }
  return vec4<f32>(bloomAttachmentColor(color * weight, packed), 1.0);
}
