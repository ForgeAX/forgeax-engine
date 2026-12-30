// Single-Layer Water implementation of the 4-BGL macro-driven ShadingModel WGSL contract.
// All stage hooks are fixed-signature WGSL functions gated by `#ifdef KERNEL_SM_*` defines
// with zero TypeScript code-snippet injection.

struct SlwVertexEval {
  worldPos: vec3<f32>,
  prevWorldPos: vec3<f32>,
  worldNormal: vec3<f32>,
  origPos: vec3<f32>,
  origNormal: vec3<f32>,
  flowXZ: vec2<f32>,
  crestConv: vec2<f32>,
  ids: vec3<u32>,
};

struct KernelShadingModelState {
  surf: SingleLayerWaterSurfaceData,
  sdepth: f32,
  bdepth0: f32,
  sdGrad: vec2<f32>,
  wyGrad: vec2<f32>,
  ogn: vec3<f32>,
  opa: f32,
  ior: f32,
  df0: f32,
  time: f32,
  camUnder: bool,
  isFar: bool,
  prCov: f32,
  rray: vec4<f32>,
  vdir: vec3<f32>,
  causticSunDir: vec3<f32>,
  causticSunRad: vec3<f32>,
  skyIrr: vec3<f32>,
};

fn slwEvaluateVertex(
  localPos: vec3<f32>,
  worldPosIn: vec3<f32>,
  worldNormalIn: vec3<f32>,
  tangent: vec4<f32>,
  vAlpha: f32,
  hasVColor: bool,
  objWorld: mat4x4<f32>,
  objParamX: f32,
) -> SlwVertexEval {
  let inst = u32(max(objParamX, 0.0) + 0.5);
#ifdef SLW_VERTEX_MODE_QUADTREE
  let isQt = true;
#elif SLW_VERTEX_MODE_STATIC_MESH
  let isQt = false;
#else
  let isQt = isQuadTreeDrawActive() && waterMeshInstanceTransformIndex(inst) == 0u;
#endif
  let tile = waterMeshTileVertex(localPos, inst);
  let meshNormal = select(
    vec3<f32>(0.0, 1.0, 0.0),
    worldNormalIn,
    dot(worldNormalIn, worldNormalIn) > 1e-6,
  );
  let origPos = select(worldPosIn, tile.position, isQt);
  let origNormal = select(meshNormal, vec3<f32>(0.0, 1.0, 0.0), isQt);
  let normFlow = select(
    vec2<f32>(0.0),
    waterVertexFlowXZ(vec4<f32>(tangent.xyz, vAlpha), objWorld),
    !isQt && hasVColor,
  );
  let bodyData = readWaterBodyData(tile.bodyIndex);
  var wpos = origPos;
  var ppos = origPos;
  var wnrm = origNormal;
  clearRecordedVertexCrestFields();
#ifdef SLW_VERTEX_DEFORM
  if (!tile.far) {
    let def = deform_water_vertex(
      waterDeformationInput(
        tile.bodyIndex,
        tile.waveBodyIndex,
        origPos,
        origPos,
        origNormal,
        u_view.camera_pos_exposure.xyz,
        tile.waveRelativeXZ,
        0u,
        waterVertexFlowMPerSec(normFlow),
      ),
    );
    wpos = def.currentPositionM;
    ppos = def.previousPositionM;
    wnrm = def.currentNormalYUp;
  }
#endif
  let flowXZ = normFlow * select(10.24, bodyData.depthsAndHeight.w, bodyData.depthsAndHeight.w > 0.0);
  let crestConv = select(
    vec2<f32>(0.0),
    takeRecordedOrEvaluateWaterWaveCrestFields(
      tile.waveBodyIndex,
      tile.bodyIndex,
      origPos.xz,
      bodyData.timeAndMask.x,
    ),
    !tile.far,
  );
  let ids = vec3<u32>(
    inst,
    tile.bodyIndex,
    select(0u, 1u, tile.far) | select(0u, 2u, tile.waveBodyIndex != tile.bodyIndex),
  );
  return SlwVertexEval(wpos, ppos, wnrm, origPos, origNormal, flowXZ, crestConv, ids);
}

