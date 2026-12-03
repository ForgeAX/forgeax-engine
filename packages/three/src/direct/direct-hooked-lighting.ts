// Zero-allocation PBR lighting, shadow-atlas, and fog uniform packer and GLSL injection for
// Three.js onBeforeCompile hooked MeshStandardMaterial / MeshLambertMaterial shaders in direct-kernel mode.

import type {
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelStandardShadowAtlasState,
  KernelStandardSkylightInput,
} from '@forgeax/engine-render-kernel';
import { type Matrix4, Vector3 } from 'three/src/Three.Core.js';

const MAX_HOOKED_DIR = 2;
const MAX_HOOKED_POINT = 8;
const MAX_HOOKED_SPOT = 4;
const MAX_HOOKED_SHADOW_SLOTS = 4;

const HOOKED_LIGHT_UNIFORM_DECLS = /* glsl */ `
varying vec3 fxWorldPos;
uniform vec4 fxDirectLightCounts;
uniform vec4 fxDirectHemiSky;
uniform vec4 fxDirectHemiGround;
uniform vec4 fxDirectDirDir[${MAX_HOOKED_DIR}];
uniform vec4 fxDirectDirColor[${MAX_HOOKED_DIR}];
uniform vec4 fxDirectPointPos[${MAX_HOOKED_POINT}];
uniform vec4 fxDirectPointColor[${MAX_HOOKED_POINT}];
uniform vec4 fxDirectSpotPos[${MAX_HOOKED_SPOT}];
uniform vec4 fxDirectSpotDir[${MAX_HOOKED_SPOT}];
uniform vec4 fxDirectSpotColor[${MAX_HOOKED_SPOT}];
uniform vec4 fxDirectSpotMeta[${MAX_HOOKED_SPOT}];
uniform sampler2D fxDirectShadowMap;
uniform mat4 fxDirectShadowVP[${MAX_HOOKED_SHADOW_SLOTS}];
uniform vec4 fxDirectShadowMeta;
uniform vec4 fxDirectShadowGrid;
uniform vec4 fxDirectPointShadowPos;
uniform vec4 fxDirectPointShadowMeta;
uniform samplerCube fxDirectEnvCube;
uniform vec4 fxDirectEnvMeta;
uniform vec4 fxDirectFogColor;
uniform vec4 fxDirectFogParams;

float fxDistanceAtten(float dist, float distSq, float range, float decay) {
  float atten = decay <= 0.001
    ? 1.0
    : (abs(decay - 2.0) < 0.001 ? (1.0 / distSq) : pow(max(dist, 0.05), -decay));
  if (range > 0.0 && range < 1e7) {
    float ratio = dist / range;
    float win = clamp(1.0 - ratio * ratio * ratio * ratio, 0.0, 1.0);
    atten *= win * win;
  }
  return atten;
}

float fxSampleShadowAtlas(int slot, vec3 wp, vec3 wn) {
  if (fxDirectShadowMeta.w < 0.5 || slot < 0 || slot > 3) return 1.0;
  vec3 biasedWp = wp + wn * 0.03;
  vec4 sc;
  if (slot == 0) sc = fxDirectShadowVP[0] * vec4(biasedWp, 1.0);
  else if (slot == 1) sc = fxDirectShadowVP[1] * vec4(biasedWp, 1.0);
  else if (slot == 2) sc = fxDirectShadowVP[2] * vec4(biasedWp, 1.0);
  else sc = fxDirectShadowVP[3] * vec4(biasedWp, 1.0);
  vec3 ndc = sc.xyz / max(sc.w, 1e-5);
  vec2 tuv = vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (tuv.x < 0.002 || tuv.x > 0.998 || tuv.y < 0.002 || tuv.y > 0.998 || ndc.z < 0.0 || ndc.z > 1.0) {
    return 1.0;
  }
  float cols = max(fxDirectShadowGrid.z, 1.0);
  float rows = max(fxDirectShadowGrid.w, 1.0);
  float fs = float(slot);
  vec2 tileScale = vec2(1.0 / cols, 1.0 / rows);
  vec2 tileOff = vec2(mod(fs, cols), floor(fs / cols)) * tileScale;
  vec2 texel = fxDirectShadowGrid.xy;
  vec2 minUv = tileOff + texel;
  vec2 maxUv = tileOff + tileScale - texel;
  vec2 baseUv = tileOff + tuv * tileScale;
  float cmpZ = ndc.z - fxDirectShadowMeta.z;
  float vis = 0.0;
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      vec2 suv = clamp(baseUv + vec2(float(ox), float(oy)) * texel * 1.5, minUv, maxUv);
      float d = texture2D(fxDirectShadowMap, suv).r;
      vis += cmpZ <= d ? 1.0 : 0.0;
    }
  }
  return vis / 9.0;
}

float fxSamplePointShadowAtlas(vec3 wp, vec3 wn) {
  if (fxDirectShadowMeta.w < 0.5 || fxDirectPointShadowPos.w < 0.0) return 1.0;
  vec3 d = (wp + wn * 0.04) - fxDirectPointShadowPos.xyz;
  vec3 ad = abs(d);
  float face = 0.0;
  float zEye = 1.0;
  vec2 ndcXY = vec2(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) { face = 0.0; zEye = d.x; ndcXY = vec2(d.z, d.y) / zEye; }
    else { face = 1.0; zEye = -d.x; ndcXY = vec2(-d.z, d.y) / zEye; }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) { face = 2.0; zEye = d.y; ndcXY = vec2(d.x, d.z) / zEye; }
    else { face = 3.0; zEye = -d.y; ndcXY = vec2(d.x, -d.z) / zEye; }
  } else {
    if (d.z >= 0.0) { face = 4.0; zEye = d.z; ndcXY = vec2(-d.x, d.y) / zEye; }
    else { face = 5.0; zEye = -d.z; ndcXY = vec2(d.x, d.y) / zEye; }
  }
  float nearZ = fxDirectPointShadowMeta.x;
  float farZ = fxDirectPointShadowMeta.y;
  if (zEye <= nearZ || zEye >= farZ) return 1.0;
  vec2 tuv = clamp(vec2(ndcXY.x * 0.5 + 0.5, 0.5 - ndcXY.y * 0.5), vec2(0.0), vec2(1.0));
  float slot = fxDirectPointShadowPos.w + face;
  float cols = max(fxDirectShadowGrid.z, 1.0);
  float rows = max(fxDirectShadowGrid.w, 1.0);
  vec2 tileScale = vec2(1.0 / cols, 1.0 / rows);
  vec2 tileOff = vec2(mod(slot, cols), floor(slot / cols)) * tileScale;
  vec2 texel = fxDirectShadowGrid.xy;
  vec2 minUv = tileOff + texel;
  vec2 maxUv = tileOff + tileScale - texel;
  vec2 baseUv = tileOff + tuv * tileScale;
  float ndcZ = (farZ * (zEye - nearZ)) / max(zEye * (farZ - nearZ), 1e-5);
  float cmpZ = ndcZ - fxDirectPointShadowMeta.w;
  float vis = 0.0;
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      vec2 suv = clamp(baseUv + vec2(float(ox), float(oy)) * texel * 1.5, minUv, maxUv);
      float sd = texture2D(fxDirectShadowMap, suv).r;
      vis += cmpZ <= sd ? 1.0 : 0.0;
    }
  }
  return vis / 9.0;
}
`;

