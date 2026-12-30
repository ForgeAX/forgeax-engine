import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { preprocessWgsl } from '../wgsl-slice-helpers.js';
import { evaluateF32 } from './evaluate-f32.js';

function cpuHeightFogStart(params: {
  originY: number;
  dy: number;
  dist: number;
  density: number;
  falloff: number;
  maxOpacity: number;
  excludeDist: number;
  dirStart?: number;
  dirStrength?: number;
  cutoff?: number;
}) {
  if (params.cutoff !== undefined && params.cutoff > 0 && params.dist > params.cutoff) {
    return { inscatter: 0, transmittance: 1 };
  }
  if (params.excludeDist >= params.dist) {
    return { inscatter: 0, transmittance: 1 };
  }
  const t = params.excludeDist > 0 ? params.excludeDist / params.dist : 0;
  const segOriginY = params.originY + params.dy * t;
  const segDy = params.dy * (1 - t);
  const segDist = params.dist * (1 - t);
  const rho = params.density * Math.exp(-params.falloff * segOriginY);
  const fall = params.falloff * segDy;
  const lineIntegral =
    Math.abs(fall) <= 0.01 * Math.LN2 ? 1 - 0.5 * fall : (1 - Math.exp(-fall)) / fall;
  const shared = rho * lineIntegral;
  const transmittance = Math.max(1 - params.maxOpacity, Math.exp(-shared * segDist));
  const rem = Math.max(0, segDist - (params.dirStart ?? 0));
  const direct =
    (params.dirStrength ?? 0) > 0 && rem > 0
      ? (params.dirStrength ?? 0) * (1 - Math.exp(-shared * rem))
      : 0;
  return { inscatter: 1 - transmittance + direct, transmittance };
}