fn shadingModelEvaluateVertex(
  localPos: vec3<f32>,
  worldPosIn: vec3<f32>,
  worldNormalIn: vec3<f32>,
  tangent: vec4<f32>,
  vAlpha: f32,
  hasVColor: bool,
  objWorld: mat4x4<f32>,
  objParams1: vec4<f32>,
  out: ptr<function, VsOut>,
) {
  let v = slwEvaluateVertex(
    localPos,
    worldPosIn,
    worldNormalIn,
    tangent,
    vAlpha,
    hasVColor,
    objWorld,
    objParams1.x,
  );
  (*out).local_pos = localPos;
  (*out).world_pos = v.worldPos;
  (*out).world_n = v.worldNormal;
  (*out).pos = u_view.view_proj * vec4<f32>(v.worldPos, 1.0);
  (*out).sm_v0 = vec4<f32>(v.origPos, 0.0);
  (*out).sm_v1 = vec4<f32>(v.origNormal, 0.0);
  (*out).sm_v2 = vec4<f32>(v.flowXZ, v.crestConv);
  (*out).sm_u0 = vec4<u32>(v.ids, 0u);
#ifdef SLW_TEMPORAL
  (*out).sm_v3 = u_view.view_proj * vec4<f32>(v.worldPos, 1.0);
  (*out).sm_v4 = u_view.ssr_prev_view_proj * vec4<f32>(v.prevWorldPos, 1.0);
#endif
}

fn slwSampleInitialBedDepth(pixelPos: vec2<f32>) -> f32 {
  let bdSize0 = vec2<f32>(max(textureDimensions(slwOpaqueRawDepthTexture), vec2<u32>(1u)));
  let rect0 = slwViewportRect(bdSize0);
  let sc0 = waterSceneSampleInRect(pixelPos, rect0.xy, rect0.zw);
  return waterConvertFromDeviceZ(sc0.rawDepth, u_view.ssr_proj_meta);
}

fn slwResolveBodyTime(bodyIndex: u32) -> f32 {
  let bodyCount = arrayLength(&waterBodyData);
  return select(
    u_view.frame_time_viewport.x,
    waterBodyData[min(bodyIndex, max(bodyCount, 1u) - 1u)].timeAndMask.x,
    bodyIndex < bodyCount,
  );
}

fn slwSafeUnitUp(n: vec3<f32>) -> vec3<f32> {
  return normalize(select(vec3<f32>(0.0, 1.0, 0.0), n, dot(n, n) > 1e-12));
}

fn slwOrientedGeomNormal(geomNormalWS: vec3<f32>, underwaterBack: bool) -> vec3<f32> {
  let ugn = normalize(vec3<f32>(geomNormalWS.x, max(geomNormalWS.y, 0.05), geomNormalWS.z));
  return select(ugn, -geomNormalWS, underwaterBack);
}

fn slwShadingNormal(surfNormalWS: vec3<f32>, ogn: vec3<f32>) -> vec3<f32> {
  let nl2 = dot(surfNormalWS, surfNormalWS);
  return select(ogn, surfNormalWS * inverseSqrt(max(nl2, 1e-12)), nl2 > 1e-12);
}

fn slwDielectricF0(physicalIor: f32) -> f32 {
  let ior = max(physicalIor, 1.0);
  let r = (ior - 1.0) / (ior + 1.0);
  return clamp(r * r, 0.0, 0.99);
}

fn slwIsFragmentVisible(
  inst: u32,
  bodyIndex: u32,
  isFar: bool,
  worldPos: vec3<f32>,
  origPos: vec3<f32>,
  coverage: f32,
) -> bool {
  let inBounds = select(
    waterMeshCoverageContains(inst, origPos.xz) && waterDynamicBoundsContains(bodyIndex, worldPos),
    waterFarMeshOutsideBounds(bodyIndex, worldPos),
    isFar,
  );
  let isPlanarCapture = (u_view.view_flags.x & 32u) != 0u;
  let clipNLen = length(u_view.clip_plane.xyz);
  let planarDist = (dot(origPos, u_view.clip_plane.xyz) + u_view.clip_plane.w) / max(clipNLen, 1e-5);
  let planarSelf =
    isPlanarCapture &&
    clipNLen > 1e-4 &&
    planarDist <= max(0.35, abs(worldPos.y - origPos.y) + 0.15);
  return inBounds && coverage > 0.0 && !planarSelf;
}

