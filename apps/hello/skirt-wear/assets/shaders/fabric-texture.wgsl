#define_import_path hello_skirt_wear::fabric_texture

// Single-pass procedural GPU fabric generator.
// Synthesizes tileable sRGB albedo + tangent-space normal maps on the GPU
// for ten distinct weave patterns with zero external image assets.

struct FabricParams {
  colorA: vec4<f32>,
  colorB: vec4<f32>,
  colorC: vec4<f32>,
  _textureSize: vec2<f32>,
  patternKind: f32,
  weaveScale: f32,
  contrast: f32,
  normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: FabricParams;

struct FabricTargets {
  @location(0) albedo: vec4<f32>,
  @location(1) normal: vec4<f32>,
};

const PI: f32 = 3.14159265;
const TAU: f32 = 6.28318530;

fn srgb_to_linear(color: vec3<f32>) -> vec3<f32> {
  return select(
    color / 12.92,
    pow((color + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)),
    color > vec3<f32>(0.04045),
  );
}

fn hash21(cell: vec2<f32>, period: vec2<f32>) -> f32 {
  let wrapped = cell - floor(cell / period) * period;
  let p = fract(wrapped * vec2<f32>(0.1031, 0.1030));
  let q = p + dot(p, p.yx + 33.33);
  return fract((q.x + q.y) * q.x);
}

fn periodic_noise(uv: vec2<f32>, period: vec2<f32>) -> f32 {
  let p = uv * period;
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = hash21(i, period);
  let b = hash21(i + vec2<f32>(1.0, 0.0), period);
  let c = hash21(i + vec2<f32>(0.0, 1.0), period);
  let d = hash21(i + vec2<f32>(1.0, 1.0), period);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Evaluates (srgbColor.rgb, height) for any seamless UV in [0, 1)^2.
fn eval_fabric(rawUv: vec2<f32>) -> vec4<f32> {
  let uv = fract(rawUv);
  let kind = i32(round(params.patternKind));
  // Even integer thread count guarantees exact seamless periodicity across [0, 1).
  let scale = max(4.0, round(params.weaveScale * 0.5) * 2.0);
  let cA = params.colorA.rgb;
  let cB = params.colorB.rgb;
  let cC = params.colorC.rgb;
  let k = params.contrast;

  let slub = periodic_noise(uv, vec2<f32>(scale * 0.5, scale * 2.0)) - 0.5;
  let micro = periodic_noise(uv, vec2<f32>(scale * 2.0, scale * 2.0)) - 0.5;

  // Smooth C1 plain-weave base (no step discontinuities at cell borders).
  let phaseX = uv.x * scale * PI;
  let phaseY = uv.y * scale * PI;
  let warpProfile = 0.5 - 0.5 * cos(phaseX * 2.0);
  let weftProfile = 0.5 - 0.5 * cos(phaseY * 2.0);
  let crossWave = sin(phaseX) * sin(phaseY);
  let warpH = warpProfile * (0.65 + 0.35 * crossWave);
  let weftH = weftProfile * (0.65 - 0.35 * crossWave);
  let warpMask = smoothstep(-0.35, 0.35, warpH - weftH);
  let plainH = mix(weftH, warpH, warpMask);
  let plainColor = mix(cB, cA, warpMask);

  if (kind == 0) {
    // 0: Plain weave (ivory linen / cotton).
    let col = plainColor * (1.0 + slub * 0.08 * k + (plainH - 0.5) * 0.16 * k);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), plainH + micro * 0.08);
  }