const HOOKED_STANDARD_LIGHT_EVAL = /* glsl */ `
{
  vec3 fxN = normalize(geometryNormal);
  vec3 fxWorldN = normalize(inverseTransformDirection(fxN, viewMatrix));
  vec3 fxV = normalize(geometryViewDir);
  float fxNdotV = max(dot(fxN, fxV), 0.001);
  vec3 fxDiff = material.diffuseColor * RECIPROCAL_PI;
  vec3 fxF0 = material.specularColor;
  float fxRough = clamp(material.roughness, 0.045, 1.0);
  float fxAlpha = fxRough * fxRough;
  float fxA2 = fxAlpha * fxAlpha;
  float fxK = ((fxRough + 1.0) * (fxRough + 1.0)) * 0.125;

  int fxDirN = int(fxDirectLightCounts.x + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_DIR}; li++) {
    if (li >= fxDirN) break;
    vec3 fxL = normalize(fxDirectDirDir[li].xyz);
    float fxNdotL = max(dot(fxN, fxL), 0.0);
    if (fxNdotL > 0.0) {
      int fxSlot = int(floor(fxDirectDirDir[li].w + 0.5));
      float fxSh = fxSampleShadowAtlas(fxSlot, fxWorldPos, fxWorldN);
      if (fxSh > 0.0) {
        vec3 fxH = normalize(fxL + fxV);
        float fxNdotH = max(dot(fxN, fxH), 0.0);
        float fxHdotV = max(dot(fxH, fxV), 0.0);
        float fxDen = fxNdotH * fxNdotH * (fxA2 - 1.0) + 1.0;
        float fxD = fxA2 / max(PI * fxDen * fxDen, 1e-6);
        float fxG = (fxNdotV / max(fxNdotV * (1.0 - fxK) + fxK, 1e-5)) *
                    (fxNdotL / max(fxNdotL * (1.0 - fxK) + fxK, 1e-5));
        vec3 fxF = fxF0 + (vec3(1.0) - fxF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
        vec3 fxSpec = (fxD * fxG * fxF) / max(4.0 * fxNdotV * fxNdotL, 0.001);
        vec3 fxKd = vec3(1.0) - fxF;
        vec3 fxRad = fxDirectDirColor[li].rgb * (fxNdotL * fxSh);
        reflectedLight.directDiffuse += fxKd * fxDiff * fxRad;
        reflectedLight.directSpecular += fxSpec * fxRad;
#ifdef USE_CLEARCOAT
        float fxCcRough = clamp(material.clearcoatRoughness, 0.04, 1.0);
        float fxCcA = fxCcRough * fxCcRough;
        float fxCcA2 = fxCcA * fxCcA;
        float fxCcK = ((fxCcRough + 1.0) * (fxCcRough + 1.0)) * 0.125;
        vec3 fxCcN = normalize(geometryClearcoatNormal);
        float fxCcNdotL = max(dot(fxCcN, fxL), 0.0);
        float fxCcNdotV = max(dot(fxCcN, fxV), 0.001);
        if (fxCcNdotL > 0.0) {
          float fxCcNdotH = max(dot(fxCcN, fxH), 0.0);
          float fxCcDen = fxCcNdotH * fxCcNdotH * (fxCcA2 - 1.0) + 1.0;
          float fxCcD = fxCcA2 / max(PI * fxCcDen * fxCcDen, 1e-6);
          float fxCcG = (fxCcNdotV / max(fxCcNdotV * (1.0 - fxCcK) + fxCcK, 1e-5)) *
                        (fxCcNdotL / max(fxCcNdotL * (1.0 - fxCcK) + fxCcK, 1e-5));
          vec3 fxCcF = material.clearcoatF0 + (vec3(material.clearcoatF90) - material.clearcoatF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
          clearcoatSpecularDirect += ((fxCcD * fxCcG * fxCcF) / max(4.0 * fxCcNdotV * fxCcNdotL, 0.001)) * (fxDirectDirColor[li].rgb * (fxCcNdotL * fxSh));
        }
#endif
      }
    }
  }

  int fxPointN = int(fxDirectLightCounts.y + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_POINT}; li++) {
    if (li >= fxPointN) break;
    vec3 fxToL = fxDirectPointPos[li].xyz - geometryPosition;
    float fxDistSq = max(dot(fxToL, fxToL), 0.0025);
    float fxDist = sqrt(fxDistSq);
    vec3 fxL = fxToL / fxDist;
    float fxNdotL = max(dot(fxN, fxL), 0.0);
    if (fxNdotL > 0.0) {
      float fxAtten = fxDistanceAtten(fxDist, fxDistSq, fxDirectPointPos[li].w, fxDirectPointColor[li].w);
      if (fxAtten > 0.0 && fxDirectPointShadowPos.w >= 0.0 && li == int(floor(fxDirectPointShadowMeta.z + 0.5))) {
        fxAtten *= fxSamplePointShadowAtlas(fxWorldPos, fxWorldN);
      }
      if (fxAtten > 0.0) {
        vec3 fxH = normalize(fxL + fxV);
        float fxNdotH = max(dot(fxN, fxH), 0.0);
        float fxHdotV = max(dot(fxH, fxV), 0.0);
        float fxDen = fxNdotH * fxNdotH * (fxA2 - 1.0) + 1.0;
        float fxD = fxA2 / max(PI * fxDen * fxDen, 1e-6);
        float fxG = (fxNdotV / max(fxNdotV * (1.0 - fxK) + fxK, 1e-5)) *
                    (fxNdotL / max(fxNdotL * (1.0 - fxK) + fxK, 1e-5));
        vec3 fxF = fxF0 + (vec3(1.0) - fxF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
        vec3 fxSpec = (fxD * fxG * fxF) / max(4.0 * fxNdotV * fxNdotL, 0.001);
        vec3 fxKd = vec3(1.0) - fxF;
        vec3 fxRad = fxDirectPointColor[li].rgb * (fxAtten * fxNdotL);
        reflectedLight.directDiffuse += fxKd * fxDiff * fxRad;
        reflectedLight.directSpecular += fxSpec * fxRad;
#ifdef USE_CLEARCOAT
        float fxCcRough = clamp(material.clearcoatRoughness, 0.04, 1.0);
        float fxCcA = fxCcRough * fxCcRough;
        float fxCcA2 = fxCcA * fxCcA;
        float fxCcK = ((fxCcRough + 1.0) * (fxCcRough + 1.0)) * 0.125;
        vec3 fxCcN = normalize(geometryClearcoatNormal);
        float fxCcNdotL = max(dot(fxCcN, fxL), 0.0);
        float fxCcNdotV = max(dot(fxCcN, fxV), 0.001);
        if (fxCcNdotL > 0.0) {
          float fxCcNdotH = max(dot(fxCcN, fxH), 0.0);
          float fxCcDen = fxCcNdotH * fxCcNdotH * (fxCcA2 - 1.0) + 1.0;
          float fxCcD = fxCcA2 / max(PI * fxCcDen * fxCcDen, 1e-6);
          float fxCcG = (fxCcNdotV / max(fxCcNdotV * (1.0 - fxCcK) + fxCcK, 1e-5)) *
                        (fxCcNdotL / max(fxCcNdotL * (1.0 - fxCcK) + fxCcK, 1e-5));
          vec3 fxCcF = material.clearcoatF0 + (vec3(material.clearcoatF90) - material.clearcoatF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
          clearcoatSpecularDirect += ((fxCcD * fxCcG * fxCcF) / max(4.0 * fxCcNdotV * fxCcNdotL, 0.001)) * (fxDirectPointColor[li].rgb * (fxCcNdotL * fxAtten));
        }
#endif
      }
    }
  }

  int fxSpotN = int(fxDirectLightCounts.z + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_SPOT}; li++) {
    if (li >= fxSpotN) break;
    vec3 fxToL = fxDirectSpotPos[li].xyz - geometryPosition;
    float fxDistSq = max(dot(fxToL, fxToL), 0.0025);
    float fxDist = sqrt(fxDistSq);
    vec3 fxL = fxToL / fxDist;
    float fxNdotL = max(dot(fxN, fxL), 0.0);
    if (fxNdotL > 0.0) {
      float fxAtten = fxDistanceAtten(fxDist, fxDistSq, fxDirectSpotPos[li].w, fxDirectSpotMeta[li].x);
      vec3 fxSpotDir = normalize(fxDirectSpotDir[li].xyz);
      float fxCosTheta = dot(-fxL, fxSpotDir);
      float fxOuterCos = fxDirectSpotDir[li].w;
      float fxInnerCos = max(fxDirectSpotColor[li].w, fxOuterCos + 0.0005);
      fxAtten *= smoothstep(fxOuterCos, fxInnerCos, fxCosTheta);
      if (fxAtten > 0.0) {
        int fxSlot = int(floor(fxDirectSpotMeta[li].y + 0.5));
        fxAtten *= fxSampleShadowAtlas(fxSlot, fxWorldPos, fxWorldN);
      }
      if (fxAtten > 0.0) {
        vec3 fxH = normalize(fxL + fxV);
        float fxNdotH = max(dot(fxN, fxH), 0.0);
        float fxHdotV = max(dot(fxH, fxV), 0.0);
        float fxDen = fxNdotH * fxNdotH * (fxA2 - 1.0) + 1.0;
        float fxD = fxA2 / max(PI * fxDen * fxDen, 1e-6);
        float fxG = (fxNdotV / max(fxNdotV * (1.0 - fxK) + fxK, 1e-5)) *
                    (fxNdotL / max(fxNdotL * (1.0 - fxK) + fxK, 1e-5));
        vec3 fxF = fxF0 + (vec3(1.0) - fxF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
        vec3 fxSpec = (fxD * fxG * fxF) / max(4.0 * fxNdotV * fxNdotL, 0.001);
        vec3 fxKd = vec3(1.0) - fxF;
        vec3 fxRad = fxDirectSpotColor[li].rgb * (fxAtten * fxNdotL);
        reflectedLight.directDiffuse += fxKd * fxDiff * fxRad;
        reflectedLight.directSpecular += fxSpec * fxRad;
#ifdef USE_CLEARCOAT
        float fxCcRough = clamp(material.clearcoatRoughness, 0.04, 1.0);
        float fxCcA = fxCcRough * fxCcRough;
        float fxCcA2 = fxCcA * fxCcA;
        float fxCcK = ((fxCcRough + 1.0) * (fxCcRough + 1.0)) * 0.125;
        vec3 fxCcN = normalize(geometryClearcoatNormal);
        float fxCcNdotL = max(dot(fxCcN, fxL), 0.0);
        float fxCcNdotV = max(dot(fxCcN, fxV), 0.001);
        if (fxCcNdotL > 0.0) {
          float fxCcNdotH = max(dot(fxCcN, fxH), 0.0);
          float fxCcDen = fxCcNdotH * fxCcNdotH * (fxCcA2 - 1.0) + 1.0;
          float fxCcD = fxCcA2 / max(PI * fxCcDen * fxCcDen, 1e-6);
          float fxCcG = (fxCcNdotV / max(fxCcNdotV * (1.0 - fxCcK) + fxCcK, 1e-5)) *
                        (fxCcNdotL / max(fxCcNdotL * (1.0 - fxCcK) + fxCcK, 1e-5));
          vec3 fxCcF = material.clearcoatF0 + (vec3(material.clearcoatF90) - material.clearcoatF0) * pow(clamp(1.0 - fxHdotV, 0.0, 1.0), 5.0);
          clearcoatSpecularDirect += ((fxCcD * fxCcG * fxCcF) / max(4.0 * fxCcNdotV * fxCcNdotL, 0.001)) * (fxDirectSpotColor[li].rgb * (fxCcNdotL * fxAtten));
        }
#endif
      }
    }
  }

  vec3 fxViewUp = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  float fxHemiW = dot(fxN, fxViewUp) * 0.5 + 0.5;
  vec3 fxHemi = mix(fxDirectHemiGround.rgb, fxDirectHemiSky.rgb, fxHemiW) * fxDirectLightCounts.w;
  vec3 fxFIbl = fxF0 + (max(vec3(1.0 - fxRough), fxF0) - fxF0) * pow(clamp(1.0 - fxNdotV, 0.0, 1.0), 5.0);
  reflectedLight.indirectDiffuse += material.diffuseColor * (vec3(1.0) - fxFIbl) * fxHemi;
  vec3 fxEnvSpec = fxHemi;
  if (fxDirectEnvMeta.x > 0.0) {
    vec3 fxWorldV = normalize(cameraPosition - fxWorldPos);
    vec3 fxEnvR = reflect(-fxWorldV, fxWorldN);
    float fxEnvMip = clamp(fxRough * fxDirectEnvMeta.y, 0.0, fxDirectEnvMeta.y);
    fxEnvSpec = textureLod(fxDirectEnvCube, fxEnvR, fxEnvMip).rgb * fxDirectEnvMeta.x;
  }
  reflectedLight.indirectSpecular += fxEnvSpec * fxFIbl * (1.0 - fxRough * 0.45) * fxDirectHemiSky.w;
#ifdef USE_CLEARCOAT
  {
    vec3 fxCcN = normalize(geometryClearcoatNormal);
    vec3 fxCcWorldN = normalize(inverseTransformDirection(fxCcN, viewMatrix));
    float fxCcNdotV = max(dot(fxCcN, fxV), 0.001);
    float fxCcR = clamp(material.clearcoatRoughness, 0.04, 1.0);
    vec3 fxCcFIbl = material.clearcoatF0 + (vec3(material.clearcoatF90) - material.clearcoatF0) * pow(clamp(1.0 - fxCcNdotV, 0.0, 1.0), 5.0);
    vec3 fxCcEnv = fxHemi;
    if (fxDirectEnvMeta.x > 0.0) {
      vec3 fxCcWorldV = normalize(cameraPosition - fxWorldPos);
      vec3 fxCcRefl = reflect(-fxCcWorldV, fxCcWorldN);
      float fxCcMip = clamp(fxCcR * fxDirectEnvMeta.y, 0.0, fxDirectEnvMeta.y);
      fxCcEnv = textureLod(fxDirectEnvCube, fxCcRefl, fxCcMip).rgb * fxDirectEnvMeta.x;
    }
    clearcoatSpecularIndirect += fxCcEnv * fxCcFIbl * (1.0 - fxCcR * 0.45) * fxDirectHemiSky.w;
  }
#endif
}
`;

