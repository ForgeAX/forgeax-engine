#define_import_path forgeax::water_surf_foam

struct Settings {
  seed: f32,
  _textureSize: vec2<f32>,
};

@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var reliefTexture: texture_2d<f32>;

fn latticeHash(cell: vec2<i32>, period: vec2<i32>, salt: u32) -> f32 {
  let wrapped = vec2<u32>((cell % period + period) % period);
  var bits = (wrapped.x * 1597334677u) ^ (wrapped.y * 3812015801u)
    ^ ((u32(settings.seed) + salt) * 2798796415u);
  bits = (bits ^ (bits >> 16u)) * 2246822519u;
  bits = (bits ^ (bits >> 13u)) * 3266489917u;
  return f32((bits ^ (bits >> 16u)) & 0x00ffffffu) / 16777216.0;
}

fn noise(uv: vec2<f32>, period: vec2<i32>, salt: u32) -> f32 {
  let point = uv * vec2<f32>(period);
  let cell = vec2<i32>(floor(point));
  let fraction = fract(point);
  let blend = fraction * fraction * (3.0 - 2.0 * fraction);
  let a = latticeHash(cell, period, salt);
  let b = latticeHash(cell + vec2<i32>(1, 0), period, salt);
  let c = latticeHash(cell + vec2<i32>(0, 1), period, salt);
  let d = latticeHash(cell + vec2<i32>(1, 1), period, salt);
  return mix(mix(a, b, blend.x), mix(c, d, blend.x), blend.y) - 0.5;
}

fn gradientAt(cell: vec2<i32>, period: vec2<i32>, salt: u32, offset: vec2<f32>) -> f32 {
  let angle = 6.2831853 * latticeHash(cell, period, salt);
  return dot(vec2<f32>(cos(angle), sin(angle)), offset);
}

fn gradientNoise(uv: vec2<f32>, period: vec2<i32>, salt: u32) -> f32 {
  let point = uv * vec2<f32>(period);
  let cell = vec2<i32>(floor(point));
  let t = fract(point);
  let blend = t * t * t * (t * (6.0 * t - 15.0) + 10.0);
  let a = gradientAt(cell, period, salt, t);
  let b = gradientAt(cell + vec2<i32>(1, 0), period, salt, t - vec2<f32>(1.0, 0.0));
  let c = gradientAt(cell + vec2<i32>(0, 1), period, salt, t - vec2<f32>(0.0, 1.0));
  let d = gradientAt(cell + vec2<i32>(1, 1), period, salt, t - vec2<f32>(1.0, 1.0));
  return 1.10 * mix(mix(a, b, blend.x), mix(c, d, blend.x), blend.y);
}

// The curl of a periodic potential stretches the floating sheet without producing parallel rows.
fn current(uv: vec2<f32>) -> vec2<f32> {
  let period = vec2<i32>(13, 11);
  let point = uv * vec2<f32>(period);
  let cell = vec2<i32>(floor(point));
  let t = fract(point);
  let weight = t * t * t * (t * (6.0 * t - 15.0) + 10.0);
  let derivative = 30.0 * t * t * (1.0 - t) * (1.0 - t);
  let a = latticeHash(cell, period, 117u);
  let b = latticeHash(cell + vec2<i32>(1, 0), period, 117u);
  let c = latticeHash(cell + vec2<i32>(0, 1), period, 117u);
  let d = latticeHash(cell + vec2<i32>(1, 1), period, 117u);
  let dx = (f32(period.x) / 12.0) * derivative.x * mix(b - a, d - c, weight.y);
  let dy = (f32(period.y) / 12.0) * derivative.y * mix(c - a, d - b, weight.x);
  return vec2<f32>(dy, -dx);
}

// Smooth transport shears long sheets while preserving the local bubble shapes.
fn drifted(uv: vec2<f32>) -> vec2<f32> {
  let front = noise(uv, vec2<i32>(6, 7), 1117u);
  let cross = noise(uv, vec2<i32>(6, 9), 1123u);
  return uv + vec2<f32>(0.074 * front + 0.020 * cross, 0.053 * cross - 0.018 * front);
}

