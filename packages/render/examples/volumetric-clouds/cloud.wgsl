fn cloudHash21(p: vec2f) -> f32 {
  let q = fract(p * vec2f(123.34, 456.21));
  return fract((q.x + q.y) * (q.x * q.y + 45.32));
}

fn cloudValueNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = cloudHash21(i);
  let b = cloudHash21(i + vec2f(1.0, 0.0));
  let c = cloudHash21(i + vec2f(0.0, 1.0));
  let d = cloudHash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn cloudFbm(p: vec2f) -> f32 {
  let rot = mat2x2f(0.8, 0.6, -0.6, 0.8);
  var q = p;
  var value = 0.0;
  var amp = 0.55;
  for (var i = 0; i < 3; i += 1) {
    value += amp * cloudValueNoise(q);
    q = rot * q * 2.03 + vec2f(17.1, 31.7);
    amp *= 0.5;
  }
  return value;
}

fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let p = (context.positionMeters.xz - context.windOffsetMeters.xz) * 0.00045;
  let broad = cloudFbm(p);
  let fine = cloudValueNoise(p * 4.7 + vec2f(7.3, -11.9)) - 0.5;
  let field = select(broad, broad + 0.24 * fine, detail);
  let cover = smoothstep(0.38, 0.78, field);
  let h = context.heightFraction;
  let envelope = smoothstep(0.05, 0.3, h) * (1.0 - smoothstep(0.7, 0.98, h));
  return CloudMediumSample(params.density * cover * envelope, vec3f(0.95), vec3f(0.0), 1.0);
}