const HOOKED_LAMBERT_LIGHT_EVAL = /* glsl */ `
{
  vec3 fxN = normalize(geometryNormal);
  vec3 fxWorldN = normalize(inverseTransformDirection(fxN, viewMatrix));
  vec3 fxDiff = material.diffuseColor * RECIPROCAL_PI;
  int fxDirN = int(fxDirectLightCounts.x + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_DIR}; li++) {
    if (li >= fxDirN) break;
    float fxNdotL = max(dot(fxN, normalize(fxDirectDirDir[li].xyz)), 0.0);
    if (fxNdotL > 0.0) {
      int fxSlot = int(floor(fxDirectDirDir[li].w + 0.5));
      float fxSh = fxSampleShadowAtlas(fxSlot, fxWorldPos, fxWorldN);
      reflectedLight.directDiffuse += fxDiff * fxDirectDirColor[li].rgb * (fxNdotL * fxSh);
    }
  }
  int fxPointN = int(fxDirectLightCounts.y + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_POINT}; li++) {
    if (li >= fxPointN) break;
    vec3 fxToL = fxDirectPointPos[li].xyz - geometryPosition;
    float fxDistSq = max(dot(fxToL, fxToL), 0.0025);
    float fxDist = sqrt(fxDistSq);
    float fxNdotL = max(dot(fxN, fxToL / fxDist), 0.0);
    float fxAtten = fxDistanceAtten(fxDist, fxDistSq, fxDirectPointPos[li].w, fxDirectPointColor[li].w);
    reflectedLight.directDiffuse += fxDiff * fxDirectPointColor[li].rgb * (fxAtten * fxNdotL);
  }
  int fxSpotN = int(fxDirectLightCounts.z + 0.5);
  for (int li = 0; li < ${MAX_HOOKED_SPOT}; li++) {
    if (li >= fxSpotN) break;
    vec3 fxToL = fxDirectSpotPos[li].xyz - geometryPosition;
    float fxDistSq = max(dot(fxToL, fxToL), 0.0025);
    float fxDist = sqrt(fxDistSq);
    vec3 fxL = fxToL / fxDist;
    float fxNdotL = max(dot(fxN, fxL), 0.0);
    if (fxNdotL > 0.0) {
      float fxAtten = fxDistanceAtten(fxDist, fxDistSq, fxDirectSpotPos[li].w, fxDirectSpotMeta[li].x);
      vec3 fxSpotDir = normalize(fxDirectSpotDir[li].xyz);
      float fxOuterCos = fxDirectSpotDir[li].w;
      float fxInnerCos = max(fxDirectSpotColor[li].w, fxOuterCos + 0.0005);
      fxAtten *= smoothstep(fxOuterCos, fxInnerCos, dot(-fxL, fxSpotDir));
      if (fxAtten > 0.0) {
        int fxSlot = int(floor(fxDirectSpotMeta[li].y + 0.5));
        fxAtten *= fxSampleShadowAtlas(fxSlot, fxWorldPos, fxWorldN);
      }
      reflectedLight.directDiffuse += fxDiff * fxDirectSpotColor[li].rgb * (fxAtten * fxNdotL);
    }
  }
  vec3 fxViewUp = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  vec3 fxHemi = mix(fxDirectHemiGround.rgb, fxDirectHemiSky.rgb, dot(fxN, fxViewUp) * 0.5 + 0.5) * fxDirectLightCounts.w;
  reflectedLight.indirectDiffuse += material.diffuseColor * fxHemi;
}
`;