  if (kind == 1) {
    // 1: 2x2 diagonal twill (blue twill / denim).
    let diag = 0.5 + 0.5 * sin((uv.x + uv.y) * scale * PI * 0.5);
    let h = mix(weftH * 0.85, warpH, diag) * 0.65 + diag * 0.35;
    let thread = mix(cB, cA, smoothstep(0.3, 0.7, diag));
    let col = thread * (0.94 + 0.14 * diag * k + slub * 0.10 * k);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h + micro * 0.05);
  }

  if (kind == 2) {
    // 2: Diamond quilted fabric.
    let qScale = max(2.0, round(scale * 0.25));
    let q = uv * qScale;
    let d1 = abs(fract(q.x + q.y) - 0.5);
    let d2 = abs(fract(q.x - q.y) - 0.5);
    let seamDist = min(d1, d2);
    let stitch = 1.0 - smoothstep(0.015, 0.045, seamDist);
    let puff = smoothstep(0.0, 0.35, seamDist);
    let h = puff * 0.82 - stitch * 0.35 + plainH * 0.14;
    let col = mix(cA * (0.86 + 0.22 * puff * k), cB, stitch * 0.65) + vec3<f32>(micro * 0.03);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
  }

  if (kind == 3) {
    // 3: 2x2 basket weave (linen / canvas).
    let bx = uv.x * scale * 0.5 * PI;
    let by = uv.y * scale * 0.5 * PI;
    let bCross = sin(bx) * sin(by);
    let pairX = 0.5 - 0.5 * cos(bx * 4.0);
    let pairY = 0.5 - 0.5 * cos(by * 4.0);
    let bMask = smoothstep(-0.35, 0.35, bCross);
    let h = mix(pairY * 0.85, pairX, bMask) * (0.7 + 0.3 * abs(bCross));
    let col = mix(cB, cA, bMask) * (0.90 + 0.20 * h * k + slub * 0.08);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h + micro * 0.05);
  }

  if (kind == 4) {
    // 4: Ribbed knit (interlocking V-stitch loops).
    let kp = vec2<f32>(uv.x * scale, uv.y * scale * 1.5);
    let kf = fract(kp);
    let side = abs(kf.x - 0.5) * 2.0;
    let loopPhase = fract(kf.y + side * 0.48);
    let yarn = sin(side * PI) * (0.45 + 0.55 * sin(loopPhase * PI));
    let rib = 0.5 + 0.5 * cos(uv.x * scale * PI);
    let h = yarn * 0.72 + rib * 0.28 + micro * 0.08;
    let col = mix(cB, cA, clamp(yarn * 0.85 + 0.15, 0.0, 1.0)) * (0.9 + 0.18 * rib * k);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
  }

  if (kind == 5) {
    // 5: Fine warp-faced silk satin (sleek micro-rib luster without blotchy noise).
    let warpRib = 0.5 + 0.5 * cos(uv.x * scale * TAU);
    let satinShift = 0.5 + 0.5 * sin((uv.x * 2.0 + uv.y * 5.0) * scale * 0.5 * PI);
    let microSheen = periodic_noise(uv, vec2<f32>(scale * 2.0, scale * 0.5)) - 0.5;
    let h = 0.5 + (warpRib - 0.5) * 0.16 + (satinShift - 0.5) * 0.08 + microSheen * 0.04;
    let thread = mix(cB, cA, 0.55 + 0.35 * warpRib);
    let col = mix(thread, cC, satinShift * 0.14 * k) * (0.98 + microSheen * 0.05 * k);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
  }

  if (kind == 6) {
    // 6: Woven gingham / check pattern.
    let cScale = max(2.0, round(scale * 0.25));
    let cf = fract(uv * cScale);
    let bandX = step(0.5, cf.x);
    let bandY = step(0.5, cf.y);
    let stripeSum = bandX + bandY;
    var tint = cA;
    if (stripeSum > 1.5) {
      tint = cC;
    } else if (stripeSum > 0.5) {
      tint = cB;
    }
    let col = tint * (0.90 + 0.18 * plainH * k + micro * 0.04);
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), plainH * 0.85 + micro * 0.08);
  }

  if (kind == 7) {
    // 7: Fine open gauze / chiffon voile.
    let threadMask = max(warpProfile, weftProfile);
    let h = plainH * 0.65 + 0.2;
    let col = mix(cB, cA, threadMask) * (0.95 + slub * 0.05);
    return vec4<f32>(clamp(col, vec3<f32>(0.04), vec3<f32>(0.99)), h);
  }

  if (kind == 8) {
    // 8: Coarse wool tweed (herringbone + flecked yarn).
    let zig = floor(uv.x * scale * 0.25);
    let dir = select(-1.0, 1.0, ((i32(zig) % 2 + 2) % 2) == 0);
    let wave = 0.5 + 0.5 * sin((uv.x * dir + uv.y) * scale * PI * 0.6);
    let fleck = step(0.84, periodic_noise(uv, vec2<f32>(scale * 1.5, scale * 1.5)));
    let baseCol = mix(cB, cA, wave * 0.75 + 0.25 * plainH);
    let col = mix(baseCol, cC, fleck * 0.55) * (0.92 + slub * 0.12 * k);
    let h = wave * 0.5 + plainH * 0.35 + fleck * 0.15;
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
  }

  if (kind == 9) {
    // 9: Classic Scottish tartan plaid.
    let tScale = max(2.0, round(scale * 0.2));
    let tf = fract(uv * tScale);
    let wideX = smoothstep(0.02, 0.0, abs(tf.x - 0.25) - 0.12);
    let wideY = smoothstep(0.02, 0.0, abs(tf.y - 0.25) - 0.12);
    let pinX = smoothstep(0.015, 0.0, abs(tf.x - 0.72) - 0.025);
    let pinY = smoothstep(0.015, 0.0, abs(tf.y - 0.72) - 0.025);
    let wide = clamp(wideX * 0.55 + wideY * 0.55, 0.0, 1.0);
    let pin = max(pinX, pinY);
    let twillDiag = 0.5 + 0.5 * sin((uv.x + uv.y) * scale * PI * 0.5);
    var plaid = mix(cA, cB, wide);
    plaid = mix(plaid, cC, pin * 0.9);
    let col = plaid * (0.88 + 0.20 * (plainH * 0.6 + twillDiag * 0.4) * k);
    let h = plainH * 0.6 + twillDiag * 0.3 + pin * 0.1;
    return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
  }

  // 10: Supple pebble-grain leather (smooth multi-scale organic grain).
  let coarse = periodic_noise(uv, vec2<f32>(scale * 0.5, scale * 0.5));
  let pebble = periodic_noise(uv, vec2<f32>(scale * 1.5, scale * 1.5));
  let pore = periodic_noise(uv, vec2<f32>(scale * 3.0, scale * 3.0));
  let h = coarse * 0.35 + pebble * 0.45 + pore * 0.20;
  let col = mix(cB, cA, smoothstep(0.25, 0.75, pebble * 0.7 + coarse * 0.3));
  return vec4<f32>(clamp(col, vec3<f32>(0.02), vec3<f32>(0.98)), h);
}

@fragment
fn fabricSurface(@builtin(position) position: vec4<f32>) -> FabricTargets {
  let texel = vec2<f32>(1.0) / params._textureSize;
  let uv = position.xy * texel;

  let center = eval_fabric(uv);
  let hx0 = eval_fabric(uv - vec2<f32>(texel.x, 0.0)).a;
  let hx1 = eval_fabric(uv + vec2<f32>(texel.x, 0.0)).a;
  let hy0 = eval_fabric(uv - vec2<f32>(0.0, texel.y)).a;
  let hy1 = eval_fabric(uv + vec2<f32>(0.0, texel.y)).a;

  let dx = (hx1 - hx0) * 0.5 * params.normalStrength * 0.45;
  let dy = (hy1 - hy0) * 0.5 * params.normalStrength * 0.45;
  let n = normalize(vec3<f32>(-dx, -dy, 1.0));

  return FabricTargets(
    vec4<f32>(srgb_to_linear(center.rgb), 1.0),
    vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
  );
}
