// Single-Layer Water procedural seabed caustics context and single-exit evaluation.
// Single-exit structure avoids helper-lane control-flow miscompilation on discard-capable
// 4-BGL water fragment shaders while reusing the primary directional sun radiance evaluated once.

var<private> slwCausticsWaterLevelY: f32 = 0.0;
var<private> slwCausticsFlowVelXZ: vec2<f32> = vec2<f32>(0.0);
var<private> slwCausticsEffIntensity: f32 = 0.0;

fn slwResetCausticsSurfaceContext(origPosY: f32, fallbackIntensity: f32, isFarMesh: bool) {
  slwCausticsWaterLevelY = origPosY;
  slwCausticsFlowVelXZ = vec2<f32>(0.0);
  slwCausticsEffIntensity = select(max(fallbackIntensity, 0.0), 0.0, isFarMesh);
}

fn slwRecordCausticsSurfaceContext(waterLevelY: f32, flowVelXZ: vec2<f32>, effIntensity: f32) {
  slwCausticsWaterLevelY = waterLevelY;
  slwCausticsFlowVelXZ = flowVelXZ;
  slwCausticsEffIntensity = max(effIntensity, 0.0);
}

fn slwLuminance(rgb: vec3<f32>) -> f32 {
  return dot(max(rgb, vec3<f32>(0.0)), vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn slwCausticHash2(cell: vec2<i32>) -> vec2<f32> {
  var v = bitcast<vec2<u32>>(cell) * vec2<u32>(1664525u, 1013904223u) + vec2<u32>(1013904223u, 1664525u);
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> vec2<u32>(16u);
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> vec2<u32>(16u);
  return vec2<f32>(v >> vec2<u32>(8u)) * (1.0 / 16777216.0);
}

const SLW_CAUSTIC_TWO_PI: f32 = 6.283185307;

fn slwCausticVoronoiWeb(baseP: vec2<f32>, offsetP: vec2<f32>, phase: f32) -> f32 {
  let baseFloor = floor(baseP);
  let offFloor = floor(offsetP);
  var ip = vec2<i32>(baseFloor) + vec2<i32>(offFloor);
  let fpRaw = (baseP - baseFloor) + (offsetP - offFloor);
  let carry = vec2<i32>(floor(fpRaw));
  ip += carry;
  let fp = fpRaw - vec2<f32>(carry);
  var minDistSq = 4.0;
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let off = vec2<i32>(ox, oy);
      let rnd = slwCausticHash2(ip + off);
      let pt = vec2<f32>(off) + vec2<f32>(0.5) + 0.42 * sin(vec2<f32>(phase) + SLW_CAUSTIC_TWO_PI * rnd) - fp;
      minDistSq = min(minDistSq, dot(pt, pt));
    }
  }
  return sqrt(minDistSq);
}