const HOOKED_FOG_EVAL = /* glsl */ `
if (fxDirectFogColor.w > 0.5) {
  float fxFogDepth = length(vViewPosition);
  float fxFogFactor = 0.0;
  if (fxDirectFogColor.w < 1.5) {
    fxFogFactor = 1.0 - exp(-fxDirectFogParams.x * fxFogDepth);
  } else if (fxDirectFogColor.w < 2.5) {
    float fxFd = fxDirectFogParams.x * fxFogDepth;
    fxFogFactor = 1.0 - exp(-fxFd * fxFd);
  } else {
    fxFogFactor = smoothstep(fxDirectFogParams.y, fxDirectFogParams.z, fxFogDepth);
  }
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fxDirectFogColor.rgb, clamp(fxFogFactor, 0.0, 1.0));
}
`;

export function isLitHookedMaterialType(materialType: string): boolean {
  return (
    materialType === 'MeshStandardMaterial' ||
    materialType === 'MeshPhysicalMaterial' ||
    materialType === 'MeshLambertMaterial'
  );
}

export function injectDirectHookedVertexGlsl(vertexShader: string, materialType: string): string {
  if (!isLitHookedMaterialType(materialType)) return vertexShader;
  if (!vertexShader.includes('#include <project_vertex>')) return vertexShader;
  const withVarying = vertexShader.includes('#include <common>')
    ? vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 fxWorldPos;')
    : `varying vec3 fxWorldPos;\n${vertexShader}`;
  return withVarying.replace(
    '#include <project_vertex>',
    `#include <project_vertex>
#ifdef USE_INSTANCING
  fxWorldPos = (modelMatrix * (instanceMatrix * vec4(transformed, 1.0))).xyz;
#else
  fxWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
#endif`,
  );
}

