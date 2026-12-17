
fn slwWorldDeltaToLocal(m: mat4x4<f32>, deltaWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let adj0 = cross(c1, c2);
  let adj1 = cross(c2, c0);
  let adj2 = cross(c0, c1);
  let det = dot(c0, adj0);
  let invDet = select(1.0 / det, 0.0, abs(det) < 1e-12);
  return vec3<f32>(dot(adj0, deltaWorld), dot(adj1, deltaWorld), dot(adj2, deltaWorld)) * invDet;
}

fn slwWorldNormalToLocal(m: mat4x4<f32>, normalWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let detSign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  return vec3<f32>(dot(c0, normalWorld), dot(c1, normalWorld), dot(c2, normalWorld)) * detSign;
}

fn slwSampleFluidField(worldXZ: vec2<f32>) -> vec4<f32> {
  if (u_mat.extra[__FX_RTPL_0__u].x < 0.5) { return vec4<f32>(0.0); }
  let grid = u_mat.extra[__FX_RTPL_1__u];
  let uv = (worldXZ - grid.xy) * grid.zw + vec2<f32>(0.5);
  if (any(uv <= vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { return vec4<f32>(0.0); }
  let dims = vec2<i32>(textureDimensions(waterFluidTexture, 0));
  let pos = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(pos));
  let fr = pos - vec2<f32>(base);
  let last = max(dims - vec2<i32>(1), vec2<i32>(0));
  let a = textureLoad(waterFluidTexture, clamp(base, vec2<i32>(0), last), 0);
  let b = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let c = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let d = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y) * smoothstep(0.0, 0.05, edge);
}

fn slwOceanModeFlags() -> u32 {
  return u32(max(u_mat.extra[__FX_RTPL_2__u].w, 0.0) + 0.5);
}

fn slwOceanOutside(worldXZ: vec2<f32>) -> bool {
  let flags = slwOceanModeFlags();
  let worldMode = (flags >> 2u) & 3u;
  if (worldMode == 0u) { return false; }
  let at = worldXZ * u_mat.extra[__FX_RTPL_3__u].y - u_mat.extra[__FX_RTPL_4__u].xy;
  return any(at < vec2<f32>(0.0)) || any(at > vec2<f32>(1.0));
}

fn slwSampleBilinearPeriodic(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(tex, 0)), vec2<i32>(1));
  let pos = fract(uv) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  return mix(
    mix(textureLoad(tex, a, 0), textureLoad(tex, vec2<i32>(b.x, a.y), 0), fr.x),
    mix(textureLoad(tex, vec2<i32>(a.x, b.y), 0), textureLoad(tex, b, 0), fr.x),
    fr.y,
  );
}

fn slwOceanHeight(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || (flags & 2u) == 0u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[__FX_RTPL_5__u].y - u_mat.extra[__FX_RTPL_6__u].xy;
  return slwSampleBilinearPeriodic(waterOceanTexture, uv).w;
}

fn slwOceanSlope(worldXZ: vec2<f32>) -> vec2<f32> {
  let flags = slwOceanModeFlags();
  var slope = vec2<f32>(0.0);
  if ((flags & 1u) != 0u && !slwOceanOutside(worldXZ)) {
    let uv = worldXZ * u_mat.extra[__FX_RTPL_7__u].y - u_mat.extra[__FX_RTPL_8__u].xy;
    let n = normalize(slwSampleBilinearPeriodic(waterOceanTexture, uv).xyz);
    slope = slope + (n.xz / max(n.y, 0.05)) * u_mat.extra[__FX_RTPL_9__u].z;
  }
  let detailInv = u_mat.extra[__FX_RTPL_10__u].z;
  if (detailInv > 0.0) {
    let dn = normalize(slwSampleBilinearPeriodic(NormalDetailTex, worldXZ * detailInv).xyz);
    slope = slope + dn.xz * u_mat.extra[__FX_RTPL_11__u].w;
  }
  return slope;
}

