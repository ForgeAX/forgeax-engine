// Fair-weather cumulus: a 2D weather field decides where clouds stand, a height
// profile gives flat bases and domed tops, and 3D noise erodes the edges.
fn cloudHash(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn cloudNoise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(cloudHash(i), cloudHash(i + vec3f(1.0, 0.0, 0.0)), u.x);
  let b = mix(cloudHash(i + vec3f(0.0, 1.0, 0.0)), cloudHash(i + vec3f(1.0, 1.0, 0.0)), u.x);
  let c = mix(cloudHash(i + vec3f(0.0, 0.0, 1.0)), cloudHash(i + vec3f(1.0, 0.0, 1.0)), u.x);
  let d = mix(cloudHash(i + vec3f(0.0, 1.0, 1.0)), cloudHash(i + vec3f(1.0, 1.0, 1.0)), u.x);
  return mix(mix(a, b, u.y), mix(c, d, u.y), u.z);
}

fn cloudFbm(p: vec3f, octaves: i32) -> f32 {
  var sum = 0.0;
  var amplitude = 0.5;
  var q = p;
  for (var i = 0; i < octaves; i++) {
    sum += amplitude * cloudNoise(q);
    q = q * 2.03 + vec3f(17.1, 3.7, 9.2);
    amplitude *= 0.5;
  }
  return sum;
}

// The towering cumulus the picture of shot 1 places behind the far range: world (x, z) of
// each cell's middle, its radius in metres and how tall it grows (0 to 1 of the layer).
// Round 37: re-placed for the round 35 eye (-145, -146.2) and view (8.95 degrees); the old
// cells were set for the view at 42.6 degrees and left the left half of the sky empty.
// Bearings 27, 20, 11 and 3 degrees left of the view axis, 7, 15 and 21 right, 13 to 17 km
// out, so the bases sit behind the summits and the heads leave the top of the frame. The
// sun (28 degrees right) stands in clear sky beyond them.
const CLOUD_COUNT = 7;
const CLOUD_CELLS = array<vec4f, 7>(
  vec4f(12215.2, -4174.2, 1000.0, 0.55),
  vec4f(14576.9, -3021.2, 1500.0, 0.85),
  vec4f(16344.4, -736.4, 1750.0, 1.0),
  vec4f(13779.6, 1305.0, 1100.0, 0.7),
  vec4f(14758.3, 4113.2, 1600.0, 0.95),
  vec4f(12192.7, 5334.0, 1300.0, 0.8),
  vec4f(14584.8, 8340.9, 1200.0, 0.6),
);

fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let p = context.positionMeters - context.windOffsetMeters;
  let h = context.heightFraction;
  let none = CloudMediumSample(0.0, vec3f(0.97), vec3f(0.0), 1.0);
  // Fair weather: the sky overhead is clear and the cumulus stand off over the far ranges,
  // where the eye sees their sides and lit tops rather than flat bases.
  let range = length(context.cameraRelativeMeters.xz);
  let far = smoothstep(5000.0, 9000.0, range);
  if (far <= 0.0) { return none; }
  // Ragged outlines: the distance to a cell's middle wanders by a quarter of its radius.
  let wobble = (cloudFbm(vec3f(p.xz * 0.00055, 3.0), 3) - 0.47) * 0.9;
  // Each cell's height is blended by a soft weight on its coverage. Taking the height of the
  // single strongest cell switched it across the vertical plane where two cells are equally
  // strong, and printed a lit rectangle with a flat top into the sky (round 30, frame
  // x 545-600, y 80-150): a hard step in the profile's top along that plane.
  var core = 0.0;
  var tallSum = 0.0;
  var weightSum = 1e-4;
  var cells = CLOUD_CELLS;
  for (var i = 0; i < CLOUD_COUNT; i++) {
    let c = cells[i];
    let w = 1.0 - (length(p.xz - c.xy) / c.z + wobble);
    core = max(core, w);
    let k = exp(clamp(w, -1.0, 1.5) * 8.0);
    tallSum += k * c.w;
    weightSum += k;
  }
  // Small fair-weather cumulus scattered elsewhere, only where the weather is strongest.
  let weather = cloudFbm(vec3f(p.xz * 0.00042, 0.0), 4);
  let threshold = mix(0.62, 0.36, params.coverage);
  let small = (weather - threshold) * 4.0 * smoothstep(9000.0, 13000.0, range);
  core = max(core, small);
  let ks = exp(clamp(small, -1.0, 1.5) * 8.0);
  // Clear sky where no cell reaches: there the old code kept height 0.
  let tall = (tallSum + ks * 0.4) / (weightSum + ks) * smoothstep(0.0, 0.06, core);
  // Clear sky about the sun's bearing from the shot-1 eye (azimuth 37.35 degrees from +X
  // toward +Z, time-of-day.ts), so the disc and its bloom stand free instead of inside a cloud.
  let bearing = atan2(p.z + 146.2, p.x + 145.0);
  let gap = smoothstep(0.06, 0.12, abs(bearing - 0.6519));
  core = core * far * gap;
  // Towers narrow toward the top: cauliflower heads on a flat base, not a slab. Billows a
  // kilometre across push the outline in and out, so the silhouette is a stack of domes.
  let heads = (cloudFbm(p * 0.0008 + vec3f(0.0, 7.0, 0.0), 3) - 0.44) * 1.3
    + (cloudFbm(p * 0.0022 + vec3f(3.0, 1.0, 5.0), 3) - 0.44) * 0.7
    + (cloudFbm(p * 0.0052 + vec3f(9.0, 4.0, 2.0), 2) - 0.45) * 0.3;
  // Upright towers that round off only in their upper third.
  let taper = core - 0.5 * smoothstep(0.3, 1.0, h / max(tall, 0.2)) + heads * smoothstep(0.0, 0.12, h);
  if (taper <= -0.05) { return none; }
  let base = smoothstep(0.0, 0.035, h);
  let top = tall * mix(0.6, 1.0, smoothstep(0.0, 0.4, core));
  let profile = base * (1.0 - smoothstep(top * 0.7, top, h));
  var shape = smoothstep(-0.04, 0.12, taper) * profile;
  if (shape <= 0.001) { return none; }
  // Billows: erode more toward the top and the sides than at the base.
  let billow = cloudFbm(p * 0.0012 + vec3f(0.0, h * 1.3, 0.0), 5);
  let wisps = cloudFbm(p * 0.0045, 3);
  let erosion = mix(0.28, 0.72, h) * (1.0 - billow) + 0.14 * (1.0 - wisps);
  // A narrow ramp keeps billows crisp: a wide one turns the cloud into a soft blob.
  shape = smoothstep(erosion, erosion + 0.09, shape);
  // Denser cores toward the top of a cell, as in real cumulus.
  let extinction = params.density * shape * mix(0.6, 1.0, h);
  return CloudMediumSample(extinction, vec3f(0.97), vec3f(0.0), 1.0);
}