export function injectDirectHookedLightingGlsl(
  fragmentShader: string,
  materialType: string,
): string {
  if (!isLitHookedMaterialType(materialType)) {
    return fragmentShader;
  }
  if (!fragmentShader.includes('#include <lights_fragment_end>')) {
    return fragmentShader;
  }
  const withDecls = fragmentShader.includes('#include <common>')
    ? fragmentShader.replace(
        '#include <common>',
        `#include <common>\n${HOOKED_LIGHT_UNIFORM_DECLS}`,
      )
    : `${HOOKED_LIGHT_UNIFORM_DECLS}\n${fragmentShader}`;
  const evalSnippet =
    materialType === 'MeshStandardMaterial' || materialType === 'MeshPhysicalMaterial'
      ? HOOKED_STANDARD_LIGHT_EVAL
      : HOOKED_LAMBERT_LIGHT_EVAL;
  const withLighting = withDecls.replace(
    '#include <lights_fragment_end>',
    `${evalSnippet}\n#include <lights_fragment_end>`,
  );
  return withLighting.includes('#include <fog_fragment>')
    ? withLighting.replace('#include <fog_fragment>', `#include <fog_fragment>\n${HOOKED_FOG_EVAL}`)
    : withLighting;
}

const tempPos = new Vector3();
const tempDir = new Vector3();