fn swashHeight(uv: vec2<f32>, flow: vec2<f32>) -> f32 {
  let bend = noise(flow, vec2<i32>(17, 26), 1139u);
  return 0.54 * noise(flow, vec2<i32>(13, 21), 1151u)
    + 0.68 * gradientNoise(flow, vec2<i32>(24, 41), 1153u)
    + 0.43 * gradientNoise(flow + 0.008 * current(flow), vec2<i32>(45, 71), 1163u)
    + 0.10 * gradientNoise(uv + 0.01 * bend, vec2<i32>(91, 138), 1169u);
}

// Radius and optical thickness vary independently in the capillary fringe.
fn filmCells(uv: vec2<f32>, period: vec2<i32>, salt: u32) -> vec2<f32> {
  let point = uv * vec2<f32>(period);
  let cell = vec2<i32>(floor(point));
  let p = fract(point);
  var open = 0.0;
  var thickness = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let shift = vec2<i32>(x, y);
      let index = cell + shift;
      let center = vec2<f32>(latticeHash(index, period, salt), latticeHash(index, period, salt + 2u));
      let radius = mix(0.15, 0.59, pow(latticeHash(index, period, salt + 4u), 1.7));
      let delta = (p - vec2<f32>(shift) - (0.13 + 0.74 * center)) / radius;
      let along = delta.x + 0.39 * delta.y;
      let r = length(vec2<f32>(along, delta.y * (0.54 + center.y * 0.51)));
      let shape = 0.44 * noise(uv + 0.034 * center, period * vec2<i32>(3, 3), salt + 8u);
      let occupancy = smoothstep(0.11, 0.95, latticeHash(index, period, salt + 12u));
      open = max(open, occupancy * (1.0 - smoothstep(0.44, 0.89, r + shape)));
      let rim = 1.0 - smoothstep(0.073, 0.41, abs(r + shape - 0.97));
      thickness = max(thickness, occupancy * rim * smoothstep(-0.9, 0.4, delta.y + shape));
    }
  }
  return vec2<f32>(open, thickness);
}

@fragment fn surfFoamRelief(@builtin(position) pixel: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = pixel.xy / settings._textureSize;
  let flow = drifted(uv);
  let streak = noise(flow, vec2<i32>(10, 26), 1193u);
  let wake = noise(flow, vec2<i32>(4, 7), 1201u);
  let roll = noise(flow, vec2<i32>(10, 17), 1213u);
  let fracture = noise(flow, vec2<i32>(31, 47), 1217u);
  let rip = gradientNoise(flow + 0.005 * current(flow), vec2<i32>(39, 69), 1223u);
  let cloud = 1.28 * wake + 0.44 * roll + 0.41 * streak + 0.56 * fracture;
  let spray = noise(flow + 0.012 * current(flow), vec2<i32>(23, 68), 1357u);
  let scatterField = gradientNoise(flow, vec2<i32>(63, 103), 1481u);
  let mass = cloud + 0.38 * rip + 0.33 * spray + 0.14 * scatterField;
  let solid = smoothstep(-0.29, -0.063, mass);
  let spread = smoothstep(-0.37, -0.19, mass);
  let weave = noise(flow, vec2<i32>(58, 112), 1229u);
  let grain = gradientNoise(uv, vec2<i32>(154, 191), 1231u);
  let silt = gradientNoise(flow, vec2<i32>(265, 231), 1237u);
  let fringe = spread * (1.0 - solid);
  let lace = 1.0 - smoothstep(0.024, 0.16, abs(rip + 0.65 * weave + 0.32 * grain));
  let cell = filmCells(flow, vec2<i32>(53, 73), 1249u);
  let localSolidity = smoothstep(-0.02, 0.25, roll + 0.55 * fracture);
  let fringeVariation = smoothstep(-0.12, 0.22, 0.66 * weave + 0.80 * grain + 0.34 * scatterField);
  let openCell = smoothstep(0.02, 0.20, grain + 0.43 * weave);
  let scatter = 1.0 - 0.28 * openCell * (1.0 - localSolidity);
  let islands = smoothstep(0.14, 0.32, 0.69 * weave + 0.42 * scatterField + 0.47 * grain);
  let foam = scatter * solid * (0.86 + 0.12 * localSolidity)
    + fringe * (0.018 + 0.23 * lace * fringeVariation + 0.23 * islands);
  let holes = fringe * cell.x * (1.0 - localSolidity * 0.59);
  let coverage = min(1.0, foam * (1.0 - 0.75 * holes) + 0.068 * cell.y * fringe * fringeVariation);
  let steep = smoothstep(-0.22, 0.33, roll * 0.70 + streak + 0.12 * rip);
  let worn = smoothstep(-0.31, 0.38, streak + 0.70 * weave);
  let packed = smoothstep(-0.25, 0.29, noise(flow, vec2<i32>(11, 29), 1301u) + 0.57 * fracture);
  let flecks = gradientNoise(flow + 0.0025 * current(flow), vec2<i32>(133, 187), 1321u);
  let foamyLip = smoothstep(0.38, 0.83, solid) * (1.0 - smoothstep(0.80, 1.0, solid));
  let foamHeight = solid * (0.038 + 0.072 * steep + 0.16 * localSolidity * weave)
    + foamyLip * 0.12 * fringeVariation
    + solid * (0.16 * fracture + mix(0.054, 0.15, packed) * grain + 0.099 * silt)
    + 0.063 * fringe * cell.y;
  let wetFoam = 0.44 + 0.14 * lace + 0.16 * weave;
  let airy = 0.59 + 0.10 * steep + mix(0.20, 0.45, packed) * grain
    + mix(0.11, 0.34, packed) * silt + 0.12 * fracture + 0.10 * flecks;
  let clusters = smoothstep(-0.18, 0.31, fracture + 0.41 * rip + 0.21 * weave);
  let microBubbles = smoothstep(0.04, 0.44, grain + 0.59 * silt + 0.17 * flecks);
  let gradients = noise(flow + 0.008 * current(flow), vec2<i32>(25, 42), 1439u);
  let pore = smoothstep(0.16, 0.37, 0.47 * silt - grain + 0.27 * scatterField);
  let airyLit = airy + 0.08 * clusters + 0.096 * microBubbles * clusters
    + 0.16 * gradients - 0.13 * pore * (1.0 - packed);
  let albedo = mix(wetFoam, airyLit, smoothstep(0.01, 0.58, solid)) - 0.055 * worn;
  return vec4<f32>(swashHeight(uv, flow), foamHeight, coverage, albedo);
}