it('clips exponential height fog at startDistance and recomputes density at the clipped height', async () => {
  const fogWgsl = readFileSync(new URL('../fog.wgsl', import.meta.url), 'utf8');
  const fogCore = fogWgsl.slice(
    fogWgsl.indexOf('struct FogViewParams'),
    fogWgsl.indexOf('fn height_fog('),
  );
  const results = await evaluateF32(
    24,
    `
struct View {
  worldViewProj: mat4x4f,
  cameraPos: vec3f,
  temporalProjection: vec4f,
  fogColorDensity: vec4f,
  fogHeightOpacity: vec4f,
  fogSky: vec4f,
  ssrQuality: vec4f,
  surfaceMipBias: vec4f,
};
${fogCore}
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(1) fn check() {
  var v: View;
  v.worldViewProj = mat4x4f(
    vec4f(1,0,0,0),
    vec4f(0,1,0,0),
    vec4f(0,0,1,1),
    vec4f(0,0,0,0),
  );
  v.cameraPos = vec3f(0.0, 10.0, 0.0);
  v.temporalProjection = vec4f(0.1, 1000.0, 0.0, 0.0);
  v.fogColorDensity = vec4f(1.0, 0.0, 0.0, 0.02);
  v.fogHeightOpacity = vec4f(0.04, 0.85, 0.0, 0.0);
  v.fogSky = vec4f(1.0, 0.0, 0.0, 0.0);
  let lights = HeightFogLights(
    vec4f(0.0, 0.6, 0.8, 1.0),
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 0.0, 1.0),
    vec4f(0.0, 0.0, 0.0, 10.0),
    vec4f(0.5, 0.0, 0.0, 0.0),
  );
  // Ray direction (0, 0.6, 0.8) => worldPos = origin + dir * dist
  let dir = vec3f(0.0, 0.6, 0.8);
  let starts = array<f32, 3>(0.0, 25.0, 100.0);
  // Test 0..2: dist=60 for start=0,25,100
  for (var i = 0u; i < 3u; i++) {
    let s = height_fog_with_start(v, v.cameraPos + dir * 60.0, vec3f(1.0, 0.0, 0.0), lights, starts[i]);
    out[i * 2u] = s.inscatter.r;
    out[i * 2u + 1u] = s.transmittance;
  }
  // Test 3..5: dist=140 for start=0,25,100
  for (var i = 0u; i < 3u; i++) {
    let s = height_fog_with_start(v, v.cameraPos + dir * 140.0, vec3f(1.0, 0.0, 0.0), lights, starts[i]);
    out[(3u + i) * 2u] = s.inscatter.r;
    out[(3u + i) * 2u + 1u] = s.transmittance;
  }
  // Test 6..8: combined volume exclusion (plane depth = 40 => Euclidean dist = 50 on dir=(0,0.6,0.8)) + start=0,25,100
  v.fogSky.z = -40.0;
  for (var i = 0u; i < 3u; i++) {
    let s = height_fog_with_start(v, v.cameraPos + dir * 140.0, vec3f(1.0, 0.0, 0.0), lights, starts[i]);
    out[(6u + i) * 2u] = s.inscatter.r;
    out[(6u + i) * 2u + 1u] = s.transmittance;
  }
  // Test 9..11: analytic-fog height_fog_with_source uses startDistance from surfaceMipBias.x, independent of plane
  v.fogSky.z = 0.0;
  v.surfaceMipBias.x = 25.0;
  let aNear = height_fog_with_start(v, v.cameraPos + dir * 20.0, vec3f(1.0, 0.0, 0.0), lights, v.surfaceMipBias.x);
  let aFar = height_fog_with_start(v, v.cameraPos + dir * 140.0, vec3f(1.0, 0.0, 0.0), lights, v.surfaceMipBias.x);
  let aLit = height_fog_lit(v, v.cameraPos + dir * 20.0, vec3f(1.0, 0.0, 0.0), lights);
  out[18] = aNear.inscatter.r; out[19] = aNear.transmittance;
  out[20] = aFar.inscatter.r; out[21] = aFar.transmittance;
  out[22] = aLit.inscatter.r; out[23] = aLit.transmittance;
}`,
  );
  const check = (idx: number, expected: { inscatter: number; transmittance: number }) => {
    expect(results[idx * 2]).toBeCloseTo(expected.inscatter, 5);
    expect(results[idx * 2 + 1]).toBeCloseTo(expected.transmittance, 5);
  };
  const base = {
    originY: 10,
    density: 0.02,
    falloff: 0.04,
    maxOpacity: 0.85,
    dirStart: 10,
    dirStrength: 0.5,
  };
  for (const [i, start] of [0, 25, 100].entries()) {
    check(i, cpuHeightFogStart({ ...base, dy: 0.6 * 60, dist: 60, excludeDist: start }));
    check(3 + i, cpuHeightFogStart({ ...base, dy: 0.6 * 140, dist: 140, excludeDist: start }));
    // Volume exclusion plane=40 along z with dir.z=0.8 gives Euclidean exclusion 50.
    check(
      6 + i,
      cpuHeightFogStart({ ...base, dy: 0.6 * 140, dist: 140, excludeDist: Math.max(50, start) }),
    );
  }
  check(9, { inscatter: 0, transmittance: 1 });
  check(10, cpuHeightFogStart({ ...base, dy: 0.6 * 140, dist: 140, excludeDist: 25 }));
  // height_fog_lit ignores surfaceMipBias.x so translucent writers keep their mip bias isolated.
  check(11, cpuHeightFogStart({ ...base, dy: 0.6 * 20, dist: 20, excludeDist: 0 }));
});

