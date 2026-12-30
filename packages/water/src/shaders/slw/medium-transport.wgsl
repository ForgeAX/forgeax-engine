// SI-metric (m, m^-1) Single-Layer Water participating media transport, screen-space refraction,
// planar reflection projection/frustum fade, and skylight irradiance helpers.

const SLW_FOUR_PI: f32 = 12.566370614359172;
const SLW_CAMERA_IS_UNDERWATER: bool = false;

fn slwSchlickPhase(g: f32, cosTheta: f32) -> f32 {
  let k = 1.55 * g - 0.55 * g * g * g;
  let d = max(1.0 + k * cosTheta, 1e-4);
  return (1.0 - k * k) / (SLW_FOUR_PI * d * d);
}

fn slwWaterRefract(viewDir: vec3<f32>, normalWS: vec3<f32>, eta: f32) -> vec4<f32> {
  let cosI = dot(viewDir, normalWS);
  let cosT2 = 1.0 - eta * eta * (1.0 - cosI * cosI);
  if (cosT2 < 0.0) {
    return vec4<f32>(reflect(-viewDir, normalWS), 0.0);
  }
  return vec4<f32>(
    (eta * cosI - select(-1.0, 1.0, cosI >= 0.0) * sqrt(cosT2)) * normalWS - eta * viewDir,
    1.0,
  );
}

fn slwEvaluateLightPhase(hasRay: bool, rayDir: vec3<f32>, toLightDir: vec3<f32>, g: f32) -> f32 {
  return select(0.0, slwSchlickPhase(g, dot(-toLightDir, rayDir)), hasRay);
}

fn slwViewportRect(bdSize: vec2<f32>) -> vec4<f32> {
  let vpOff = max(u_view.frame_time_viewport.zw, vec2<f32>(0.0));
  let vpW = f32(u_view.view_flags.y & 0xffffu);
  let vpH = f32((u_view.view_flags.y >> 16u) & 0xffffu);
  let rmin = clamp(vpOff, vec2<f32>(0.0), max(bdSize - vec2<f32>(1.0), vec2<f32>(0.0)));
  return vec4<f32>(
    rmin,
    clamp(rmin + select(bdSize, vec2<f32>(vpW, vpH), vpW > 1.0 && vpH > 1.0), rmin + vec2<f32>(1.0), bdSize),
  );
}

fn slwBufferOffsetPx(
  nWS: vec3<f32>,
  gnWS: vec3<f32>,
  strength: f32,
  biasM: f32,
  bDepthM: f32,
  sDepthM: f32,
  aspan: vec2<f32>,
  bdSize: vec2<f32>,
) -> vec2<f32> {
  let vn = normalize((u_view.view_mat * vec4<f32>(nWS, 0.0)).xyz);
  let vgn = normalize((u_view.view_mat * vec4<f32>(gnWS, 0.0)).xyz);
  let ps = vec2<f32>(
    length(vec3<f32>(u_view.view_proj[0].x, u_view.view_proj[1].x, u_view.view_proj[2].x)),
    length(vec3<f32>(u_view.view_proj[0].y, u_view.view_proj[1].y, u_view.view_proj[2].y)),
  );
  let gate =
    clamp((bDepthM - sDepthM - biasM) / max(0.01, clamp(abs(biasM * 0.5), 0.0, 0.50)), 0.0, 1.0) *
    clamp((bDepthM - sDepthM) / 0.30, 0.0, 1.0);
  return (vgn.xy - vn.xy) * (strength - 1.0) * vec2<f32>(0.1656, -0.1656) * ps * gate * aspan;
}