fn reliefAt(pixel: vec2<i32>, size: vec2<i32>) -> vec4<f32> {
  return textureLoad(reliefTexture, ((pixel % size) + size) % size, 0);
}

// The transmitted light comes from two sides of the same eroded bathymetry.
fn stoneHeight(uv: vec2<f32>) -> f32 {
  let low = noise(uv, vec2<i32>(16, 27), 1423u);
  let mid = noise(uv, vec2<i32>(31, 55), 1427u);
  let high = noise(uv, vec2<i32>(75, 91), 1429u);
  let plate = low + 0.58 * mid + 0.25 * high;
  return 0.55 * smoothstep(-0.28, 0.16, plate) + 0.24 * mid + 0.13 * high;
}
fn rockLight(uv: vec2<f32>, direction: vec2<f32>) -> f32 {
  let dx = stoneHeight(uv + vec2<f32>(0.0025, 0.0)) - stoneHeight(uv - vec2<f32>(0.0025, 0.0));
  let dy = stoneHeight(uv + vec2<f32>(0.0, 0.0025)) - stoneHeight(uv - vec2<f32>(0.0, 0.0025));
  let normal = normalize(vec3<f32>(-2.4 * dx, -2.4 * dy, 1.0));
  let diffuse = max(dot(normal, normalize(vec3<f32>(direction, 0.47))), 0.0);
  let grain = noise(uv, vec2<i32>(169, 201), 1433u);
  let sediment = smoothstep(-0.32, 0.22, stoneHeight(uv) - 0.24 + 0.32 * grain);
  return max(0.0, (0.14 + 0.68 * diffuse) * (0.60 + 0.40 * sediment) + 0.24 * grain);
}