fn slwEvalSeabedCaustics(
  behindWorld: vec3<f32>,
  colDepthM: f32,
  effDepthM: f32,
  sunDir: vec3<f32>,
  ior: f32,
  timeS: f32,
  flowAdvection: vec2<f32>,
  envelopeWeight: f32,
  maxOpticalTrans: f32,
) -> vec3<f32> {
  var result = vec3<f32>(0.0);
  let sunElev = smoothstep(0.05, 0.35, sunDir.y);
  let shoreOnset = smoothstep(0.04, 0.25, effDepthM);
  let depthDiffusion = exp(-effDepthM * 0.65) * (1.0 - smoothstep(2.5, 4.5, effDepthM));
  let envelope = sunElev * shoreOnset * depthDiffusion * envelopeWeight;
  if (envelope * maxOpticalTrans > 2e-3) {
    let refrIn = refract(-sunDir, vec3<f32>(0.0, 1.0, 0.0), 1.0 / max(ior, 1.01));
    let projXZ = behindWorld.xz - refrIn.xz * (colDepthM / max(-refrIn.y, 0.25)) - flowAdvection;
    let warpSpatial = fract(vec2<f32>(
      projXZ.y * (1.15 / SLW_CAUSTIC_TWO_PI),
      projXZ.x * (1.07 / SLW_CAUSTIC_TWO_PI),
    )) * SLW_CAUSTIC_TWO_PI;
    let warpPhase = vec2<f32>(
      fract(timeS * (0.9 / SLW_CAUSTIC_TWO_PI)) * SLW_CAUSTIC_TWO_PI,
      fract(timeS * (0.82 / SLW_CAUSTIC_TWO_PI)) * SLW_CAUSTIC_TWO_PI,
    );
    let warp = vec2<f32>(
      sin(warpSpatial.x + warpPhase.x),
      cos(warpSpatial.y - warpPhase.y),
    ) * 0.22;
    let rot = mat2x2<f32>(vec2<f32>(0.80, -0.60), vec2<f32>(0.60, 0.80));
    let baseP1 = projXZ * 1.45 + warp * 1.4;
    let offsetP1 = vec2<f32>(timeS * 0.24, -timeS * 0.19);
    let baseP2 = (rot * projXZ) * 2.15 - warp * 1.1;
    let offsetP2 = vec2<f32>(-timeS * 0.28, timeS * 0.22);
    let phase1 = fract(timeS * (1.55 / SLW_CAUSTIC_TWO_PI)) * SLW_CAUSTIC_TWO_PI;
    let phase2 = fract(fract(timeS * (1.85 / SLW_CAUSTIC_TWO_PI)) + (2.1 / SLW_CAUSTIC_TWO_PI)) * SLW_CAUSTIC_TWO_PI;
    var w1 = 0.0;
    var w2 = 0.0;
    for (var webIdx = 0u; webIdx < 2u; webIdx = webIdx + 1u) {
      let wVal = slwCausticVoronoiWeb(
        select(baseP1, baseP2, webIdx == 1u),
        select(offsetP1, offsetP2, webIdx == 1u),
        select(phase1, phase2, webIdx == 1u),
      );
      if (webIdx == 0u) {
        w1 = wVal;
      } else {
        w2 = wVal;
      }
    }
    // Superpose both Voronoi F1 ridge webs (rather than min(w1, w2), which cancels single-layer filaments)
    // so focused caustic ribbons and bright nodal junctions remain crisp and zero-mean energy conserving.
    let f1 = pow(clamp(w1 * 1.28, 0.0, 1.38), 3.2);
    let f2 = pow(clamp(w2 * 1.28, 0.0, 1.38), 3.2);
    let web = (f1 + f2) * 0.55 + f1 * f2 * 0.75;
    let web_soft = web / (1.0 + 0.55 * web);
    let disp = clamp(effDepthM * 0.04, 0.0, 0.07) * (w1 - w2);
    let chroma = clamp(vec3<f32>(1.0 + disp, 1.0, 1.0 - disp), vec3<f32>(0.93), vec3<f32>(1.07));
    let focused = 2.25 * (chroma * web_soft - vec3<f32>(0.135));
    result = focused * envelope;
  }
  return result;
}