it('matches fullscreen analytic-fog view-and-math.wgsl and inline dist.wgsl startDistance', async () => {
  const fogWgsl = readFileSync(new URL('../fog.wgsl', import.meta.url), 'utf8');
  const fogMath = fogWgsl.slice(
    fogWgsl.indexOf('struct FogViewParams'),
    fogWgsl.indexOf('// A perspective segment'),
  );
  const viewMathRaw = readFileSync(
    new URL(
      '../kernel/pipeline-assets/atmosphere/analytic-fog/view-and-math.wgsl',
      import.meta.url,
    ),
    'utf8',
  );
  const viewMath = `${fogMath}\n${viewMathRaw}`;
  const analyticOut = await evaluateF32(
    10,
    `
${viewMath.slice(0, viewMath.indexOf('@group(0) @binding(0) var<uniform> fog_view'))}
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(1) fn check() {
  var v: AnalyticFogView;
  v.worldViewProj = mat4x4f(vec4f(1,0,0,0), vec4f(0,1,0,0), vec4f(0,0,1,1), vec4f(0,0,0,0));
  v.cameraPos = vec3f(0.0, 10.0, 0.0);
  v.lightDir = vec3f(0.0, -0.6, -0.8);
  v.lightColor = vec3f(1.0, 0.0, 0.0);
  v.fogColorDensity = vec4f(1.0, 0.0, 0.0, 0.02);
  v.fogHeightOpacity = vec4f(0.04, 0.85, 0.0, 0.0);
  v.fogScatterExposure = vec4f(0.0, 4.0, 120.0, 1.0);
  v.fogSky = vec4f(1.0, 0.0, 0.0, 10.0);
  let dir = vec3f(0.0, 0.6, 0.8);
  let starts = array<f32, 3>(0.0, 25.0, 100.0);
  for (var i = 0u; i < 3u; i++) {
    v.surfaceMipBias.x = starts[i];
    let s = height_fog(v, v.cameraPos + dir * 80.0);
    out[i * 2u] = s.inscatter.r;
    out[i * 2u + 1u] = s.transmittance;
  }
  // Beyond cutoff (120 m) checked against full distance (130 m), even with startDistance=100 m.
  v.surfaceMipBias.x = 100.0;
  let cut = height_fog(v, v.cameraPos + dir * 130.0);
  out[6] = cut.inscatter.r;
  out[7] = cut.transmittance;
  // Surface at 20 m <= startDistance 25 m returns exact identity.
  v.surfaceMipBias.x = 25.0;
  let near = height_fog(v, v.cameraPos + dir * 20.0);
  out[8] = near.inscatter.r;
  out[9] = near.transmittance;
}`,
  );
  for (const [i, start] of [0, 25, 100].entries()) {
    const ref = cpuHeightFogStart({
      originY: 10,
      dy: 0.6 * 80,
      dist: 80,
      density: 0.02,
      falloff: 0.04,
      maxOpacity: 0.85,
      excludeDist: start,
      cutoff: 120,
    });
    expect(analyticOut[i * 2]).toBeCloseTo(ref.inscatter, 5);
    expect(analyticOut[i * 2 + 1]).toBeCloseTo(ref.transmittance, 5);
  }
  expect(analyticOut[6]).toBe(0);
  expect(analyticOut[7]).toBe(1);
  expect(analyticOut[8]).toBe(0);
  expect(analyticOut[9]).toBe(1);

  const distWgsl = preprocessWgsl(
    readFileSync(
      new URL('../kernel/pipeline-assets/pbr/shared/dist.wgsl', import.meta.url),
      'utf8',
    ),
    {
      macros: {
        KERNEL_FOG_FN: 'inline_fog',
        KERNEL_FOG_VIEW_UNIFORM: 'u',
      },
    },
  );
  const distOut = await evaluateF32(
    3,
    `
const FOG_LN2 = 0.6931471805599453;
${fogWgsl.slice(fogWgsl.indexOf('fn fogHeightIntegral('), fogWgsl.indexOf('fn fogOpticalDepth('))}
struct U {
  camera_pos_exposure: vec4f,
  fog_params0: vec4f,
  fog_params1: vec4f,
  fog_params2: vec4f,
};
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
var<private> u: U;
${distWgsl}
@compute @workgroup_size(1) fn check() {
  u.camera_pos_exposure = vec4f(0.0, 10.0, 0.0, 1.0);
  u.fog_params0 = vec4f(1.0, 0.0, 0.0, 1.0);
  u.fog_params2 = vec4f(0.85, 0.0, 0.0, 0.0);
  let dir = vec3f(0.0, 0.6, 0.8);
  let starts = array<f32, 3>(0.0, 25.0, 100.0);
  for (var i = 0u; i < 3u; i++) {
    u.fog_params1 = vec4f(0.02, 0.04, starts[i], 0.0);
    out[i] = inline_fog(vec3f(0.0), u.camera_pos_exposure.xyz + dir * 80.0, false).r;
  }
}`,
  );
  for (const [i, start] of [0, 25, 100].entries()) {
    const ref = cpuHeightFogStart({
      originY: 10,
      dy: 0.6 * 80,
      dist: 80,
      density: 0.02,
      falloff: 0.04,
      maxOpacity: 0.85,
      excludeDist: start,
    });
    expect(distOut[i]).toBeCloseTo(ref.inscatter, 5);
  }
});

