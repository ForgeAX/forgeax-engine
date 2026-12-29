// Built-in GPU HDR Studio Softbox Equirectangular Environment generator (`forgeax::proc-studio-env`).
// Produces a linear HDR `rgba16float` equirectangular environment map with configurable
// key/fill/rim softbox panels, overhead strip light, studio dome gradient, optional
// photographer dark contrast flags, and up to 8 custom light or negative-fill cards.

struct ProcStudioEnvParams {
  _textureSize : vec2<f32>,
  _pad0 : vec2<f32>,
  zenithColor : vec4<f32>,
  horizonColor : vec4<f32>,
  floorColor : vec4<f32>,
  keyColor : vec4<f32>,
  keyConfig : vec4<f32>,
  fillColor : vec4<f32>,
  fillConfig : vec4<f32>,
  rimColor : vec4<f32>,
  rimConfig : vec4<f32>,
  overheadColor : vec4<f32>,
  overheadConfig : vec4<f32>,
  cardMeta : vec4<f32>,
  cardColors : array<vec4<f32>, 8>,
  cardConfigs : array<vec4<f32>, 8>,
  cardSoftness : array<vec4<f32>, 2>,
};

@group(0) @binding(0) var<uniform> params : ProcStudioEnvParams;

fn _studioDirFromAzEl(azimuth : f32, elevation : f32) -> vec3<f32> {
  let ce = cos(elevation);
  return vec3<f32>(ce * cos(azimuth), sin(elevation), ce * sin(azimuth));
}

fn _studioSoftboxMask(dir : vec3<f32>, cfg : vec4<f32>) -> f32 {
  let halfW = max(cfg.z, 0.02);
  let halfH = max(cfg.w, 0.02);
  let center = _studioDirFromAzEl(cfg.x, cfg.y);
  let d = dot(dir, center);
  if (d <= 0.05) {
    return 0.0;
  }
  let refUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(center.y) > 0.96);
  let right = normalize(cross(refUp, center));
  let up = cross(center, right);
  let proj = dir / d - center;
  let local = vec2<f32>(dot(proj, right), dot(proj, up));
  let halfExt = vec2<f32>(tan(min(halfW, 1.35)), tan(min(halfH, 1.35)));
  let radius = min(halfExt.x, halfExt.y) * 0.22;
  let q = abs(local) - (halfExt - vec2<f32>(radius));
  let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  let edge = max(min(halfExt.x, halfExt.y) * 0.16, 0.02);
  let body = 1.0 - smoothstep(-edge, edge, dist);
  // Natural softbox scrim falloff: brighter hot core, smooth edge darkening.
  let coreDist = length(local / max(halfExt, vec2<f32>(1e-4)));
  let scrim = mix(1.0, 0.62, saturate(coreDist * coreDist));
  return body * scrim;
}

fn _studioCardMask(dir : vec3<f32>, cfg : vec4<f32>, softness : f32) -> f32 {
  let halfW = max(cfg.z, 0.015);
  let halfH = max(cfg.w, 0.015);
  let center = _studioDirFromAzEl(cfg.x, cfg.y);
  let d = dot(dir, center);
  if (d <= 0.05) {
    return 0.0;
  }
  let refUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(center.y) > 0.96);
  let right = normalize(cross(refUp, center));
  let up = cross(center, right);
  let proj = dir / d - center;
  let local = vec2<f32>(dot(proj, right), dot(proj, up));
  let halfExt = vec2<f32>(tan(min(halfW, 1.35)), tan(min(halfH, 1.35)));
  let s = clamp(select(softness, 0.16, softness <= 0.0), 0.02, 1.0);
  let minExt = min(halfExt.x, halfExt.y);
  let radius = min(minExt * (s * 1.375), minExt * 0.45);
  let q = abs(local) - (halfExt - vec2<f32>(radius));
  let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  let edge = max(minExt * s, 0.006);
  let body = 1.0 - smoothstep(-edge, edge, dist);
  // Crisp strip cards stay evenly lit across their face; softer cards get natural scrim falloff.
  let coreDist = length(local / max(halfExt, vec2<f32>(1e-4)));
  let scrimFloor = mix(0.94, 0.62, saturate(s / 0.16));
  let scrim = mix(1.0, scrimFloor, saturate(coreDist * coreDist));
  return body * scrim;
}