fn shadingModelEvaluateSurface(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  matUv: vec2<f32>,
  vCol: vec3<f32>,
  vA: f32,
  isFront: bool,
) -> KernelShadingSurface {
  let sdepth = max(waterConvertFromDeviceZ(in.pos.z, u_view.ssr_proj_meta), 0.0);
  let sdGrad = vec2<f32>(dpdx(sdepth), dpdy(sdepth));
  let wyGrad = vec2<f32>(dpdx(in.world_pos.y), dpdy(in.world_pos.y));
  let bdepth0 = slwSampleInitialBedDepth(in.pos.xy);
  let origPos = in.sm_v0.xyz;
  let origN = in.sm_v1.xyz;
  let flowXZ = in.sm_v2.xy;
  let crestConv = in.sm_v2.zw;
  let ids = in.sm_u0.xyz;
  let inst = ids.x;
  let body = select(waterMaterialDrawData.bodyIndex, ids.y, ids.y != 0u);
  let isFar = (ids.z & 1u) != 0u;
  let wbc = (ids.z & 2u) != 0u;
  let time = slwResolveBodyTime(body);
  let gn = slwSafeUnitUp(in.world_n);
  let on = slwSafeUnitUp(origN);
#ifdef SLW_HAS_CAUSTICS_MAX_INTENSITY
  let causticsFallback = max(material.causticsMaxIntensity, 0.0);
#else
  let causticsFallback = 0.0;
#endif
  slwResetCausticsSurfaceContext(origPos.y, causticsFallback, isFar);
  let surf = evaluate_surface(
    SingleLayerWaterSurfaceInput(
      in.local_pos,
      in.world_pos,
      gn,
      in.world_t,
      u_view.camera_pos_exposure.xyz - in.world_pos,
      matUv,
      matUv,
      matUv,
      matUv,
      matUv,
      matUv,
      matUv,
      crestConv,
      vec4<f32>(vCol, vA),
      isFront,
      time,
      inst,
      body,
      select(1u, 2u, isFar) | select(0u, 4u, wbc),
      sdepth,
      on,
      origPos,
      bdepth0,
      flowXZ,
      waterMeshWavePhaseAt(inst, origPos.xz, origPos.xz),
    ),
  );
  let visible = slwIsFragmentVisible(inst, body, isFar, in.world_pos, origPos, surf.coverage);
  let underwaterBack = !isFront;
  let camUnder = SLW_CAMERA_IS_UNDERWATER || underwaterBack;
  let ogn = slwOrientedGeomNormal(gn, underwaterBack);
  let shadingN = slwShadingNormal(surf.normalWS, ogn);
  let opa = clamp(surf.opacity, 0.0, 1.0);
  let ior = max(surf.physicalIor, 1.0);
  let df0 = slwDielectricF0(ior);
  (*sm).surf = surf;
  (*sm).sdepth = sdepth;
  (*sm).bdepth0 = bdepth0;
  (*sm).sdGrad = sdGrad;
  (*sm).wyGrad = wyGrad;
  (*sm).ogn = ogn;
  (*sm).opa = opa;
  (*sm).ior = ior;
  (*sm).df0 = df0;
  (*sm).time = time;
  (*sm).camUnder = camUnder;
  (*sm).isFar = isFar;
  (*sm).prCov = 0.0;
  (*sm).rray = vec4<f32>(0.0);
  (*sm).vdir = vec3<f32>(0.0);
  (*sm).causticSunDir = vec3<f32>(0.0, 1.0, 0.0);
  (*sm).causticSunRad = vec3<f32>(0.0);
  (*sm).skyIrr = vec3<f32>(0.0);
  return KernelShadingSurface(
    visible,
    max(surf.baseColor, vec3<f32>(0.0)) * opa,
    shadingN,
    clamp(max(surf.roughness, 0.02), 0.02, 1.0),
    0.0,
    vec3<f32>(df0),
    clamp(50.0 * df0, 0.0, 1.0),
    1.0,
    max(surf.emissive, vec3<f32>(0.0)),
    1.0,
  );
}

fn shadingModelPrepareDirectLighting(
  sm: ptr<function, KernelShadingModelState>,
  n: vec3<f32>,
  v: vec3<f32>,
) {
  (*sm).rray = slwWaterRefract(v, n, 1.0 / max((*sm).ior, 1.0001));
  (*sm).vdir = vec3<f32>(0.0);
  (*sm).causticSunDir = vec3<f32>(0.0, 1.0, 0.0);
  (*sm).causticSunRad = vec3<f32>(0.0);
}