fn slwVolumeLuminance(
  surf: SingleLayerWaterSurfaceData,
  refr: WaterSceneSample,
  wpos: vec3<f32>,
  vDepthM: f32,
  rect: vec4<f32>,
  bdSize: vec2<f32>,
  ambIrr: vec3<f32>,
  vDir: vec3<f32>,
  eBrdf: vec3<f32>,
) -> vec3<f32> {
  let scatt = max(surf.scattering, vec3<f32>(0.0));
  let ext = scatt + max(surf.absorption, vec3<f32>(0.0));
  let cscale = mix(
    vec3<f32>(1.0),
    max(surf.colorScaleBehindWater, vec3<f32>(0.0)),
    clamp(vDepthM * 2.0, 0.0, 1.0),
  );
  let buv = clamp(
    clamp(rect.xy + refr.uv * max(rect.zw - rect.xy, vec2<f32>(1.0)), vec2<f32>(0.0), bdSize) / bdSize,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let bwh = u_view.inv_view_proj * vec4<f32>(buv.x * 2.0 - 1.0, 1.0 - buv.y * 2.0, max(1e-12, refr.rawDepth), 1.0);
  let bw = select(wpos, bwh.xyz / bwh.w, abs(bwh.w) > 1e-8);
  let bLum = (refr.color / max(u_view.camera_pos_exposure.w, 1e-4)) * exp(-max(0.0, wpos.y - bw.y) * ext);
  let trans = exp(-ext * vDepthM);
  let sScatt = clamp(
    scatt * (vec3<f32>(1.0) - trans) / max(ext, vec3<f32>(1e-5)),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  return ((ambIrr * 0.25 + vDir) * sScatt + trans * (bLum * cscale)) * (vec3<f32>(1.0) - eBrdf);
}

fn slwEvalEnvIrradianceRot(d: vec3<f32>) -> vec3<f32> {
  if (u_view.env_sky_sh[6].w > 0.5) {
    let shLin = vec4<f32>(d, 1.0);
    let shQuad = d.xyzz * d.yzzx;
    let shDiff = d.x * d.x - d.y * d.y;
    let shA = vec3<f32>(
      dot(u_view.env_sky_sh[0], shLin),
      dot(u_view.env_sky_sh[1], shLin),
      dot(u_view.env_sky_sh[2], shLin),
    );
    let shB = vec3<f32>(
      dot(u_view.env_sky_sh[3], shQuad),
      dot(u_view.env_sky_sh[4], shQuad),
      dot(u_view.env_sky_sh[5], shQuad),
    );
    return max(shA + shB + u_view.env_sky_sh[6].xyz * shDiff, vec3<f32>(0.0));
  }
  return max(textureSampleLevel(t_env_cube, s_env_cube, d, u_view.env_meta.y).rgb, vec3<f32>(0.0));
}

fn slwSampleRefractedBelowWater(
  original: WaterSceneSample,
  pixelPosition: vec2<f32>,
  waterSurfaceDepthM: f32,
  slopeToleranceM: f32,
  waterDepthGradPx: vec2<f32>,
  offset: vec2<f32>,
  projection: vec4<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  wposY: f32,
  origPosY: f32,
  waterYGradPx: vec2<f32>,
  cameraUnderwater: bool,
) -> WaterSceneSample {
  if (cameraUnderwater || all(abs(offset) <= vec2<f32>(1e-5))) {
    return waterRefractedSceneSampleBilateralInRect(
      original,
      pixelPosition,
      waterSurfaceDepthM,
      slopeToleranceM,
      offset,
      projection,
      rectMinPx,
      rectMaxPx,
    );
  }
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let depthSizeF = vec2<f32>(depthSize);
  let invDepthSize = vec2<f32>(1.0) / depthSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let displacedDepthPos = waterClampSubViewportRectPos(
    pixelPosition + offset,
    depthRect.xy,
    depthRect.zw,
    depthSizeF,
  );
  let biasedUv = displacedDepthPos * invDepthSize + vec2<f32>(0.5 / 256.0) * invDepthSize;
  let position = biasedUv * depthSizeF - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  let baseWaterCeilY = max(wposY, origPosY);
  let heightTolM = clamp(length(waterYGradPx) + 0.06, 0.06, 0.25);
  var colorSum = vec3<f32>(0.0);
  var sceneDepthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightsSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight =
        select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      let depthPixel = clamp(first + vec2<i32>(x, y), minDepthPx, maxDepthPx);
      let tapDepthPos = vec2<f32>(depthPixel) + vec2<f32>(0.5);
      let tapDeltaPx = tapDepthPos - pixelPosition;
      let expectedWaterDepthM = max(
        0.0,
        waterSurfaceDepthM + clamp(dot(waterDepthGradPx, tapDeltaPx), -2.0, 2.0),
      );
      let tapDeviceZ = textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0);
      let tapSceneDepth = waterConvertFromDeviceZ(tapDeviceZ, projection);
      let tapUv = clamp((tapDepthPos - depthRect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
      let depthAccept = select(0.0, 1.0, (tapSceneDepth + slopeToleranceM) >= expectedWaterDepthM);
      var heightAccept = 1.0;
      if (tapDeviceZ > 1e-6) {
        let tapWorldH = u_view.inv_view_proj * vec4<f32>(
          tapUv.x * 2.0 - 1.0,
          1.0 - tapUv.y * 2.0,
          tapDeviceZ,
          1.0,
        );
        let tapWaterCeilY = baseWaterCeilY + clamp(dot(waterYGradPx, tapDeltaPx), -0.5, 1.5);
        let tapWorldY = select(tapWaterCeilY, tapWorldH.y / tapWorldH.w, abs(tapWorldH.w) > 1e-8);
        heightAccept = 1.0 - smoothstep(0.0, heightTolM, tapWorldY - tapWaterCeilY);
      }
      let finalWeight = bilinearWeight * depthAccept * heightAccept;
      if (finalWeight > 0.0) {
        weightsSum += finalWeight;
        sceneDepthSum += tapSceneDepth * finalWeight;
        colorSum += waterSceneSampleInRect(tapDepthPos, depthRect.xy, depthRect.zw).color * finalWeight;
        uvSum += tapDepthPos * finalWeight;
      }
    }
  }
  if (weightsSum <= 1e-5) {
    return original;
  }
  let invWeightsSum = 1.0 / weightsSum;
  let outSceneDepth = sceneDepthSum * invWeightsSum;
  let outDeviceZ = waterConvertToDeviceZ(outSceneDepth, projection);
  let viewportUv = clamp(
    (uvSum * invWeightsSum - depthRect.xy) / activeSpan,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  return WaterSceneSample(colorSum * invWeightsSum, outDeviceZ, viewportUv);
}

fn slwClampAboveWaterViewDepthM(
  rawViewDepthM: f32,
  fallbackViewDepthM: f32,
  refr: WaterSceneSample,
  wposY: f32,
  origPosY: f32,
  waterYGradPx: vec2<f32>,
  cameraUnderwater: bool,
) -> f32 {
  if (cameraUnderwater || refr.rawDepth <= 1e-6) {
    return rawViewDepthM;
  }
  let heightTolM = clamp(length(waterYGradPx) + 0.06, 0.06, 0.25);
  let waterCeilY = max(wposY, origPosY) + heightTolM;
  let refrUv = clamp(refr.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let refrWorldH = u_view.inv_view_proj * vec4<f32>(
    refrUv.x * 2.0 - 1.0,
    1.0 - refrUv.y * 2.0,
    refr.rawDepth,
    1.0,
  );
  let refrWorldY = select(waterCeilY, refrWorldH.y / refrWorldH.w, abs(refrWorldH.w) > 1e-8);
  return select(rawViewDepthM, fallbackViewDepthM, refrWorldY > waterCeilY);
}

fn slwPlanarReflectionFrustumFade(
  viewProj: mat4x4<f32>,
  plane: vec4<f32>,
  capture: vec4<f32>,
  position: vec3<f32>,
  normal: vec3<f32>,
  toEye: vec3<f32>,
) -> f32 {
  if (capture.x == 0.0) {
    return 1.0;
  }
  var hasLookup = false;
  var lookup = vec2<f32>(0.5);
  let normalTiltSq = dot(normal - plane.xyz, normal - plane.xyz);
  if (capture.y > 0.0 && normalTiltSq > 1.6e-5) {
    let probe = viewProj * vec4<f32>(position + reflect(-toEye, normal) * capture.y, 1.0);
    if (probe.w > 0.0) {
      lookup = probe.xy / probe.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
      hasLookup = true;
    }
  }
  if (!hasLookup) {
    let clip = viewProj * vec4<f32>(position, 1.0);
    if (clip.w <= 0.0) {
      return 0.0;
    }
    lookup = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  }
  let overshoot = max(max(-lookup.x, lookup.x - 1.0), max(-lookup.y, lookup.y - 1.0));
  return 1.0 - smoothstep(0.01, 0.09, overshoot);
}

fn slwProjectFarPlanarPos(
  worldPos: vec3<f32>,
  v: vec3<f32>,
  camDist: f32,
  isFar: bool,
) -> vec3<f32> {
  if (!isFar) {
    return worldPos;
  }
  let pdist = dot(u_planar_reflection.plane, vec4<f32>(worldPos, 1.0));
  let pdenom = dot(u_planar_reflection.plane.xyz, v);
  let pmax = max(camDist, 64.0);
  let praw = select(
    worldPos,
    worldPos - v * clamp(pdist / pdenom, -pmax, pmax),
    abs(pdenom) > 1e-4,
  );
  return praw - u_planar_reflection.plane.xyz * dot(u_planar_reflection.plane, vec4<f32>(praw, 1.0));
}

fn slwRotateEnvAxis(a: vec3<f32>, eqi: vec3<f32>, ew: f32) -> vec3<f32> {
  let t = 2.0 * cross(eqi, a);
  return a + ew * t + cross(eqi, t);
}

fn slwDistantSkyScatteredLuminance() -> vec3<f32> {
  let hasIbl = u_view.env_meta.x > 0.0;
  let hasSh = u_view.env_sky_sh[6].w > 0.5;
  if (!hasIbl && !hasSh) {
    return vec3<f32>(0.0);
  }
  let envScale = select(1.0, u_view.env_meta.x, hasIbl) * max(u_mat.normal_extra.z, 0.0);
  if (envScale <= 0.0) {
    return vec3<f32>(0.0);
  }
  let er = u_view.env_rotation;
  let eqi = vec3<f32>(-er.x, -er.y, -er.z);
  let ax = slwRotateEnvAxis(vec3<f32>(1.0, 0.0, 0.0), eqi, er.w);
  let ay = slwRotateEnvAxis(vec3<f32>(0.0, 1.0, 0.0), eqi, er.w);
  let az = slwRotateEnvAxis(vec3<f32>(0.0, 0.0, 1.0), eqi, er.w);
  let sumSix =
    slwEvalEnvIrradianceRot(ax) +
    slwEvalEnvIrradianceRot(-ax) +
    slwEvalEnvIrradianceRot(ay) +
    slwEvalEnvIrradianceRot(-ay) +
    slwEvalEnvIrradianceRot(az) +
    slwEvalEnvIrradianceRot(-az);
  return (sumSix * (1.0 / 6.0)) * envScale;
}

fn slwResolveSkyDiffuseIrradiance(
  nWS: vec3<f32>,
  hasEnv: bool,
  baseHemiRaw: vec3<f32>,
  probeIrr: vec3<f32>,
  probeBlend: f32,
  dynamicGiTrGi: vec4<f32>,
) -> vec3<f32> {
  if (!hasEnv) {
    return baseHemiRaw;
  }
  let iblScale = u_view.env_meta.x * u_mat.normal_extra.z;
  let er = u_view.env_rotation;
  let eqi = vec3<f32>(-er.x, -er.y, -er.z);
  let fallbackIrr = mix(
    slwEvalEnvIrradianceRot(slwRotateEnvAxis(nWS, eqi, er.w)) * iblScale,
    probeIrr,
    probeBlend,
  );
  return mix(fallbackIrr, dynamicGiTrGi.rgb, dynamicGiTrGi.a);
}