@fragment
fn fs_studio_env(@builtin(position) position : vec4<f32>) -> @location(0) vec4<f32> {
  let uv = position.xy / max(params._textureSize, vec2<f32>(1.0));
  let phi = (uv.x - 0.5) * 6.28318530718;
  let theta = uv.y * 3.14159265359;
  let sinT = sin(theta);
  let dir = vec3<f32>(sinT * cos(phi), cos(theta), sinT * sin(phi));

  // Smooth studio cyclorama dome: floor bounce -> warm/neutral horizon -> zenith.
  let upT = saturate(dir.y);
  let downT = saturate(-dir.y);
  let upperDome = mix(params.horizonColor.rgb, params.zenithColor.rgb, pow(upT, 0.72));
  let lowerDome = mix(params.horizonColor.rgb, params.floorColor.rgb, pow(downT, 0.55));
  var col = select(lowerDome, upperDome, dir.y >= 0.0);

  // Subtle vertical dark contrast flags (black foam-core cards) along flanks so
  // specular metals & curved bevels catch rich dark-to-bright tonal transitions.
  let flagStrength = saturate(params.overheadConfig.z);
  if (flagStrength > 0.0) {
    let bandY = 1.0 - smoothstep(0.18, 0.55, abs(dir.y + 0.04));
    let sideAbs = abs(dir.z);
    let bandSide = smoothstep(0.58, 0.86, sideAbs) * (1.0 - smoothstep(0.92, 1.0, sideAbs));
    col *= 1.0 - flagStrength * 0.58 * bandY * bandSide;
  }

  // Primary key, cool fill, and rim softboxes.
  col += params.keyColor.rgb * max(params.keyColor.w, 0.0) * _studioSoftboxMask(dir, params.keyConfig);
  col += params.fillColor.rgb * max(params.fillColor.w, 0.0) * _studioSoftboxMask(dir, params.fillConfig);
  col += params.rimColor.rgb * max(params.rimColor.w, 0.0) * _studioSoftboxMask(dir, params.rimConfig);

  // Overhead studio softbox strip/canopy (elongated along X for sleek horizontal metal glints).
  let ovIntensity = max(params.overheadColor.w, 0.0);
  if (ovIntensity > 0.0 && dir.y > 0.1) {
    let ovRad = max(params.overheadConfig.x, 0.08);
    let ovSoft = max(params.overheadConfig.y, 0.04);
    let projTop = dir.xz / max(dir.y, 0.15);
    let stripExt = vec2<f32>(ovRad * 1.45, ovRad * 0.62);
    let qTop = abs(projTop) - stripExt;
    let dTop = length(max(qTop, vec2<f32>(0.0))) + min(max(qTop.x, qTop.y), 0.0);
    let topMask = 1.0 - smoothstep(-ovSoft, ovSoft, dTop);
    let topCore = mix(1.0, 0.68, saturate(dot(projTop / max(stripExt, vec2<f32>(1e-4)), projTop / max(stripExt, vec2<f32>(1e-4))) * 0.5));
    col += params.overheadColor.rgb * ovIntensity * topMask * topCore;
  }

  // Optional custom directional studio light cards & dark negative-fill flags (up to 8).
  let cardCount = min(u32(max(params.cardMeta.x, 0.0) + 0.5), 8u);
  for (var i = 0u; i < cardCount; i = i + 1u) {
    let cColor = params.cardColors[i];
    let cCfg = params.cardConfigs[i];
    let sVec = params.cardSoftness[i >> 2u];
    let lane = i & 3u;
    let cSoft = select(
      select(sVec.x, sVec.y, lane == 1u),
      select(sVec.z, sVec.w, lane == 3u),
      lane >= 2u,
    );
    let mask = _studioCardMask(dir, cCfg, cSoft);
    if (cColor.w < 0.0) {
      col *= mix(1.0, max(0.0, 1.0 + cColor.w), mask);
    } else if (cColor.w > 0.0) {
      col += cColor.rgb * cColor.w * mask;
    }
  }

  let exposure = max(params.overheadConfig.w, 0.0);
  return vec4<f32>(clamp(col * exposure, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
}