fn shadingModelOnDirectionalLight(
  sm: ptr<function, KernelShadingModelState>,
  l: vec3<f32>,
  radiance: vec3<f32>,
) {
  (*sm).vdir += slwEvaluateLightPhase((*sm).rray.w > 0.5, (*sm).rray.xyz, l, (*sm).surf.phaseG) * radiance;
  let l2 = dot(l, l);
  if (l2 > 1e-12) {
    let ld = l * inverseSqrt(l2);
    if (ld.y > 0.05 && slwLuminance(radiance) > slwLuminance((*sm).causticSunRad)) {
      (*sm).causticSunDir = ld;
      (*sm).causticSunRad = radiance;
    }
  }
}

fn shadingModelSamplePlanarReflection(
  sm: ptr<function, KernelShadingModelState>,
  worldPos: vec3<f32>,
  n: vec3<f32>,
  v: vec3<f32>,
  camDist: f32,
  roughness: f32,
  isFront: bool,
) -> vec4<f32> {
  var prPos = worldPos;
  var prFade = 1.0;
  if (u_planar_reflection.capture.x != 0.0) {
    prPos = slwProjectFarPlanarPos(worldPos, v, camDist, (*sm).isFar);
    prFade = slwPlanarReflectionFrustumFade(
      u_planar_reflection.viewProjection,
      u_planar_reflection.plane,
      u_planar_reflection.capture,
      prPos,
      n,
      v,
    );
  }
  return select(
    vec4<f32>(0.0),
    samplePlanarReflection(
      u_planar_reflection,
      t_planar_reflection,
      s_env_cube,
      prPos,
      n,
      v,
      roughness,
    ) * prFade,
    isFront,
  );
}

struct SlwRefractedSample {
  sample: WaterSceneSample,
  viewDepthM: f32,
};