function makeVec4Array(count: number): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) out.push([0, 0, 0, 0]);
  return out;
}

function makeMat4Array(count: number): Float32Array[] {
  const out: Float32Array[] = [];
  for (let i = 0; i < count; i++) {
    const m = new Float32Array(16);
    m[0] = 1;
    m[5] = 1;
    m[10] = 1;
    m[15] = 1;
    out.push(m);
  }
  return out;
}

function fogModeCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  if (mode === 'linear') return 3;
  return 0;
}

export class DirectHookedLightPacker {
  private readonly counts: [number, number, number, number] = [0, 0, 0, 0];
  private readonly hemiSky: [number, number, number, number] = [0, 0, 0, 0];
  private readonly hemiGround: [number, number, number, number] = [0, 0, 0, 0];
  private readonly dirDir = makeVec4Array(MAX_HOOKED_DIR);
  private readonly dirColor = makeVec4Array(MAX_HOOKED_DIR);
  private readonly pointPos = makeVec4Array(MAX_HOOKED_POINT);
  private readonly pointColor = makeVec4Array(MAX_HOOKED_POINT);
  private readonly spotPos = makeVec4Array(MAX_HOOKED_SPOT);
  private readonly spotDir = makeVec4Array(MAX_HOOKED_SPOT);
  private readonly spotColor = makeVec4Array(MAX_HOOKED_SPOT);
  private readonly spotMeta = makeVec4Array(MAX_HOOKED_SPOT);
  private readonly shadowVps = makeMat4Array(MAX_HOOKED_SHADOW_SLOTS);
  private readonly shadowMeta: [number, number, number, number] = [1 / 1024, 1, 0.002, 0];
  private readonly shadowGrid: [number, number, number, number] = [1 / 1024, 1 / 1024, 1, 1];
  private readonly pointShadowPos: [number, number, number, number] = [0, 0, 0, -1];
  private readonly pointShadowMeta: [number, number, number, number] = [0.1, 30, -1, 0.0025];
  private readonly envMeta: [number, number, number, number] = [0, 0, 0, 0];
  private baseEnvIntensity = 0;
  private baseEnvMaxMip = 0;
  private readonly fogColor: [number, number, number, number] = [0, 0, 0, 0];
  private readonly fogParams: [number, number, number, number] = [0, 10, 100, 0];