fn slwApplySeabedCaustics(
  surf: SingleLayerWaterSurfaceData,
  refr: WaterSceneSample,
  wpos: vec3<f32>,
  vDepthM: f32,
  rect: vec4<f32>,
  bdSize: vec2<f32>,
  ambIrr: vec3<f32>,
  eBrdf: vec3<f32>,
  viewDirWS: vec3<f32>,
  sunDirWS: vec3<f32>,
  sunRadiance: vec3<f32>,
  ior: f32,
  timeS: f32,
  cameraUnderwater: bool,
  isFarMesh: bool,
) -> vec3<f32> {
  var result = vec3<f32>(0.0);
  let effIntensity = slwCausticsEffIntensity;
  let dirLum = slwLuminance(sunRadiance);
  let eSun = dirLum * max(sunDirWS.y, 0.0);
  let baseActive =
    !isFarMesh &&
    !cameraUnderwater &&
    effIntensity > 1e-3 &&
    refr.rawDepth > 1e-6 &&
    sunDirWS.y > 0.05 &&
    eSun > 1e-6;
  let buv = clamp(
    clamp(rect.xy + refr.uv * max(rect.zw - rect.xy, vec2<f32>(1.0)), vec2<f32>(0.0), bdSize) / bdSize,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let bwh = u_view.inv_view_proj * vec4<f32>(
    buv.x * 2.0 - 1.0,
    1.0 - buv.y * 2.0,
    max(1e-12, refr.rawDepth),
    1.0,
  );
  let hasValidW = abs(bwh.w) > 1e-8;
  let bw = select(wpos, bwh.xyz / select(1.0, bwh.w, hasValidW), hasValidW);
  let waterLevelY = slwCausticsWaterLevelY;
  let colDepthM = max(waterLevelY - bw.y, 0.0);
  let effDepthM = min(colDepthM, max(vDepthM, colDepthM * 0.5));
  let vpHeightPx = max(rect.w - rect.y, 1.0);
  let projScaleY = length(vec3<f32>(u_view.view_proj[0].y, u_view.view_proj[1].y, u_view.view_proj[2].y));
  let behindDepthM = max(waterConvertFromDeviceZ(refr.rawDepth, u_view.ssr_proj_meta), 0.0);
  let pixelSpanM = select(
    behindDepthM * (2.0 / max(projScaleY * vpHeightPx, 1.0)),
    2.0 / max(projScaleY * vpHeightPx, 1e-4),
    u_view.ssr_proj_meta.z >= 0.5,
  );
  let footM = pixelSpanM / max(abs(viewDirWS.y), 0.06);
  let fNyquist = 1.0 - smoothstep(0.10, 0.42, footM);
  let scatt = max(surf.scattering, vec3<f32>(0.0));
  let ext = scatt + max(surf.absorption, vec3<f32>(0.0));
  let lightTrans = exp(-max(0.0, wpos.y - bw.y) * ext);
  let trans = exp(-ext * vDepthM);
  let exitTrans = clamp(vec3<f32>(1.0) - eBrdf, vec3<f32>(0.0), vec3<f32>(1.0));
  let beerExit = trans * lightTrans * exitTrans;
  let maxOpticalTrans = max(beerExit.r, max(beerExit.g, beerExit.b));
  let preEnvelope =
    effIntensity *
    fNyquist *
    smoothstep(0.04, 0.25, effDepthM) *
    exp(-effDepthM * 0.65) *
    (1.0 - smoothstep(2.5, 4.5, effDepthM));
  let valid =
    baseActive &&
    hasValidW &&
    bw.y < waterLevelY - 0.02 &&
    !(effDepthM <= 0.04 || effDepthM >= 4.5) &&
    fNyquist > 1e-4 &&
    preEnvelope * maxOpticalTrans > 2e-3;
  if (valid) {
    let ambLum = slwLuminance(ambIrr);
    let etaSun = eSun / (eSun + ambLum + 1e-3);
    let cSun = clamp(sunRadiance / max(dirLum, 1e-4), vec3<f32>(0.5), vec3<f32>(1.5));
    let weight = effIntensity * fNyquist * etaSun;
    let flowVel = slwCausticsFlowVelXZ;
    let flowSpeedSq = dot(flowVel, flowVel);
    let hasFlow = flowSpeedSq > 1e-4;
    let flowFade = select(0.0, smoothstep(1e-4, 2.5e-3, flowSpeedSq), hasFlow);
    let ph0 = fract(timeS * 0.125);
    let ph1 = fract(ph0 + 0.5);
    let wBlend = select(0.0, abs(2.0 * ph0 - 1.0), hasFlow);
    let adv0 = select(vec2<f32>(0.0), flowVel * (flowFade * (ph0 - 0.5) * 0.48), hasFlow);
    let adv1 = flowVel * (flowFade * (ph1 - 0.5) * 0.48) + vec2<f32>(0.73, 0.41) * flowFade;
    let tapCount = select(1u, 2u, hasFlow);
    var modRgb = vec3<f32>(0.0);
    for (var tapIdx = 0u; tapIdx < tapCount; tapIdx = tapIdx + 1u) {
      let adv = select(adv0, adv1, tapIdx == 1u);
      let wTap = select(1.0 - wBlend, wBlend, tapIdx == 1u);
      modRgb +=
        slwEvalSeabedCaustics(bw, colDepthM, effDepthM, sunDirWS, ior, timeS, adv, weight, maxOpticalTrans) *
        wTap;
    }
    let causticsDelta = cSun * modRgb;
    let cscale = mix(
      vec3<f32>(1.0),
      max(surf.colorScaleBehindWater, vec3<f32>(0.0)),
      clamp(vDepthM * 2.0, 0.0, 1.0),
    );
    let bLum = (refr.color / max(u_view.camera_pos_exposure.w, 1e-4)) * lightTrans;
    let clampedDelta = clamp(causticsDelta, vec3<f32>(-0.35), vec3<f32>(1.5));
    result = select(
      vec3<f32>(0.0),
      trans * (bLum * cscale) * clampedDelta * exitTrans,
      any(abs(causticsDelta) > vec3<f32>(1e-6)),
    );
  }
  return result;
}