fn slwTraceRefractedBackdrop(
  pixelPos: vec2<f32>,
  worldPos: vec3<f32>,
  origPos: vec3<f32>,
  n: vec3<f32>,
  ogn: vec3<f32>,
  sdepth: f32,
  bdepth0: f32,
  sdGrad: vec2<f32>,
  wyGrad: vec2<f32>,
  refractionPixelNormalStrength: f32,
  refractionDepthBias: f32,
  rect: vec4<f32>,
  bdSize: vec2<f32>,
  camUnder: bool,
) -> SlwRefractedSample {
  let aspan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let stol = max(abs(sdGrad.x), abs(sdGrad.y));
  let baseSc = waterSceneSampleInRect(pixelPos, rect.xy, rect.zw);
  let buv0 = clamp(
    clamp(rect.xy + baseSc.uv * aspan, vec2<f32>(0.0), bdSize) / bdSize,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let bwh0 = u_view.inv_view_proj * vec4<f32>(
    buv0.x * 2.0 - 1.0,
    1.0 - buv0.y * 2.0,
    max(1e-12, baseSc.rawDepth),
    1.0,
  );
  let bw0 = select(worldPos, bwh0.xyz / bwh0.w, abs(bwh0.w) > 1e-8);
  let vertColM = max(0.0, worldPos.y - bw0.y);
  let gateDepthM = select(
    max(0.0, bdepth0 - sdepth),
    min(max(0.0, bdepth0 - sdepth), vertColM),
    baseSc.rawDepth > 1e-6 && !camUnder,
  );
  let bdepthPno = sdepth + gateDepthM;
  let offPx = slwBufferOffsetPx(
    n,
    ogn,
    refractionPixelNormalStrength,
    refractionDepthBias,
    bdepthPno,
    sdepth,
    aspan,
    bdSize,
  );
  let refr = slwSampleRefractedBelowWater(
    baseSc,
    pixelPos,
    sdepth,
    stol,
    sdGrad,
    offPx,
    u_view.ssr_proj_meta,
    rect.xy,
    rect.zw,
    worldPos.y,
    origPos.y,
    wyGrad,
    camUnder,
  );
  let refrPx = rect.xy + refr.uv * aspan;
  let sdepthRefr = max(0.0, sdepth + clamp(dot(sdGrad, refrPx - pixelPos), -2.0, 2.0));
  let rawVdepth = select(
    max(0.0, waterConvertFromDeviceZ(refr.rawDepth, u_view.ssr_proj_meta) - sdepthRefr),
    sdepth,
    SLW_CAMERA_IS_UNDERWATER,
  );
  let vdepth = slwClampAboveWaterViewDepthM(
    rawVdepth,
    max(0.0, bdepth0 - sdepth),
    refr,
    worldPos.y,
    origPos.y,
    wyGrad,
    camUnder,
  );
  return SlwRefractedSample(refr, vdepth);
}

fn slwEvaluateDeferredPlanarSpecular(
  planarRefl: vec4<f32>,
  f0Dielectric: vec3<f32>,
  dielectricF90: f32,
  surfaceDfg: vec2<f32>,
  ndotv: f32,
  ao: f32,
  roughness: f32,
  coverage: f32,
) -> vec3<f32> {
  if (planarRefl.a <= 0.0) {
    return vec3<f32>(0.0);
  }
  let prCov = clamp(planarRefl.a, 0.0, 1.0);
  let prRad = planarRefl.rgb / max(planarRefl.a, 1e-3);
  let prSingle = f0Dielectric * surfaceDfg.x + vec3<f32>(surfaceDfg.y * dielectricF90);
  let prSao = saturate(pow(max(ndotv + ao, 0.0), roughness * roughness) - 1.0 + ao);
  return (prRad * prSingle * prSao) * (clamp(coverage, 0.0, 1.0) * prCov);
}

#ifndef SLW_DEFERRED
// Above-water wave back-slopes at grazing elevation can reflect slightly below horizontal (r.y < 0).
// Physically those rays strike adjacent water waves reflecting the horizon sky, not a solid black lower hemisphere.
fn shadingModelAdjustEnvReflectionDir(
  rDirRot: vec3<f32>,
  n: vec3<f32>,
) -> vec3<f32> {
  return select(
    rDirRot,
    normalize(vec3<f32>(rDirRot.x, max(rDirRot.y, 0.015), rDirRot.z)),
    n.y > 0.0 && rDirRot.y < 0.015,
  );
}
#endif

fn shadingModelResolveIndirect(
  sm: ptr<function, KernelShadingModelState>,
  ctx: KernelShadingIndirectInput,
  sky: KernelIblLighting,
) -> KernelIblLighting {
  var indirectDiffuse = sky.diffuse;
  var indirectSpecular = sky.specular;
  var dynamicGiTrGi = ctx.dynamicGiTrGi;
  if (ctx.dynamicGiOpaqueGi && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    dynamicGiTrGi = kernel_sample_dynamic_gi_translucency_gi(
      ctx.worldPos,
      ctx.n,
      u_view.camera_pos_exposure.xyz,
    );
  }
  let baseHemi = select(
    ctx.baseHemiRaw,
    mix(ctx.baseHemiRaw, dynamicGiTrGi.rgb, dynamicGiTrGi.a),
    !ctx.hasEnv,
  );
  let skyIrr = select(
    select(ctx.baseHemiIrr, ctx.envIrrOut, ctx.hasEnv),
    slwResolveSkyDiffuseIrradiance(
      ctx.n,
      ctx.hasEnv,
      baseHemi,
      ctx.probeIrr,
      ctx.probeBlend,
      dynamicGiTrGi,
    ),
    ctx.dynamicGiOpaqueGi,
  );
  (*sm).skyIrr = skyIrr;
  if (ctx.dynamicGiOpaqueGi) {
    indirectDiffuse =
      ctx.baseDiff *
      eval_dielectric_diffuse_kd_dfg(ctx.f0Dielectric, ctx.dielectricF90, 0.0, ctx.surfaceDfg) *
      skyIrr *
      ctx.ao;
  }
#ifdef SLW_DEFERRED
  let pr = select(vec4<f32>(0.0), ctx.planarRefl, ctx.isFront);
  (*sm).prCov = clamp(pr.a, 0.0, 1.0);
  indirectSpecular = slwEvaluateDeferredPlanarSpecular(
    pr,
    ctx.f0Dielectric,
    ctx.dielectricF90,
    ctx.surfaceDfg,
    ctx.ndotv,
    ctx.ao,
    ctx.roughness,
    (*sm).surf.coverage,
  );
#endif
  return KernelIblLighting(indirectDiffuse, indirectSpecular);
}

fn shadingModelFinishLighting(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  n: vec3<f32>,
  v: vec3<f32>,
  f0Dielectric: vec3<f32>,
  dielectricF90: f32,
  surfaceDfg: vec2<f32>,
  outgoingLit: vec3<f32>,
) -> vec3<f32> {
  var lit = outgoingLit;
  let wvis = 1.0 - (*sm).opa;
  if (wvis > 0.0) {
    let bdSize = vec2<f32>(max(textureDimensions(slwOpaqueRawDepthTexture), vec2<u32>(1u)));
    let rect = slwViewportRect(bdSize);
    let rm = slwTraceRefractedBackdrop(
      in.pos.xy,
      in.world_pos,
      in.sm_v0.xyz,
      n,
      (*sm).ogn,
      (*sm).sdepth,
      (*sm).bdepth0,
      (*sm).sdGrad,
      (*sm).wyGrad,
      (*sm).surf.refractionPixelNormalStrength,
      (*sm).surf.refractionDepthBias,
      rect,
      bdSize,
      (*sm).camUnder,
    );
    let ebrdf = clamp(
      f0Dielectric * surfaceDfg.x + vec3<f32>(surfaceDfg.y * dielectricF90),
      vec3<f32>(0.0),
      vec3<f32>(1.0),
    );
    let vol = slwVolumeLuminance(
      (*sm).surf,
      rm.sample,
      in.world_pos,
      rm.viewDepthM,
      rect,
      bdSize,
      (*sm).skyIrr,
      (*sm).vdir,
      ebrdf,
    );
    let caustics = slwApplySeabedCaustics(
      (*sm).surf,
      rm.sample,
      in.world_pos,
      rm.viewDepthM,
      rect,
      bdSize,
      (*sm).skyIrr,
      ebrdf,
      v,
      (*sm).causticSunDir,
      (*sm).causticSunRad,
      (*sm).ior,
      (*sm).time,
      (*sm).camUnder,
      (*sm).isFar,
    );
    lit = max(lit + wvis * (vol + caustics), vec3<f32>(0.0));
  }
  if ((*sm).camUnder) {
    let tir = clamp((*sm).opa - (*sm).surf.foam, 0.0, 1.0);
    if (tir > 1e-4) {
      let tirScatt = max((*sm).surf.scattering, vec3<f32>(0.0));
      let tirExt = tirScatt + max((*sm).surf.absorption, vec3<f32>(0.0));
      let tirAlbedo = clamp(
        tirScatt / max(tirExt, vec3<f32>(1e-5)),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
      );
      let tirUp = normalize(vec3<f32>(-n.x, max(-n.y, 0.05), -n.z));
      let tirSky = slwEvalEnvIrradianceRot(tirUp);
      let tirSun =
        (*sm).causticSunRad *
        slwSchlickPhase((*sm).surf.phaseG, dot(-(*sm).causticSunDir, reflect(-v, n)));
      lit = max(lit + tir * ((tirSky * 0.25 + tirSun) * tirAlbedo), vec3<f32>(0.0));
    }
  }
  return lit;
}

#ifdef SLW_DEFERRED
struct KernelShadingOutput {
  @location(0) color: vec4<f32>,
#ifdef SLW_DEFERRED_COMPACT
  @location(1) gbA: u32,
#else
  @location(1) gbA: vec2<u32>,
#endif
  @location(2) gbB: u32,
#ifdef SLW_TEMPORAL
  @location(3) temporal: vec4<f32>,
#endif
};

fn shadingModelPackOutput(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  n: vec3<f32>,
  roughness: f32,
  litOut: vec3<f32>,
  alpha: f32,
) -> KernelShadingOutput {
  let ron = (*sm).df0 > 1e-5;
  let wf = select(0u, COMPACT_WATER_FLAG_REFLECTIONS, ron) |
    select(0u, COMPACT_WATER_FLAG_SSR, ron && roughness < 0.75);
  let rcov = clamp((*sm).surf.coverage, 0.0, 1.0) * clamp(1.0 - (*sm).prCov, 0.0, 1.0);
#ifdef SLW_DEFERRED_COMPACT
  let wb = encodeCompactWaterGBuffer(n, rcov, (*sm).df0, roughness, wf);
  let ga = wb.x;
  let gb = wb.y;
#else
  let ga = encodeFullWaterGBufferNormal(n, roughness, rcov, wf);
  let gb = encodeFullWaterGBufferSpecular((*sm).df0, rcov);
#endif
#ifdef SLW_TEMPORAL
  let temporalOut = packSceneTemporalV1(
    in.sm_v3,
    in.sm_v4,
    u_view.ssr_proj_meta,
    clamp(max((*sm).opa, 0.25), 0.0, 1.0),
  );
  return KernelShadingOutput(vec4<f32>(litOut, alpha), ga, gb, temporalOut);
#else
  return KernelShadingOutput(vec4<f32>(litOut, alpha), ga, gb);
#endif
}
#endif