  attachTo(owned: Record<string, unknown>): void {
    owned.fxDirectLightCounts = this.counts;
    owned.fxDirectHemiSky = this.hemiSky;
    owned.fxDirectHemiGround = this.hemiGround;
    owned.fxDirectDirDir = this.dirDir;
    owned.fxDirectDirColor = this.dirColor;
    owned.fxDirectPointPos = this.pointPos;
    owned.fxDirectPointColor = this.pointColor;
    owned.fxDirectSpotPos = this.spotPos;
    owned.fxDirectSpotDir = this.spotDir;
    owned.fxDirectSpotColor = this.spotColor;
    owned.fxDirectSpotMeta = this.spotMeta;
    owned.fxDirectShadowVP = this.shadowVps;
    owned.fxDirectShadowMeta = this.shadowMeta;
    owned.fxDirectShadowGrid = this.shadowGrid;
    owned.fxDirectPointShadowPos = this.pointShadowPos;
    owned.fxDirectPointShadowMeta = this.pointShadowMeta;
    owned.fxDirectEnvMeta = this.envMeta;
    owned.fxDirectFogColor = this.fogColor;
    owned.fxDirectFogParams = this.fogParams;
  }

  setEnvMapIntensity(envMapIntensity: number, overrideCubeMipCount?: number): void {
    this.hemiSky[3] = envMapIntensity;
    if (overrideCubeMipCount !== undefined) {
      this.envMeta[0] = 1.0;
      this.envMeta[1] = Math.max(0, overrideCubeMipCount - 1);
    } else {
      this.envMeta[0] = this.baseEnvIntensity;
      this.envMeta[1] = this.baseEnvMaxMip;
    }
  }

  private packDirLight(
    idx: number,
    l: KernelStandardLightInput,
    viewMatrix: Matrix4,
    hasShadow: boolean,
  ): void {
    const dir = l.direction ?? [0, -1, 0];
    tempDir.set(-dir[0], -dir[1], -dir[2]).transformDirection(viewMatrix);
    const dstD = this.dirDir[idx] as [number, number, number, number];
    dstD[0] = tempDir.x;
    dstD[1] = tempDir.y;
    dstD[2] = tempDir.z;
    dstD[3] = hasShadow && l.castShadow === true ? 0 : -1;
    const dstC = this.dirColor[idx] as [number, number, number, number];
    dstC[0] = l.color[0] * l.intensity;
    dstC[1] = l.color[1] * l.intensity;
    dstC[2] = l.color[2] * l.intensity;
    dstC[3] = 0;
  }

  private packPointLight(idx: number, l: KernelStandardLightInput, viewMatrix: Matrix4): void {
    const pos = l.position ?? [0, 0, 0];
    tempPos.set(pos[0], pos[1], pos[2]).applyMatrix4(viewMatrix);
    const dstP = this.pointPos[idx] as [number, number, number, number];
    dstP[0] = tempPos.x;
    dstP[1] = tempPos.y;
    dstP[2] = tempPos.z;
    dstP[3] = l.range ?? 0;
    const dstC = this.pointColor[idx] as [number, number, number, number];
    dstC[0] = l.color[0] * l.intensity;
    dstC[1] = l.color[1] * l.intensity;
    dstC[2] = l.color[2] * l.intensity;
    dstC[3] = l.decay ?? 2;
  }

  private packSpotLight(
    idx: number,
    l: KernelStandardLightInput,
    viewMatrix: Matrix4,
    hasShadow: boolean,
  ): void {
    const pos = l.position ?? [0, 0, 0];
    const dir = l.direction ?? [0, -1, 0];
    tempPos.set(pos[0], pos[1], pos[2]).applyMatrix4(viewMatrix);
    tempDir.set(dir[0], dir[1], dir[2]).transformDirection(viewMatrix);
    const outerCos = l.outerConeCos ?? 0.5;
    const innerCos = l.innerConeCos ?? Math.min(1, outerCos + (1 - outerCos) * 0.35);
    const dstP = this.spotPos[idx] as [number, number, number, number];
    dstP[0] = tempPos.x;
    dstP[1] = tempPos.y;
    dstP[2] = tempPos.z;
    dstP[3] = l.range ?? 0;
    const dstD = this.spotDir[idx] as [number, number, number, number];
    dstD[0] = tempDir.x;
    dstD[1] = tempDir.y;
    dstD[2] = tempDir.z;
    dstD[3] = outerCos;
    const dstC = this.spotColor[idx] as [number, number, number, number];
    dstC[0] = l.color[0] * l.intensity;
    dstC[1] = l.color[1] * l.intensity;
    dstC[2] = l.color[2] * l.intensity;
    dstC[3] = innerCos;
    const dstM = this.spotMeta[idx] as [number, number, number, number];
    dstM[0] = l.decay ?? 2;
    dstM[1] =
      hasShadow && l.castShadow === true && l.cascadeCount !== undefined && l.cascadeCount >= 1
        ? Math.min(3, l.cascadeCount - 1)
        : -1;
    dstM[2] = 0;
    dstM[3] = 0;
  }