@fragment fn surfFoamMask(@builtin(position) pixel: vec4<f32>) -> @location(0) vec4<f32> {
  let position = vec2<i32>(pixel.xy);
  let size = vec2<i32>(textureDimensions(reliefTexture));
  let sample = reliefAt(position, size);
  let uv = pixel.xy / vec2<f32>(size);
  let dx = reliefAt(position + vec2<i32>(1, 0), size).rg
    - reliefAt(position - vec2<i32>(1, 0), size).rg;
  let dy = reliefAt(position + vec2<i32>(0, 1), size).rg
    - reliefAt(position - vec2<i32>(0, 1), size).rg;
  let slope = vec2<f32>(dx.r, dy.r);
  let wetFlow = drifted(uv);
  let ripple = 0.18 * vec2<f32>(
    gradientNoise(wetFlow, vec2<i32>(81, 91), 1487u),
    gradientNoise(wetFlow, vec2<i32>(61, 119), 1489u),
  );
  let waterNormal = normalize(vec3<f32>(-0.63 * slope - ripple, 1.0));
  let foamNormal = normalize(vec3<f32>(-0.20 * slope - 1.67 * vec2<f32>(dx.g, dy.g), 1.0));
  let view = normalize(vec3<f32>(0.21, 1.15, 1.0));
  let sun = normalize(vec3<f32>(-0.19, -0.88, 0.86));
  let spec = reflect(-view, waterNormal);
  let reflectedSky = 0.22 + 0.20 * pow(max(spec.z, 0.0), 0.76)
    + 0.34 * pow(max(dot(spec, normalize(vec3<f32>(0.21, -0.83, 0.68))), 0.0), 9.0);
  let fresnel = 0.0204 + 0.9796 * pow(1.0 - max(0.07, dot(waterNormal, view)), 5.0);
  let refracted = refract(-view, waterNormal, 0.752);
  let rockUv = drifted(uv + 0.014 * refracted.xy / max(0.6, -refracted.z));
  let lightGate = smoothstep(-0.20, 0.36, noise(uv, vec2<i32>(8, 13), 1291u));
  let bedRock = rockLight(rockUv, sun.xy);
  let sediment = noise(rockUv, vec2<i32>(117, 151), 1453u);
  let scatter = smoothstep(-0.31, 0.36, sediment + 0.42 * noise(rockUv, vec2<i32>(43, 59), 1459u));
  let shoal = noise(uv, vec2<i32>(9, 12), 1399u);
  let depth = smoothstep(-0.37, 0.48, shoal + 0.34 * noise(uv, vec2<i32>(19, 33), 1409u));
  let glow = 0.051 + 0.035 * (1.0 - depth);
  let skyReflection = 0.48 * reflectedSky * fresnel;
  let halfSun = vec3<f32>(sun.xy * 0.76, 0.80);
  let crown = max(dot(spec, normalize(halfSun)), 0.0);
  let glints = smoothstep(-0.19, 0.26, noise(uv, vec2<i32>(19, 29), 1447u)
    + 0.51 * noise(uv, vec2<i32>(51, 79), 1451u));
  let sunReflection = 0.027 * pow(crown, 19.0)
    + (0.024 + 0.32 * glints * lightGate) * pow(crown, 69.0);
  let shiftedSky = max(0.0, dot(spec, normalize(vec3<f32>(0.05, -0.79, 0.61))));
  let through = glow + 0.27 * (0.80 * bedRock + 0.20 * scatter) * exp(-2.4 * depth)
    + (0.025 + 0.038 * lightGate) * pow(shiftedSky, 10.0);
  let canopy = reliefAt(position + vec2<i32>(-3, -1), size).b;
  let edgeShade = 1.0 - 0.14 * canopy * (1.0 - sample.b);
  let water = skyReflection + sunReflection + through * edgeShade;
  let light = max(dot(foamNormal, sun), 0.0);
  let edge = reliefAt(position + vec2<i32>(-2, -3), size);
  let shadowElevation = edge.g - sample.g + 0.35 * (edge.b - sample.b);
  let diffuse = 0.50 + 0.78 * light * (1.0 - 0.56 * smoothstep(0.10, 0.53, shadowElevation));
  let shine = pow(max(dot(reflect(-view, foamNormal), sun), 0.0), 28.0);
  let films = smoothstep(0.18, 0.55, sample.b) * (1.0 - smoothstep(0.61, 0.91, sample.b));
  let foam = sample.a * diffuse + 0.012 * shine + 0.24 * films * sunReflection;
  return vec4<f32>(vec3<f32>(clamp(mix(water, foam, sample.b), 0.0, 1.0)), 1.0);
}