fn slwOceanFoam(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || ((flags >> 2u) & 3u) < 2u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[__FX_RTPL_12__u].y - u_mat.extra[__FX_RTPL_13__u].xy;
  return slwSampleBilinearPeriodic(waterOceanFoamTexture, uv).x;
}

fn slwDecodeFallbackBathy(s: vec4<f32>, fallbackDepth: f32) -> f32 {
  if (s.b < 0.5) { return fallbackDepth; }
  let macroD = s.r * 64.0 - 4.0;
  let shoreD = s.g * 6.0 - 1.0;
  return mix(macroD, shoreD, smoothstep(4.5, 3.0, macroD)) + u_mat.extra[13].w;
}

fn slwSampleFallbackBathy(worldXZ: vec2<f32>, fallbackDepth: f32) -> vec2<f32> {
  let invSpan = u_mat.extra[8].zw;
  if (invSpan.x <= 0.0 || invSpan.y <= 0.0 || waterInfoDescriptor.centerAndExtent.z > 0.0) {
    return vec2<f32>(fallbackDepth, 1.0);
  }
  let uv = (worldXZ - u_mat.extra[8].xy) * invSpan;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    let edgeD = max(max(0.0 - uv.x, uv.x - 1.0), max(0.0 - uv.y, uv.y - 1.0));
    let bedVis = 1.0 - smoothstep(0.0, 0.08, edgeD);
    return vec2<f32>(mix(max(fallbackDepth, 36.0), fallbackDepth, bedVis), bedVis);
  }
  let dims = max(vec2<i32>(textureDimensions(waterInfoTexture, 0)), vec2<i32>(1));
  let maxC = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s = mix(
    mix(
      textureLoad(waterInfoTexture, clamp(p0, vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    mix(
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    f.y,
  );
  if (s.b < 0.5) { return vec2<f32>(max(fallbackDepth, 36.0), 0.0); }
  return vec2<f32>(slwDecodeFallbackBathy(s, fallbackDepth), 1.0);
}

fn slwFarZoneWaveWeight(localXZ: vec2<f32>) -> f32 {
  let innerR = u_mat.extra[9].xy;
  let outerR = u_mat.extra[9].zw;
  if (outerR.x <= innerR.x + 1.0 && outerR.y <= innerR.y + 1.0) { return 1.0; }
  let wx = 1.0 - smoothstep(innerR.x, max(innerR.x + 1.0, outerR.x), abs(localXZ.x));
  let wz = 1.0 - smoothstep(innerR.y, max(innerR.y + 1.0, outerR.y), abs(localXZ.y));
  return wx * wz;
}

fn slwResolveBodyDepthAndVis(bodyIdx: u32, worldXZ: vec2<f32>) -> vec2<f32> {
  let hd = waterBodyHeightDepth(bodyIdx, worldXZ, vec3<f32>(0.0));
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    return vec2<f32>(hd.y, select(0.0, 1.0, hd.z > 0.5));
  }
  if (u_mat.extra[8].z > 0.0) {
    return slwSampleFallbackBathy(worldXZ, hd.y);
  }
  return vec2<f32>(hd.y, 1.0);
}

fn slwFragmentDepthAndVis(worldXZ: vec2<f32>, vsDepthAndVis: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    let info = waterInfoHeightDepth(worldXZ);
    if (info.z > 0.5) { return vec2<f32>(info.y, 1.0); }
    return vec2<f32>(vsDepthAndVis.x, 0.0);
  }
  if (u_mat.extra[8].z > 0.0) {
    return slwSampleFallbackBathy(worldXZ, vsDepthAndVis.x);
  }
  return vsDepthAndVis;
}

fn slwFragmentVelocity(worldXZ: vec2<f32>, vsFlow: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
    let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
    let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
    let info = textureLoad(waterInfoTexture, p, 0);
    if (info.z > 0.0 || info.w > 0.0) {
      return info.xy * (2.0 * max(waterInfoDescriptor.heightRange.w, 10.24)) - vec2<f32>(max(waterInfoDescriptor.heightRange.w, 10.24));
    }
  }
  return vsFlow;
}