  private packShadowAtlas(shadowAtlas: KernelStandardShadowAtlasState | undefined): boolean {
    if (shadowAtlas === undefined) {
      this.shadowMeta[3] = 0;
      this.pointShadowPos[3] = -1;
      this.pointShadowMeta[2] = -1;
      return false;
    }
    const atlasW = Math.max(1, shadowAtlas.atlasWidth ?? shadowAtlas.atlasDim);
    const atlasH = Math.max(1, shadowAtlas.atlasHeight ?? shadowAtlas.atlasDim);
    this.shadowMeta[0] = 1 / atlasW;
    this.shadowMeta[1] = shadowAtlas.cascadeCount;
    this.shadowMeta[2] = 0.002;
    this.shadowMeta[3] = 1;
    this.shadowGrid[0] = 1 / atlasW;
    this.shadowGrid[1] = 1 / atlasH;
    this.shadowGrid[2] = Math.max(
      1,
      shadowAtlas.atlasCols ?? (shadowAtlas.cascadeCount > 1 ? 2 : 1),
    );
    this.shadowGrid[3] = Math.max(
      1,
      shadowAtlas.atlasRows ?? (shadowAtlas.cascadeCount > 1 ? 2 : 1),
    );
    for (let c = 0; c < MAX_HOOKED_SHADOW_SLOTS; c++) {
      const src = shadowAtlas.vps[Math.min(c, shadowAtlas.cascadeCount - 1)];
      if (src !== undefined) {
        (this.shadowVps[c] as Float32Array).set(src.subarray(0, 16), 0);
      }
    }
    const ps = shadowAtlas.pointShadow;
    if (ps !== undefined) {
      this.pointShadowPos[0] = ps.position[0];
      this.pointShadowPos[1] = ps.position[1];
      this.pointShadowPos[2] = ps.position[2];
      this.pointShadowPos[3] = ps.baseSlot;
      this.pointShadowMeta[0] = ps.near;
      this.pointShadowMeta[1] = ps.far;
      this.pointShadowMeta[2] = -1;
      this.pointShadowMeta[3] = 0.0025;
    } else {
      this.pointShadowPos[3] = -1;
      this.pointShadowMeta[2] = -1;
    }
    return true;
  }

  private packFog(fog: KernelStandardFogInput | undefined): void {
    const mode = fogModeCode(fog?.mode);
    this.fogColor[0] = fog?.color[0] ?? 0;
    this.fogColor[1] = fog?.color[1] ?? 0;
    this.fogColor[2] = fog?.color[2] ?? 0;
    this.fogColor[3] = mode;
    this.fogParams[0] = fog?.density ?? 0;
    this.fogParams[1] = fog?.near ?? 10;
    this.fogParams[2] = fog?.far ?? 100;
    this.fogParams[3] = 0;
  }

  pack(
    lights: readonly KernelStandardLightInput[],
    skylight: KernelStandardSkylightInput,
    viewMatrix: Matrix4,
    envMapIntensity: number,
    shadowAtlas?: KernelStandardShadowAtlasState,
    fog?: KernelStandardFogInput,
    envCube?: {
      readonly envCubeIntensity?: number | undefined;
      readonly envCubeMipCount?: number | undefined;
    },
  ): void {
    const hasShadow = this.packShadowAtlas(shadowAtlas);
    this.packFog(fog);
    const cubeIntensity = envCube?.envCubeIntensity ?? 0;
    this.baseEnvIntensity = cubeIntensity > 0 ? cubeIntensity : 0;
    this.baseEnvMaxMip = Math.max(0, (envCube?.envCubeMipCount ?? 1) - 1);
    this.envMeta[0] = this.baseEnvIntensity;
    this.envMeta[1] = this.baseEnvMaxMip;
    this.envMeta[2] = 0;
    this.envMeta[3] = 0;
    let dCount = 0;
    let pCount = 0;
    let sCount = 0;
    const pointShadowGlobalIdx = shadowAtlas?.pointShadow?.lightIndex ?? -1;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l === undefined || l.intensity <= 0) continue;
      if (l.kind === 'directional' && dCount < MAX_HOOKED_DIR) {
        this.packDirLight(dCount++, l, viewMatrix, hasShadow);
      } else if (l.kind === 'point' && pCount < MAX_HOOKED_POINT) {
        if (i === pointShadowGlobalIdx) {
          this.pointShadowMeta[2] = pCount;
        }
        this.packPointLight(pCount++, l, viewMatrix);
      } else if (l.kind === 'spot' && sCount < MAX_HOOKED_SPOT) {
        this.packSpotLight(sCount++, l, viewMatrix, hasShadow);
      }
    }
    this.counts[0] = dCount;
    this.counts[1] = pCount;
    this.counts[2] = sCount;
    this.counts[3] = skylight.intensity ?? 1;
    this.hemiSky[0] = skylight.skyColor[0];
    this.hemiSky[1] = skylight.skyColor[1];
    this.hemiSky[2] = skylight.skyColor[2];
    this.hemiSky[3] = envMapIntensity;
    const gnd = skylight.groundColor ?? skylight.skyColor;
    this.hemiGround[0] = gnd[0];
    this.hemiGround[1] = gnd[1];
    this.hemiGround[2] = gnd[2];
    this.hemiGround[3] = 0;
  }
}