it('matches the quadratic aerial perspective near-slice weight and 1 cm fade-in', async () => {
  const coordinates = readFileSync(
    new URL('../atmosphere-coordinates.wgsl', import.meta.url),
    'utf8',
  );
  const sampling = readFileSync(new URL('../atmosphere-sampling.wgsl', import.meta.url), 'utf8');
  const optics = readFileSync(new URL('../atmosphere-optics.wgsl', import.meta.url), 'utf8');
  const data = await evaluateF32(
    14,
    `
struct AtmosphereMedium { originRadius:vec4f, geometry:vec4f };
struct View {
  worldViewProj:mat4x4f, inverseViewProj:mat4x4f, cameraPos:vec3f,
  temporalProjection:vec4f, atmosphere:AtmosphereMedium, atmosphereControl:vec4f
};
${optics.slice(optics.indexOf('fn atmosphere_position('), optics.indexOf('fn atmosphere_height('))}
${coordinates.slice(coordinates.indexOf('struct AtmosphereRay'), coordinates.indexOf('fn atmosphere_sky_basis('))}
${sampling.slice(sampling.indexOf('struct AtmosphereAerialCoordinate'), sampling.indexOf('fn atmosphere_aerial_finish('))}
${sampling.slice(sampling.indexOf('struct FastAerialCoordinate'), sampling.indexOf('fn atmosphere_fast_finish('))}
@group(0) @binding(0) var<storage,read_write> out:array<f32>;
@compute @workgroup_size(1) fn check() {
  var v: View;
  // Perspective reverse-Z infinite far, fov=pi/2, aspect=1, near=0.1, eye=(0,2,0), looking -Z.
  v.worldViewProj = mat4x4f(
    vec4f(1,0,0,0),
    vec4f(0,1,0,0),
    vec4f(0,0,0,-1),
    vec4f(0,-2,0.1,0),
  );
  v.inverseViewProj = mat4x4f(
    vec4f(1,0,0,0),
    vec4f(0,1,0,0),
    vec4f(0,20,0,10),
    vec4f(0,0,-1,0),
  );
  v.cameraPos = vec3f(0.0, 2.0, 0.0);
  v.temporalProjection = vec4f(0.1, 0.0, 0.0, 0.0);
  v.atmosphere.originRadius.w = 6360.0;
  v.atmosphere.geometry = vec4f(60.0, 0.0, 0.1, 1.0); // start = 100 m = 0.1 km
  v.atmosphereControl = vec4f(0.0, 0.004675, 96.0, 1.0); // range = 96 km
  // Off-horizon ray (slightly upward) and near-horizon ray along -Z.
  let tDepthsKm = array<f32, 5>(0.0, 0.000005, 0.0234375, 0.046875, 1.0);
  let upDir = normalize(vec3f(0.0, 0.25, -1.0));
  for (var i = 0u; i < 5u; i++) {
    let distM = (0.1 + tDepthsKm[i]) * 1000.0;
    let p = atmosphere_aerial_coordinate(v, v.cameraPos + upDir * distM, vec3f(32.0, 32.0, 32.0));
    out[i * 2u] = p.nearWeight;
    out[i * 2u + 1u] = p.exactWeight;
  }
  // Exact horizon ray should blend to exact integration (exactWeight == 1).
  let horizonDir = vec3f(0.0, -sqrt(1.0 - pow(6360.0 / 6360.002, 2.0)), -1.0);
  let pH = atmosphere_aerial_coordinate(v, v.cameraPos + normalize(horizonDir) * 500.0, vec3f(32.0, 32.0, 32.0));
  out[10] = pH.nearWeight;
  out[11] = pH.exactWeight;
  // Compare fast AP helper at first-slice half-point (tDepth = 0.0234375 km).
  let pF = atmosphere_fast_aerial_coordinate(v, vec2f(0.5, 0.5), upDir * 123.4375, 32.0);
  out[12] = pF.weight;
  out[13] = pF.uvw.z;
}`,
  );
  // tDepth = 0
  expect(data[0]).toBe(0);
  expect(data[1]).toBe(0);
  // tDepth = 0.000005 km (0.5 cm inside 1 cm fade-in)
  const halfCmLinear = 0.000005 / 96;
  expect(data[2]).toBeCloseTo(halfCmLinear * 2 * 32 * 32 * 0.5, 6);
  expect(data[3]).toBe(0);
  // tDepth = 0.0234375 km (23.4375 m = range * 0.25 / N^2)
  expect(data[4]).toBeCloseTo(0.5, 5);
  expect(data[5]).toBe(0);
  // tDepth = 0.046875 km (46.875 m = range * 0.5 / N^2)
  expect(data[6]).toBeCloseTo(1.0, 5);
  expect(data[7]).toBe(0);
  // tDepth = 1.0 km
  expect(data[8]).toBe(1.0);
  expect(data[9]).toBe(0);
  // Horizon ray uses exact integration
  expect(data[11]).toBeCloseTo(1.0, 5);
  // Fast AP matches the exact same half-slice weight
  expect(data[12]).toBeCloseTo(data[4] ?? 0, 5);
  expect(data[13]).toBeCloseTo(Math.sqrt(0.0234375 / 96), 5);
});
