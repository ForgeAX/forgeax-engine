// Built-in GPU Toksvig / LEADR Normal + ORM Co-Mipmap Downsample (`forgeax::proc-toksvig-mip`).
// Reads 2x2 parent texels from mip L-1 of `normal` and `orm` (R=AO, G=Roughness, B=Metallic),
// averages un-normalized tangent normals to measure sub-texel normal variance (1 - |N_avg|) / |N_avg|,
// widens GGX roughness to preserve grazing/distant specular energy without aliasing or sparkling,
// and emits re-normalized `normal` + variance-conserved `orm` via 2-target MRT.

@group(0) @binding(0) var prevNormal : texture_2d<f32>;
@group(0) @binding(1) var prevOrm : texture_2d<f32>;

struct ToksvigMipOut {
  @location(0) normal : vec4<f32>,
  @location(1) orm : vec4<f32>,
};

fn _procDecodeNormal(raw : vec4<f32>) -> vec3<f32> {
  let n = raw.xyz * 2.0 - vec3<f32>(1.0);
  let len = length(n);
  return select(vec3<f32>(0.0, 0.0, 1.0), n / max(len, 1e-5), len > 1e-5);
}

@fragment
fn fs_toksvig_mip(@builtin(position) position : vec4<f32>) -> ToksvigMipOut {
  let prevSize = vec2<i32>(textureDimensions(prevNormal, 0));
  let base = vec2<i32>(position.xy) * 2;

  let p00 = min(base + vec2<i32>(0, 0), prevSize - vec2<i32>(1));
  let p10 = min(base + vec2<i32>(1, 0), prevSize - vec2<i32>(1));
  let p01 = min(base + vec2<i32>(0, 1), prevSize - vec2<i32>(1));
  let p11 = min(base + vec2<i32>(1, 1), prevSize - vec2<i32>(1));

  let n00 = _procDecodeNormal(textureLoad(prevNormal, p00, 0));
  let n10 = _procDecodeNormal(textureLoad(prevNormal, p10, 0));
  let n01 = _procDecodeNormal(textureLoad(prevNormal, p01, 0));
  let n11 = _procDecodeNormal(textureLoad(prevNormal, p11, 0));

  let o00 = textureLoad(prevOrm, p00, 0);
  let o10 = textureLoad(prevOrm, p10, 0);
  let o01 = textureLoad(prevOrm, p01, 0);
  let o11 = textureLoad(prevOrm, p11, 0);

  let nAvg = (n00 + n10 + n01 + n11) * 0.25;
  let r = clamp(length(nAvg), 0.001, 1.0);
  let nOut = select(vec3<f32>(0.0, 0.0, 1.0), nAvg / r, r > 0.001);

  // Average GGX alpha^2 (where alpha = roughness^2) and add Toksvig normal variance 0.5 * (1 - r) / r.
  let r00 = clamp(o00.g, 0.04, 1.0);
  let r10 = clamp(o10.g, 0.04, 1.0);
  let r01 = clamp(o01.g, 0.04, 1.0);
  let r11 = clamp(o11.g, 0.04, 1.0);
  let a2Avg = (pow(r00, 4.0) + pow(r10, 4.0) + pow(r01, 4.0) + pow(r11, 4.0)) * 0.25;
  let toksvigVar = clamp((1.0 - r) / max(r, 0.05), 0.0, 2.0);
  let a2New = clamp(a2Avg + 0.5 * toksvigVar, 0.00000256, 1.0);
  let roughOut = clamp(pow(a2New, 0.25), 0.04, 1.0);

  let aoOut = (o00.r + o10.r + o01.r + o11.r) * 0.25;
  let metalOut = (o00.b + o10.b + o01.b + o11.b) * 0.25;

  var out : ToksvigMipOut;
  out.normal = vec4<f32>(nOut * 0.5 + vec3<f32>(0.5), 1.0);
  out.orm = vec4<f32>(aoOut, roughOut, metalOut, 1.0);
  return out;
}
