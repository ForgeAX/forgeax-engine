// SI-metric (m, m/s, m^-1) ForgeaX RH Y-up 4-BGL Single-Layer Water lowering:
// SingleLayerWaterShading:45-244, SingleLayerWaterCommon:47-162, DistortionCommon:9-103,
// SingleLayerWaterComposite:68-69 & BasePassPixelShader:1698 (CameraIsUnderWater = false),
// ParticipatingMediaCommon:85-117, WaterMeshVertexFactory:354-576.

import type {
  CustomSurfaceModelProvider,
  CustomSurfaceModelResolveContext,
  CustomSurfaceResolution,
} from '@forgeax/engine-render/kernel';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardCustomShaderOptions,
  LAYOUT_FAMILY_SCENE_4BGL,
} from '@forgeax/engine-render-kernel';
import {
  SCENE_TEMPORAL_WGSL,
  SINGLE_LAYER_WATER_SURFACE_V1_WGSL,
  STANDARD_GBUFFER_WGSL,
} from '@forgeax/engine-shader';
import type {
  MaterialAsset,
  MaterialParameter,
  MaterialStaticSwitches,
  MaterialValue,
} from '@forgeax/engine-types';
import {
  SINGLE_LAYER_WATER_PASS_MODULE,
  WATER_DEFAULT_DEFORMATION_MODULE,
  WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA,
  WATER_SURFACE_SHADER_MODULE,
} from '../material-family.js';
import {
  preprocessWaterWgslModule,
  WATER_ADVANCED_SAMPLING_RAW_WGSL,
  WATER_DEFORMATION_DEFAULT_WGSL,
  WATER_DEFORMATION_INPUT_WGSL,
  WATER_DEFORMATION_V1_ABI_WGSL,
  WATER_FLUID_RAW_WGSL,
  WATER_SURFACE_WGSL,
  WATER_WAVES_WGSL,
} from '../shaders/embedded.js';
import {
  buildWaterSlwMaterialLayout,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_MATERIAL_USER_BINDING_START,
} from './wave-material.js';

export const SINGLE_LAYER_WATER_SURFACE_MODEL = 'single-layer-water' as const;
export const SINGLE_LAYER_WATER_KERNEL_QUEUE = 2550;

export const WATER_SLW_USER_BINDING_SLOTS = Object.freeze({
  riverFlowNormalTexture: WATER_MATERIAL_USER_BINDING_START,
  riverFlowNormalSampler: WATER_MATERIAL_USER_BINDING_START + 1,
  riverTimeNoiseTexture: WATER_MATERIAL_USER_BINDING_START + 2,
  riverTimeNoiseSampler: WATER_MATERIAL_USER_BINDING_START + 3,
  extraUserBindingStart: WATER_MATERIAL_USER_BINDING_START + 4,
} as const);

export type SlwVertexFactoryMode = 'auto' | 'quadtree' | 'static-mesh';

export interface CompileSingleLayerWaterOptions {
  readonly asset: MaterialAsset;
  readonly surfaceWgsl?: string | undefined;
  readonly deformationWgsl?: string | undefined;
  readonly staticSwitches?: MaterialStaticSwitches | undefined;
  readonly vertexMode?: SlwVertexFactoryMode | undefined;
  readonly hasFluidVelocity?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
}

export interface CompiledSingleLayerWaterProgramSet {
  readonly signature: string;
  readonly forwardWgsl: string;
  readonly deferredFullWgsl: string;
  readonly deferredFullTemporalWgsl: string;
  readonly deferredCompactWgsl: string;
  readonly deferredCompactTemporalWgsl: string;
  readonly paramSlots: NonNullable<CustomSurfaceResolution['paramSlots']>;
  readonly customTextureParams: NonNullable<CustomSurfaceResolution['customTextureParams']>;
  readonly customSamplerParams: NonNullable<CustomSurfaceResolution['customSamplerParams']>;
  readonly customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[];
}

export interface RegisterSingleLayerWaterProgramKeys {
  readonly customShaderKey: KernelResourceKey;
  readonly customDeferredGbufferShaderKey: KernelResourceKey;
  readonly compactDeferredShaderKey: KernelResourceKey;
}

type SlwParamSlot = NonNullable<CustomSurfaceResolution['paramSlots']>[number];
type SlwVariant =
  | 'forward'
  | 'deferred-full'
  | 'deferred-full-temporal'
  | 'deferred-compact'
  | 'deferred-compact-temporal';

const stripDirectives = (wgsl: string): string =>
  wgsl.replace(/^\s*#(?:define_import_path|import|pragma)\b[^\n]*\n?/gm, '');

const CLEAN_WAVES_WGSL = stripDirectives(WATER_WAVES_WGSL);
const CLEAN_GBUFFER_WGSL = stripDirectives(STANDARD_GBUFFER_WGSL);
const CLEAN_TEMPORAL_WGSL = stripDirectives(SCENE_TEMPORAL_WGSL);
const CLEAN_SURFACE_V1_WGSL = stripDirectives(SINGLE_LAYER_WATER_SURFACE_V1_WGSL);
//  SingleLayerWaterCommon:47-162 & SingleLayerWaterShading:126-160:
// Decouple slwOpaqueRawDepthTexture pixel coordinates & sub-viewport rect from scene backdrop dimensions
// so a 1x1 placeholder backdrop never collapses full-screen depth taps to the viewport center or leaks white texels.
function buildSlwSceneSamplingWgsl(backdropTexIdent: 't_ssr_history' | 't_scene_backdrop'): string {
  return /* wgsl */ `struct WaterSceneSample {
  color: vec3<f32>,
  rawDepth: f32,
  uv: vec2<f32>,
};

fn waterNormalizeSubViewportRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let safeSize = max(sizeF, vec2<f32>(1.0));
  let validRect = rectMaxPx.x > rectMinPx.x + 1e-4 && rectMaxPx.y > rectMinPx.y + 1e-4;
  let minPx = select(vec2<f32>(0.0), clamp(floor(rectMinPx), vec2<f32>(0.0), safeSize - vec2<f32>(1.0)), validRect);
  let maxPx = select(safeSize, clamp(floor(rectMaxPx), minPx + vec2<f32>(1.0), safeSize), validRect);
  return vec4<f32>(minPx, maxPx);
}

fn waterRefractionSafeRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, sizeF);
  let midPx = 0.5 * (rect.xy + rect.zw);
  let safeMin = min(rect.xy + vec2<f32>(0.55), midPx);
  let safeMax = max(safeMin, rect.zw - vec2<f32>(0.55));
  return vec4<f32>(safeMin, safeMax);
}

fn waterClampSubViewportRectPos(
  pixelPos: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec2<f32> {
  let bounds = waterRefractionSafeRectPx(rectMinPx, rectMaxPx, sizeF);
  return clamp(pixelPos, bounds.xy, bounds.zw);
}

fn waterConvertFromDeviceZ(deviceZ: f32, projection: vec4<f32>) -> f32 {
  let clampedZ = clamp(deviceZ, 0.0, 1.0);
  if (projection.z >= 0.5) {
    let nearM = projection.x;
    let farM = max(projection.y, nearM + 1e-4);
    return farM - clampedZ * (farM - nearM);
  }
  let nearM = max(projection.x, 1e-4);
  let farM = max(projection.y, nearM + 0.1);
  let nearOverFar = select(0.0, nearM / farM, projection.y > nearM && projection.y < 1.0e20);
  return nearM / max(clampedZ + (1.0 - clampedZ) * nearOverFar, 1e-7);
}

fn waterConvertToDeviceZ(sceneDepthM: f32, projection: vec4<f32>) -> f32 {
  if (projection.z >= 0.5) {
    let nearM = projection.x;
    let farM = max(projection.y, nearM + 1e-4);
    return clamp((farM - sceneDepthM) / max(farM - nearM, 1e-7), 0.0, 1.0);
  }
  let nearM = max(projection.x, 1e-4);
  let farM = max(projection.y, nearM + 0.1);
  let nearOverFar = select(0.0, nearM / farM, projection.y > nearM && projection.y < 1.0e20);
  let invDepthRatio = nearM / max(sceneDepthM, 1e-7);
  return clamp((invDepthRatio - nearOverFar) / max(1.0 - nearOverFar, 1e-7), 0.0, 1.0);
}

fn waterSceneSampleInRect(
  pixelPosition: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  let rawColorDims = textureDimensions(${backdropTexIdent});
  let hasValidBackdrop = rawColorDims.x > 1u || rawColorDims.y > 1u;
  let colorSize = max(vec2<i32>(rawColorDims), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let clampedDepthPos = waterClampSubViewportRectPos(pixelPosition, depthRect.xy, depthRect.zw, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let depthPixel = clamp(vec2<i32>(floor(clampedDepthPos)), minDepthPx, maxDepthPx);
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let uv = clamp((vec2<f32>(depthPixel) + vec2<f32>(0.5) - depthRect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  var backdropColor = vec3<f32>(0.0);
  if (hasValidBackdrop) {
    let colorScale = colorSizeF / depthSizeF;
    let colorRect = waterNormalizeSubViewportRectPx(depthRect.xy * colorScale, depthRect.zw * colorScale, colorSizeF);
    let minColorPx = vec2<i32>(floor(colorRect.xy));
    let maxColorPx = max(minColorPx, vec2<i32>(floor(colorRect.zw)) - vec2<i32>(1));
    let colorPixel = clamp(vec2<i32>(floor(clampedDepthPos * colorScale)), minColorPx, maxColorPx);
    backdropColor = textureLoad(${backdropTexIdent}, colorPixel, 0).rgb;
  }
  return WaterSceneSample(
    backdropColor,
    textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0),
    uv,
  );
}

fn waterSceneSample(pixelPosition: vec2<f32>) -> WaterSceneSample {
  let sizeF = vec2<f32>(max(textureDimensions(slwOpaqueRawDepthTexture), vec2<u32>(1u)));
  return waterSceneSampleInRect(pixelPosition, vec2<f32>(0.0), sizeF);
}

fn waterRefractedSceneSampleBilateralInRect(
  original: WaterSceneSample,
  pixelPosition: vec2<f32>,
  waterSurfaceDepthM: f32,
  slopeToleranceM: f32,
  offset: vec2<f32>,
  projection: vec4<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  if (all(abs(offset) <= vec2<f32>(1e-5))) {
    return original;
  }
  let rawColorDims = textureDimensions(${backdropTexIdent});
  let hasValidBackdrop = rawColorDims.x > 1u || rawColorDims.y > 1u;
  let colorSize = max(vec2<i32>(rawColorDims), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let invDepthSize = vec2<f32>(1.0) / depthSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let colorScale = colorSizeF / depthSizeF;
  let colorRect = waterNormalizeSubViewportRectPx(depthRect.xy * colorScale, depthRect.zw * colorScale, colorSizeF);
  let minColorPx = vec2<i32>(floor(colorRect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(colorRect.zw)) - vec2<i32>(1));
  let displacedDepthPos = waterClampSubViewportRectPos(pixelPosition + offset, depthRect.xy, depthRect.zw, depthSizeF);
  //  SingleLayerWaterCommon:123, 129: bias UV by (0.5 / 256.0) * InvTexSize before 2x2 Gather block selection.
  let biasedUv = displacedDepthPos * invDepthSize + vec2<f32>(0.5 / 256.0) * invDepthSize;
  let position = biasedUv * depthSizeF - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  var colorSum = vec3<f32>(0.0);
  var sceneDepthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightsSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      let depthPixel = clamp(first + vec2<i32>(x, y), minDepthPx, maxDepthPx);
      let tapDepthPos = vec2<f32>(depthPixel) + vec2<f32>(0.5);
      let tapDeviceZ = textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0);
      let tapSceneDepth = waterConvertFromDeviceZ(tapDeviceZ, projection);
      //  SingleLayerWaterCommon:138: reject foreground taps where (SceneDepth + SlopeTolerance) < WaterSurfaceSceneDepth.
      let bilateralWeight = select(0.0, 1.0, (tapSceneDepth + slopeToleranceM) >= waterSurfaceDepthM);
      let finalWeight = bilinearWeight * bilateralWeight;
      if (finalWeight > 0.0) {
        weightsSum += finalWeight;
        sceneDepthSum += tapSceneDepth * finalWeight;
        if (hasValidBackdrop) {
          let colorTapPos = waterClampSubViewportRectPos(tapDepthPos * colorScale, colorRect.xy, colorRect.zw, colorSizeF);
          let colorPixel = clamp(vec2<i32>(floor(colorTapPos)), minColorPx, maxColorPx);
          colorSum += textureLoad(${backdropTexIdent}, colorPixel, 0).rgb * finalWeight;
        }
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
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let viewportUv = clamp((uvSum * invWeightsSum - depthRect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(colorSum * invWeightsSum, outDeviceZ, viewportUv);
}`;
}

const SLW_HELPERS_WGSL = /* wgsl */ `const SLW_FOUR_PI: f32 = 12.566370614359172;
const SLW_CAMERA_IS_UNDERWATER: bool = false;
fn slwSchlickPhase(g: f32, cosTheta: f32) -> f32 {
  let k = 1.55 * g - 0.55 * g * g * g; let d = max(1.0 + k * cosTheta, 1e-4); return (1.0 - k * k) / (SLW_FOUR_PI * d * d);
}
fn slwWaterRefract(viewDir: vec3<f32>, normalWS: vec3<f32>, eta: f32) -> vec4<f32> {
  let cosI = dot(viewDir, normalWS); let cosT2 = 1.0 - eta * eta * (1.0 - cosI * cosI);
  if (cosT2 < 0.0) { return vec4<f32>(reflect(-viewDir, normalWS), 0.0); }
  return vec4<f32>((eta * cosI - select(-1.0, 1.0, cosI >= 0.0) * sqrt(cosT2)) * normalWS - eta * viewDir, 1.0);
}
fn slwEvaluateLightPhase(hasRay: bool, rayDir: vec3<f32>, toLightDir: vec3<f32>, g: f32) -> f32 {
  return select(0.0, slwSchlickPhase(g, dot(-toLightDir, rayDir)), hasRay);
}
fn slwViewportRect(bdSize: vec2<f32>) -> vec4<f32> {
  let vpOff = max(u_view.frame_time_viewport.zw, vec2<f32>(0.0));
  let vpW = f32(u_view.view_flags.y & 0xffffu); let vpH = f32((u_view.view_flags.y >> 16u) & 0xffffu);
  let rmin = clamp(vpOff, vec2<f32>(0.0), max(bdSize - vec2<f32>(1.0), vec2<f32>(0.0)));
  return vec4<f32>(rmin, clamp(rmin + select(bdSize, vec2<f32>(vpW, vpH), vpW > 1.0 && vpH > 1.0), rmin + vec2<f32>(1.0), bdSize));
}
fn slwBufferOffsetPx(nWS: vec3<f32>, gnWS: vec3<f32>, strength: f32, biasM: f32, bDepthM: f32, sDepthM: f32, aspan: vec2<f32>, bdSize: vec2<f32>) -> vec2<f32> {
  let vn = normalize((u_view.view_mat * vec4<f32>(nWS, 0.0)).xyz); let vgn = normalize((u_view.view_mat * vec4<f32>(gnWS, 0.0)).xyz);
  let ps = vec2<f32>(length(vec3<f32>(u_view.view_proj[0].x, u_view.view_proj[1].x, u_view.view_proj[2].x)), length(vec3<f32>(u_view.view_proj[0].y, u_view.view_proj[1].y, u_view.view_proj[2].y)));
  let gate = clamp((bDepthM - sDepthM - biasM) / max(0.01, clamp(abs(biasM * 0.5), 0.0, 0.50)), 0.0, 1.0) * 4.0 * clamp((bDepthM - sDepthM) / 0.30, 0.0, 1.0);
  return (vgn.xy - vn.xy) * (strength - 1.0) * vec2<f32>(0.1656, -0.1656) * ps * gate * aspan;
}
fn slwVolumeLuminance(surf: SingleLayerWaterSurfaceData, refr: WaterSceneSample, wpos: vec3<f32>, vDepthM: f32, rect: vec4<f32>, bdSize: vec2<f32>, ambIrr: vec3<f32>, vDir: vec3<f32>, eBrdf: vec3<f32>) -> vec3<f32> {
  let scatt = max(surf.scattering, vec3<f32>(0.0)); let ext = scatt + max(surf.absorption, vec3<f32>(0.0));
  let cscale = mix(vec3<f32>(1.0), max(surf.colorScaleBehindWater, vec3<f32>(0.0)), clamp(vDepthM * 2.0, 0.0, 1.0));
  let buv = clamp(clamp(rect.xy + refr.uv * max(rect.zw - rect.xy, vec2<f32>(1.0)), vec2<f32>(0.0), bdSize) / bdSize, vec2<f32>(0.0), vec2<f32>(1.0));
  let bwh = u_view.inv_view_proj * vec4<f32>(buv.x * 2.0 - 1.0, 1.0 - buv.y * 2.0, max(1e-12, refr.rawDepth), 1.0);
  let bw = select(wpos, bwh.xyz / bwh.w, abs(bwh.w) > 1e-8);
  let bLum = (refr.color / max(u_view.camera_pos_exposure.w, 1e-4)) * exp(-max(0.0, wpos.y - bw.y) * ext);
  let trans = exp(-ext * vDepthM); let sScatt = clamp(scatt * (vec3<f32>(1.0) - trans) / max(ext, vec3<f32>(1e-5)), vec3<f32>(0.0), vec3<f32>(1.0));
  return ((ambIrr * 0.25 + vDir) * sScatt + trans * (bLum * cscale)) * (vec3<f32>(1.0) - eBrdf);
}
fn slwEvalEnvIrradianceRot(d: vec3<f32>) -> vec3<f32> {
  if (u_view.env_sky_sh[6].w > 0.5) {
    let shLin = vec4<f32>(d, 1.0); let shQuad = d.xyzz * d.yzzx; let shDiff = d.x * d.x - d.y * d.y;
    let shA = vec3<f32>(dot(u_view.env_sky_sh[0], shLin), dot(u_view.env_sky_sh[1], shLin), dot(u_view.env_sky_sh[2], shLin));
    let shB = vec3<f32>(dot(u_view.env_sky_sh[3], shQuad), dot(u_view.env_sky_sh[4], shQuad), dot(u_view.env_sky_sh[5], shQuad));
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
    return waterRefractedSceneSampleBilateralInRect(original, pixelPosition, waterSurfaceDepthM, slopeToleranceM, offset, projection, rectMinPx, rectMaxPx);
  }
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let depthSizeF = vec2<f32>(depthSize);
  let invDepthSize = vec2<f32>(1.0) / depthSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let displacedDepthPos = waterClampSubViewportRectPos(pixelPosition + offset, depthRect.xy, depthRect.zw, depthSizeF);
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
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) * select(1.0 - fraction.y, fraction.y, y == 1);
      let depthPixel = clamp(first + vec2<i32>(x, y), minDepthPx, maxDepthPx);
      let tapDepthPos = vec2<f32>(depthPixel) + vec2<f32>(0.5);
      let tapDeltaPx = tapDepthPos - pixelPosition;
      let expectedWaterDepthM = max(0.0, waterSurfaceDepthM + clamp(dot(waterDepthGradPx, tapDeltaPx), -2.0, 2.0));
      let tapDeviceZ = textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0);
      let tapSceneDepth = waterConvertFromDeviceZ(tapDeviceZ, projection);
      let tapUv = clamp((tapDepthPos - depthRect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
      let depthAccept = select(0.0, 1.0, (tapSceneDepth + slopeToleranceM) >= expectedWaterDepthM);
      var heightAccept = 1.0;
      if (tapDeviceZ > 1e-6) {
        let tapWorldH = u_view.inv_view_proj * vec4<f32>(tapUv.x * 2.0 - 1.0, 1.0 - tapUv.y * 2.0, tapDeviceZ, 1.0);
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
  let viewportUv = clamp((uvSum * invWeightsSum - depthRect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(colorSum * invWeightsSum, outDeviceZ, viewportUv);
}
fn slwClampAboveWaterViewDepthM(rawViewDepthM: f32, refr: WaterSceneSample, wposY: f32, origPosY: f32, waterYGradPx: vec2<f32>, cameraUnderwater: bool) -> f32 {
  if (cameraUnderwater || refr.rawDepth <= 1e-6) {
    return rawViewDepthM;
  }
  let heightTolM = clamp(length(waterYGradPx) + 0.06, 0.06, 0.25);
  let waterCeilY = max(wposY, origPosY) + heightTolM;
  let refrUv = clamp(refr.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let refrWorldH = u_view.inv_view_proj * vec4<f32>(refrUv.x * 2.0 - 1.0, 1.0 - refrUv.y * 2.0, refr.rawDepth, 1.0);
  let refrWorldY = select(waterCeilY, refrWorldH.y / refrWorldH.w, abs(refrWorldH.w) > 1e-8);
  return select(rawViewDepthM, min(rawViewDepthM, max(wposY - origPosY, 0.0) * 2.0), refrWorldY > waterCeilY);
}
fn slwPlanarReflectionFrustumFade(viewProj: mat4x4<f32>, plane: vec4<f32>, capture: vec4<f32>, position: vec3<f32>, normal: vec3<f32>, toEye: vec3<f32>) -> f32 {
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
fn slwRotateEnvAxis(a: vec3<f32>, eqi: vec3<f32>, ew: f32) -> vec3<f32> {
  let t = 2.0 * cross(eqi, a);
  return a + ew * t + cross(eqi, t);
}
fn slwForwardEnvBackgroundRadiance(rDirWS: vec3<f32>, rough: f32, hasEnv: bool, skyColor: vec3<f32>, skyIntensity: f32, rpBase: vec4<f32>, ssrHit: vec4<f32>) -> vec3<f32> {
  var bgRad = mix(skyColor * skyIntensity, rpBase.rgb * u_mat.normal_extra.z, rpBase.a);
  if (hasEnv) {
    let iblScale = u_view.env_meta.x * u_mat.normal_extra.z;
    let isPmrem = u_view.env_meta.z > 0.5;
    let specMaxMip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), isPmrem);
    let rClamped = clamp(rough, 0.0, 1.0);
    let specMip = clamp(rClamped * (1.7 - 0.7 * rClamped) * specMaxMip, 0.0, specMaxMip);
    let er = u_view.env_rotation;
    let eqi = vec3<f32>(-er.x, -er.y, -er.z);
    let rDirRot = slwRotateEnvAxis(rDirWS, eqi, er.w);
    bgRad = textureSampleLevel(t_env_cube, s_env_cube, rDirRot, specMip).rgb * iblScale;
    if (rpBase.a > 0.0) {
      bgRad = mix(bgRad, rpBase.rgb * u_mat.normal_extra.z, rpBase.a);
    }
  }
  if (ssrHit.a > 0.0) {
    bgRad = mix(bgRad, ssrHit.rgb, ssrHit.a);
  }
  return bgRad;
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
  let er = u_view.env_rotation; let eqi = vec3<f32>(-er.x, -er.y, -er.z);
  let ax = slwRotateEnvAxis(vec3<f32>(1.0, 0.0, 0.0), eqi, er.w);
  let ay = slwRotateEnvAxis(vec3<f32>(0.0, 1.0, 0.0), eqi, er.w);
  let az = slwRotateEnvAxis(vec3<f32>(0.0, 0.0, 1.0), eqi, er.w);
  let sumSix = slwEvalEnvIrradianceRot(ax) + slwEvalEnvIrradianceRot(-ax) +
    slwEvalEnvIrradianceRot(ay) + slwEvalEnvIrradianceRot(-ay) +
    slwEvalEnvIrradianceRot(az) + slwEvalEnvIrradianceRot(-az);
  return (sumSix * (1.0 / 6.0)) * envScale;
}
fn slwResolveSkyDiffuseIrradiance(nWS: vec3<f32>, hasEnv: bool, baseHemiRaw: vec3<f32>, probeIrr: vec3<f32>, probeBlend: f32, lumenTrGi: vec4<f32>) -> vec3<f32> {
  if (!hasEnv) {
    return baseHemiRaw;
  }
  let iblScale = u_view.env_meta.x * u_mat.normal_extra.z;
  let er = u_view.env_rotation; let eqi = vec3<f32>(-er.x, -er.y, -er.z);
  let fallbackIrr = mix(slwEvalEnvIrradianceRot(slwRotateEnvAxis(nWS, eqi, er.w)) * iblScale, probeIrr, probeBlend);
  return mix(fallbackIrr, lumenTrGi.rgb, lumenTrGi.a);
}
fn slwSampleActiveLumenTranslucencyGi(wpos: vec3<f32>, nWS: vec3<f32>, existingGi: vec4<f32>, lumenOpaqueActive: bool) -> vec4<f32> {
  if (!lumenOpaqueActive || (u_view.subsurface_profile_meta.w & 1u) == 0u) {
    return existingGi;
  }
  return kernel_sample_lumen_translucency_gi(wpos, nWS, u_view.camera_pos_exposure.xyz);
}
fn slwEvalDirectionalVolumeLighting(wpos: vec3<f32>, shadowNormalWS: vec3<f32>, camDist: f32, fragPosXY: vec2<f32>, objCastFlag: u32, objChannels: u32, isTransparent: bool, hasRay: bool, rayDir: vec3<f32>, phaseG: f32) -> vec3<f32> {
  var accum = vec3<f32>(0.0);
  let dirCount = s_cluster_data[10u]; let dirOffset = s_cluster_data[9u]; let shadowIdx = u_view.light_meta.z;
  var contactApplied = false;
  for (var d = 0u; d < dirCount; d++) {
    let i = s_cluster_data[dirOffset + d]; let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, objChannels)) { continue; }
    let l = -light.direction_intensity.xyz;
    var atten = 1.0; var dirSolarTrans = vec3<f32>(1.0);
    if (objCastFlag != 0u && light.flags_meta.y != 0u) {
      let isPrimaryDir = i == shadowIdx;
      if (u_view.light_meta.y != 0u) {
        if (isPrimaryDir || light.flags_meta.z > 0u) {
          let dirSh = decode_light_shadow_params(light.extra);
          let dirSlot = select(min(light.flags_meta.z - 1u, 3u), 0u, isPrimaryDir);
          let dBias = select(dirSh.y, u_view.ground_color_bias.w, isPrimaryDir);
          let nBias = select(dirSh.z, u_view.clip_meta.y, isPrimaryDir);
          atten = mix(1.0, eval_dir_shadow_unified(wpos, shadowNormalWS, camDist, fragPosXY, isPrimaryDir, dirSlot, dBias, nBias), dirSh.x);
        }
      } else if (isPrimaryDir && !isTransparent && (u_view.subsurface_profile_meta.w & 64u) != 0u) {
        let vDims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let vProj = textureLoad(t_scene_backdrop, clamp(vec2<i32>(fragPosXY), vec2<i32>(0), vDims - vec2<i32>(1)), 0);
        let vVis = dot(round(vProj.gb * 255.0), vec2<f32>(256.0, 1.0)) * (1.0 / 65535.0);
        atten = mix(1.0, vVis, decode_light_shadow_params(light.extra).x);
      }
    }
    if (!contactApplied) {
      contactApplied = true;
      if ((u_view.view_flags.x & 64u) != 0u && !isTransparent && objCastFlag != 0u) {
        let cDims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let cPx = clamp(vec2<i32>(fragPosXY), vec2<i32>(0), cDims - vec2<i32>(1));
        atten = atten * textureLoad(t_scene_backdrop, cPx, 0).r;
      }
    }
    if ((u_view.view_flags.x & 16384u) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
      dirSolarTrans = kernel_eval_solar_transmittance(wpos, l);
    }
    atten = atten * kernel_cloud_shadow(l, wpos);
    let lightMod = kernel_light_modulation(i, light, wpos);
    if (atten > 0.0 && any(lightMod > vec3<f32>(0.0))) {
      accum += slwEvaluateLightPhase(hasRay, rayDir, l, phaseG) * (light.color_outer_cos.rgb * light.direction_intensity.w * atten * lightMod * dirSolarTrans);
    }
  }
  return accum;
}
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
  let sunElev = smoothstep(0.05, 0.35, sunDir.y);
  let shoreOnset = smoothstep(0.04, 0.25, effDepthM);
  let depthDiffusion = exp(-effDepthM * 0.65) * (1.0 - smoothstep(2.5, 4.5, effDepthM));
  let envelope = sunElev * shoreOnset * depthDiffusion * envelopeWeight;
  if (envelope * maxOpticalTrans <= 2e-3) {
    return vec3<f32>(0.0);
  }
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
  let w1 = slwCausticVoronoiWeb(baseP1, offsetP1, phase1);
  let w2 = slwCausticVoronoiWeb(baseP2, offsetP2, phase2);
  // Superpose both Voronoi F1 ridge webs (rather than min(w1, w2), which cancels single-layer filaments)
  // so focused caustic ribbons and bright nodal junctions remain crisp and zero-mean energy conserving.
  let f1 = pow(clamp(w1 * 1.28, 0.0, 1.38), 3.2);
  let f2 = pow(clamp(w2 * 1.28, 0.0, 1.38), 3.2);
  let web = (f1 + f2) * 0.55 + f1 * f2 * 0.75;
  let web_soft = web / (1.0 + 0.55 * web);
  let disp = clamp(effDepthM * 0.04, 0.0, 0.07) * (w1 - w2);
  let chroma = clamp(vec3<f32>(1.0 + disp, 1.0, 1.0 - disp), vec3<f32>(0.93), vec3<f32>(1.07));
  let focused = 2.25 * (chroma * web_soft - vec3<f32>(0.135));
  return focused * envelope;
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
  fragPosXY: vec2<f32>,
  objChannels: u32,
  ior: f32,
  timeS: f32,
  cameraUnderwater: bool,
  isFarMesh: bool,
) -> vec3<f32> {
  let effIntensity = slwCausticsEffIntensity;
  if (isFarMesh || cameraUnderwater || effIntensity <= 1e-3 || refr.rawDepth <= 1e-6) {
    return vec3<f32>(0.0);
  }
  let buv = clamp(clamp(rect.xy + refr.uv * max(rect.zw - rect.xy, vec2<f32>(1.0)), vec2<f32>(0.0), bdSize) / bdSize, vec2<f32>(0.0), vec2<f32>(1.0));
  let bwh = u_view.inv_view_proj * vec4<f32>(buv.x * 2.0 - 1.0, 1.0 - buv.y * 2.0, max(1e-12, refr.rawDepth), 1.0);
  if (abs(bwh.w) <= 1e-8) {
    return vec3<f32>(0.0);
  }
  let bw = bwh.xyz / bwh.w;
  let waterLevelY = slwCausticsWaterLevelY;
  if (bw.y >= waterLevelY - 0.02) {
    return vec3<f32>(0.0);
  }
  let colDepthM = max(waterLevelY - bw.y, 0.0);
  let effDepthM = min(colDepthM, max(vDepthM, colDepthM * 0.5));
  if (effDepthM <= 0.04 || effDepthM >= 4.5) {
    return vec3<f32>(0.0);
  }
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
  if (fNyquist <= 1e-4) {
    return vec3<f32>(0.0);
  }
  let scatt = max(surf.scattering, vec3<f32>(0.0));
  let ext = scatt + max(surf.absorption, vec3<f32>(0.0));
  let lightTrans = exp(-max(0.0, wpos.y - bw.y) * ext);
  let trans = exp(-ext * vDepthM);
  let exitTrans = clamp(vec3<f32>(1.0) - eBrdf, vec3<f32>(0.0), vec3<f32>(1.0));
  let beerExit = trans * lightTrans * exitTrans;
  let maxOpticalTrans = max(beerExit.r, max(beerExit.g, beerExit.b));
  let preEnvelope = effIntensity * fNyquist * smoothstep(0.04, 0.25, effDepthM) * exp(-effDepthM * 0.65) * (1.0 - smoothstep(2.5, 4.5, effDepthM));
  if (preEnvelope * maxOpticalTrans <= 2e-3) {
    return vec3<f32>(0.0);
  }
  let dirCount = s_cluster_data[10u];
  if (dirCount == 0u) {
    return vec3<f32>(0.0);
  }
  let dirOffset = s_cluster_data[9u];
  let shadowIdx = u_view.light_meta.z;
  let bwDistM = distance(u_view.camera_pos_exposure.xyz, bw);
  let ambLum = slwLuminance(ambIrr);
  let flowVel = slwCausticsFlowVelXZ;
  let flowSpeedSq = dot(flowVel, flowVel);
  let hasFlow = flowSpeedSq > 1e-4;
  let flowFade = smoothstep(1e-4, 2.5e-3, flowSpeedSq);
  let ph0 = fract(timeS * 0.125);
  let ph1 = fract(ph0 + 0.5);
  let wBlend = abs(2.0 * ph0 - 1.0);
  let adv0 = flowVel * (flowFade * (ph0 - 0.5) * 0.48);
  let adv1 = flowVel * (flowFade * (ph1 - 0.5) * 0.48) + vec2<f32>(0.73, 0.41) * flowFade;
  var causticsDelta = vec3<f32>(0.0);
  for (var d = 0u; d < dirCount; d++) {
    let i = s_cluster_data[dirOffset + d];
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, objChannels)) {
      continue;
    }
    let rawL = -light.direction_intensity.xyz;
    let lLenSq = dot(rawL, rawL);
    if (lLenSq <= 1e-12 || light.direction_intensity.w <= 1e-5) {
      continue;
    }
    let l = rawL * inverseSqrt(lLenSq);
    if (l.y <= 0.05) {
      continue;
    }
    var atten = 1.0;
    var dirSolarTrans = vec3<f32>(1.0);
    if (light.flags_meta.y != 0u) {
      let isPrimaryDir = i == shadowIdx;
      if (u_view.light_meta.y != 0u) {
        if (isPrimaryDir || light.flags_meta.z > 0u) {
          let dirSh = decode_light_shadow_params(light.extra);
          let dirSlot = select(min(light.flags_meta.z - 1u, 3u), 0u, isPrimaryDir);
          let dBias = select(dirSh.y, u_view.ground_color_bias.w, isPrimaryDir);
          let nBias = select(dirSh.z, u_view.clip_meta.y, isPrimaryDir);
          atten = mix(1.0, eval_dir_shadow_unified(bw, vec3<f32>(0.0, 1.0, 0.0), bwDistM, fragPosXY, isPrimaryDir, dirSlot, dBias, nBias), dirSh.x);
        }
      } else if (isPrimaryDir && (u_view.subsurface_profile_meta.w & 64u) != 0u) {
        let vDims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let vProj = textureLoad(t_scene_backdrop, clamp(vec2<i32>(fragPosXY), vec2<i32>(0), vDims - vec2<i32>(1)), 0);
        let vVis = dot(round(vProj.gb * 255.0), vec2<f32>(256.0, 1.0)) * (1.0 / 65535.0);
        atten = mix(1.0, vVis, decode_light_shadow_params(light.extra).x);
      }
    }
    if ((u_view.view_flags.x & 16384u) != 0u && u_view.shadow_pcss_params.w >= -0.5 && i == u32(u_view.shadow_pcss_params.w + 0.5)) {
      dirSolarTrans = kernel_eval_solar_transmittance(bw, l);
    }
    atten = atten * kernel_cloud_shadow(l, bw);
    if (atten <= 1e-5) {
      continue;
    }
    let lightMod = kernel_light_modulation(i, light, bw);
    let dirRad = max(light.color_outer_cos.rgb * (light.direction_intensity.w * atten) * lightMod * dirSolarTrans, vec3<f32>(0.0));
    let dirLum = slwLuminance(dirRad);
    let eSun = dirLum * max(l.y, 0.0);
    if (eSun <= 1e-6) {
      continue;
    }
    let etaSun = eSun / (eSun + ambLum + 1e-3);
    let cSun = clamp(dirRad / max(dirLum, 1e-4), vec3<f32>(0.5), vec3<f32>(1.5));
    let weight = effIntensity * fNyquist * etaSun;
    var modRgb = vec3<f32>(0.0);
    if (!hasFlow) {
      modRgb = slwEvalSeabedCaustics(bw, colDepthM, effDepthM, l, ior, timeS, vec2<f32>(0.0), weight, maxOpticalTrans);
    } else {
      let mod0 = slwEvalSeabedCaustics(bw, colDepthM, effDepthM, l, ior, timeS, adv0, weight, maxOpticalTrans);
      let mod1 = slwEvalSeabedCaustics(bw, colDepthM, effDepthM, l, ior, timeS, adv1, weight, maxOpticalTrans);
      modRgb = mix(mod0, mod1, wBlend);
    }
    causticsDelta += cSun * modRgb;
  }
  if (all(abs(causticsDelta) <= vec3<f32>(1e-6))) {
    return vec3<f32>(0.0);
  }
  let cscale = mix(vec3<f32>(1.0), max(surf.colorScaleBehindWater, vec3<f32>(0.0)), clamp(vDepthM * 2.0, 0.0, 1.0));
  let bLum = (refr.color / max(u_view.camera_pos_exposure.w, 1e-4)) * lightTrans;
  let clampedDelta = clamp(causticsDelta, vec3<f32>(-0.35), vec3<f32>(1.5));
  return trans * (bLum * cscale) * clampedDelta * exitTrans;
}`;

const packView = new DataView(new ArrayBuffer(4));

function hashSlwSignature(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function isSingleLayerWaterMaterialAsset(asset: MaterialAsset): boolean {
  return (
    asset.surface?.model === SINGLE_LAYER_WATER_SURFACE_MODEL ||
    asset.passes?.some((pass) => pass.program.module === SINGLE_LAYER_WATER_PASS_MODULE) === true
  );
}

function buildSlwParamSlots(schema: readonly MaterialParameter[]): readonly SlwParamSlot[] {
  const slots: SlwParamSlot[] = [];
  for (const param of schema) {
    const m = /^(?:(f32|float)|(i32|int)|(u32|uint)|vec([234])(?:<f32>)?|(color))$/.exec(
      param.type,
    );
    if (m === null) continue;
    const components =
      m[4] !== undefined ? (Number(m[4]) as 2 | 3 | 4) : m[5] !== undefined ? 4 : 1;
    const kind = m[2] !== undefined ? 'i32' : m[3] !== undefined ? 'u32' : 'f32';
    const wgslType = components === 1 ? kind : `vec${components}<f32>`;
    const defaultValue = 'default' in param ? param.default : undefined;
    slots.push({
      name: param.name,
      wgslType,
      slotIndex: slots.length,
      components,
      kind,
      ...(defaultValue === undefined ? {} : { defaultValue }),
    });
  }
  return slots;
}

export function packSingleLayerWaterMaterialParameters(
  slots: readonly SlwParamSlot[],
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Float32Array {
  const out = new Float32Array(Math.max(1, slots.length) * 4);
  for (const slot of slots) {
    const raw = values[slot.name] ?? slot.defaultValue;
    if (raw === undefined || raw === null) continue;
    const base = slot.slotIndex * 4;
    if (typeof raw === 'number' || typeof raw === 'boolean') {
      const num = typeof raw === 'boolean' ? (raw ? 1 : 0) : Number.isFinite(raw) ? raw : 0;
      if (slot.kind === 'i32') {
        packView.setInt32(0, Math.trunc(num), true);
        out[base] = packView.getFloat32(0, true);
      } else if (slot.kind === 'u32') {
        packView.setUint32(0, Math.max(0, Math.trunc(num)) >>> 0, true);
        out[base] = packView.getFloat32(0, true);
      } else {
        out[base] = num;
      }
    } else if (Array.isArray(raw)) {
      for (let c = 0, n = Math.min(slot.components, raw.length, 4); c < n; c++) {
        const val = raw[c];
        if (typeof val === 'number' && Number.isFinite(val)) out[base + c] = val;
      }
    }
  }
  return out;
}

function resolveSlwCausticsFallbackExpr(slots: readonly SlwParamSlot[]): string {
  const slot = slots.find((entry) => entry.name === 'causticsMaxIntensity');
  if (slot === undefined || slot.kind !== 'f32') return '0.0';
  return `max(u_mat.extra[${slot.slotIndex}].x, 0.0)`;
}

function rewriteParamReads(wgsl: string, slots: readonly SlwParamSlot[]): string {
  if (slots.length === 0) return wgsl;
  const byName = new Map(slots.map((slot) => [slot.name, slot]));
  const swizzles = ['', '.x', '.xy', '.xyz', ''] as const;
  return wgsl.replace(/(?<![.\w])material\.([A-Za-z_][A-Za-z0-9_]*)\b/g, (full, name: string) => {
    const slot = byName.get(name);
    if (slot === undefined) return full;
    const cell = `u_mat.extra[${slot.slotIndex}]`;
    return slot.kind === 'i32'
      ? `bitcast<i32>(${cell}.x)`
      : slot.kind === 'u32'
        ? `bitcast<u32>(${cell}.x)`
        : `${cell}${swizzles[slot.components] ?? ''}`;
  });
}

function buildSlwGroup1Plan(
  schema: readonly MaterialParameter[],
  hasFluidSim: boolean,
  hasFluidVel: boolean,
  includeFluidModule: boolean,
) {
  const S = WATER_MATERIAL_GROUP1_SLOTS;
  const U = WATER_SLW_USER_BINDING_SLOTS;
  const vf = 'vertex-fragment' as const;
  const decls: string[] = [
    `@group(1) @binding(${S.opaqueRawDepth}) var slwOpaqueRawDepthTexture: texture_depth_2d;\n@group(1) @binding(${S.foamTexture}) var waterFoamTexture: texture_2d<f32>;\n@group(1) @binding(${S.normalTexture}) var waterNormalTexture: texture_2d<f32>;\n@group(1) @binding(${S.oceanTexture}) var waterOceanPatchTexture: texture_2d<f32>;\n@group(1) @binding(${S.oceanFoamTexture}) var waterOceanFoamTexture: texture_2d<f32>;\n@group(1) @binding(${S.normalSampler}) var waterNormalTexture_sampler: sampler;\n@group(1) @binding(${S.foamSampler}) var waterFoamTexture_sampler: sampler;\n@group(1) @binding(${U.riverFlowNormalTexture}) var riverFlowNormalTexture: texture_2d<f32>;\n@group(1) @binding(${U.riverFlowNormalSampler}) var riverFlowNormalTexture_sampler: sampler;\n@group(1) @binding(${U.riverTimeNoiseTexture}) var riverTimeNoiseTexture: texture_2d<f32>;\n@group(1) @binding(${U.riverTimeNoiseSampler}) var riverTimeNoiseTexture_sampler: sampler;`,
  ];
  if (!hasFluidSim)
    decls.push(`@group(1) @binding(${S.fluidTexture}) var waterFluidTexture: texture_2d<f32>;`);
  if (!includeFluidModule) {
    decls.push(
      `struct WaterSimDescriptor { fluidGrid: vec4<f32>, oceanMeta: vec4<f32> };\n@group(1) @binding(${S.simDescriptor}) var<uniform> waterSimDescriptor: WaterSimDescriptor;`,
    );
  }
  const pairs: readonly [string, number, number][] = [
    ['waterFoamTexture', S.foamTexture, S.foamSampler],
    ['waterNormalTexture', S.normalTexture, S.normalSampler],
    ['riverFlowNormalTexture', U.riverFlowNormalTexture, U.riverFlowNormalSampler],
    ['riverTimeNoiseTexture', U.riverTimeNoiseTexture, U.riverTimeNoiseSampler],
  ];
  const extraLayout: KernelCustomMaterialLayoutEntry[] = [
    ...(hasFluidVel
      ? [
          {
            binding: S.fluidVelocityTexture,
            visibility: vf,
            kind: 'texture-2d' as const,
          },
          {
            binding: S.fluidVelocitySampler,
            visibility: vf,
            kind: 'sampler-filtering' as const,
          },
        ]
      : []),
    ...pairs.slice(2).flatMap(([, tSlot, sSlot]) => [
      { binding: tSlot, visibility: vf, kind: 'texture-2d' as const },
      { binding: sSlot, visibility: vf, kind: 'sampler-filtering' as const },
    ]),
  ];
  const textureParams = pairs.map(([name, binding]) => ({ binding, name }));
  const samplerParams = pairs.map(([name, , binding]) => ({ binding, name }));
  const reserved = new Set([...pairs.map(([n]) => n), 'waterOceanPatchTexture']);
  let nextSlot: number = U.extraUserBindingStart;
  for (const param of schema) {
    if (param.type !== 'texture' || reserved.has(param.name)) continue;
    const texSlot = nextSlot++;
    const unfilterable = 'sampleType' in param && param.sampleType === 'unfilterable-float';
    decls.push(`@group(1) @binding(${texSlot}) var ${param.name}: texture_2d<f32>;`);
    extraLayout.push({ binding: texSlot, visibility: vf, kind: 'texture-2d' });
    textureParams.push({ binding: texSlot, name: param.name });
    if (!unfilterable) {
      const smpSlot = nextSlot++;
      decls.push(`@group(1) @binding(${smpSlot}) var ${param.name}_sampler: sampler;`);
      extraLayout.push({ binding: smpSlot, visibility: vf, kind: 'sampler-filtering' });
      samplerParams.push({ binding: smpSlot, name: param.name });
    }
  }
  return {
    customGroup1BindingsWgsl: decls.join('\n'),
    customMaterialLayout: buildWaterSlwMaterialLayout(extraLayout),
    customTextureParams: textureParams,
    customSamplerParams: samplerParams,
  };
}

function buildSlwVertexHooks(mode: SlwVertexFactoryMode, hasDeform: boolean, temporal: boolean) {
  const qt =
    mode === 'quadtree'
      ? 'true'
      : mode === 'static-mesh'
        ? 'false'
        : '(isQuadTreeDrawActive() && waterMeshInstanceTransformIndex(_slw_inst) == 0u)';
  const deformWgsl = hasDeform
    ? '\n  clearRecordedVertexCrestFields(); if (!_slw_tile.far) { let _slw_def = deform_water_vertex(waterDeformationInput(_slw_tile.bodyIndex, _slw_tile.waveBodyIndex, _slw_opos, _slw_opos, _slw_onrm, u_view.camera_pos_exposure.xyz, _slw_tile.waveRelativeXZ, 0u, waterVertexFlowMPerSec(_slw_nflow))); _slw_wpos = _slw_def.currentPositionM; _slw_ppos = _slw_def.previousPositionM; _slw_wnrm = _slw_def.currentNormalYUp; }'
    : '\n  clearRecordedVertexCrestFields();';
  const temporalWgsl = temporal
    ? '\n  out.slw_curr_clip = u_view.view_proj * vec4<f32>(_slw_wpos, 1.0); out.slw_prev_clip = u_view.ssr_prev_view_proj * vec4<f32>(_slw_ppos, 1.0);'
    : '';
  const tVars = temporal
    ? [
        { name: 'slw_curr_clip', type: 'vec4<f32>' },
        { name: 'slw_prev_clip', type: 'vec4<f32>' },
      ]
    : [];
  return {
    extraVaryings: [
      { name: 'slw_orig_pos', type: 'vec3<f32>' },
      { name: 'slw_orig_n', type: 'vec3<f32>' },
      { name: 'slw_flow_xz', type: 'vec2<f32>' },
      { name: 'slw_crest_conv', type: 'vec2<f32>' },
      { name: 'slw_ids', type: 'vec3<u32>', interpolate: 'flat' as const },
      ...tVars,
    ],
    vsExtraVaryingsWgsl: `  let _slw_inst = u32(max(obj.params1.x, 0.0) + 0.5); let _slw_qt = ${qt}; let _slw_tile = waterMeshTileVertex(pos, _slw_inst);\n  let _slw_mn = select(vec3<f32>(0.0, 1.0, 0.0), out.world_n, dot(out.world_n, out.world_n) > 1e-6);\n  let _slw_opos = select(wp.xyz, _slw_tile.position, _slw_qt); let _slw_onrm = select(_slw_mn, vec3<f32>(0.0, 1.0, 0.0), _slw_qt);\n  let _slw_nflow = select(vec2<f32>(0.0), waterVertexFlowXZ(vec4<f32>(tangent.xyz, out.v_alpha), obj.world), !_slw_qt && has_vcolor);\n  let _slw_bd = readWaterBodyData(_slw_tile.bodyIndex); var _slw_wpos = _slw_opos; var _slw_ppos = _slw_opos; var _slw_wnrm = _slw_onrm;${deformWgsl}\n  _ = _slw_ppos; out.slw_orig_pos = _slw_opos; out.slw_orig_n = _slw_onrm;\n  out.slw_flow_xz = _slw_nflow * select(10.24, _slw_bd.depthsAndHeight.w, _slw_bd.depthsAndHeight.w > 0.0); out.slw_crest_conv = select(vec2<f32>(0.0), takeRecordedOrEvaluateWaterWaveCrestFields(_slw_tile.waveBodyIndex, _slw_tile.bodyIndex, _slw_opos.xz, _slw_bd.timeAndMask.x), !_slw_tile.far); out.slw_ids = vec3<u32>(_slw_inst, _slw_tile.bodyIndex, select(0u, 1u, _slw_tile.far) | select(0u, 2u, _slw_tile.waveBodyIndex != _slw_tile.bodyIndex));${temporalWgsl}`,
    vsClipOverrideWgsl:
      '  out.local_pos = pos; out.world_pos = _slw_wpos; out.world_n = _slw_wnrm; out.pos = u_view.view_proj * vec4<f32>(_slw_wpos, 1.0);',
  };
}

function buildSlwFragmentHooks(variant: SlwVariant, causticsFallbackExpr: string) {
  const isDeferred = variant !== 'forward';
  const isCompact = variant === 'deferred-compact' || variant === 'deferred-compact-temporal';
  const withTemporal =
    variant === 'deferred-full-temporal' || variant === 'deferred-compact-temporal';
  const fsSurfaceWgsl = `  let _slw_bd_size = vec2<f32>(max(textureDimensions(slwOpaqueRawDepthTexture), vec2<u32>(1u))); let _slw_rect = slwViewportRect(_slw_bd_size); let _slw_aspan = max(_slw_rect.zw - _slw_rect.xy, vec2<f32>(1.0));\n  let _slw_sdepth = max(waterConvertFromDeviceZ(in.pos.z, u_view.ssr_proj_meta), 0.0); let _slw_sd_grad = vec2<f32>(dpdx(_slw_sdepth), dpdy(_slw_sdepth)); let _slw_stol = max(abs(_slw_sd_grad.x), abs(_slw_sd_grad.y)); let _slw_wy_grad = vec2<f32>(dpdx(in.world_pos.y), dpdy(in.world_pos.y));\n  let _slw_base_sc = waterSceneSampleInRect(in.pos.xy, _slw_rect.xy, _slw_rect.zw); let _slw_bdepth0 = waterConvertFromDeviceZ(_slw_base_sc.rawDepth, u_view.ssr_proj_meta); let _slw_buv0 = clamp(clamp(_slw_rect.xy + _slw_base_sc.uv * _slw_aspan, vec2<f32>(0.0), _slw_bd_size) / _slw_bd_size, vec2<f32>(0.0), vec2<f32>(1.0)); let _slw_bwh0 = u_view.inv_view_proj * vec4<f32>(_slw_buv0.x * 2.0 - 1.0, 1.0 - _slw_buv0.y * 2.0, max(1e-12, _slw_base_sc.rawDepth), 1.0); let _slw_bw0 = select(in.world_pos, _slw_bwh0.xyz / _slw_bwh0.w, abs(_slw_bwh0.w) > 1e-8); let _slw_vert_col_m = max(0.0, in.world_pos.y - _slw_bw0.y);\n  let _slw_inst = in.slw_ids.x; let _slw_body = select(waterMaterialDrawData.bodyIndex, in.slw_ids.y, in.slw_ids.y != 0u); let _slw_is_far = (in.slw_ids.z & 1u) != 0u; let _slw_wbc = (in.slw_ids.z & 2u) != 0u; let _slw_bcnt = arrayLength(&waterBodyData);\n  let _slw_time = select(u_view.frame_time_viewport.x, waterBodyData[min(_slw_body, max(_slw_bcnt, 1u) - 1u)].timeAndMask.x, _slw_bcnt > 0u);\n  let _slw_gn = normalize(select(vec3<f32>(0.0, 1.0, 0.0), in.world_n, dot(in.world_n, in.world_n) > 1e-12)); let _slw_on = normalize(select(vec3<f32>(0.0, 1.0, 0.0), in.slw_orig_n, dot(in.slw_orig_n, in.slw_orig_n) > 1e-12));\n  slwResetCausticsSurfaceContext(in.slw_orig_pos.y, ${causticsFallbackExpr}, _slw_is_far); let _slw_surf = evaluate_surface(SingleLayerWaterSurfaceInput(in.local_pos, in.world_pos, _slw_gn, in.world_t, u_view.camera_pos_exposure.xyz - in.world_pos, mat_uv, mat_uv, mat_uv, mat_uv, mat_uv, mat_uv, mat_uv, in.slw_crest_conv, vec4<f32>(v_col, v_a), is_front, _slw_time, _slw_inst, _slw_body, select(1u, 2u, _slw_is_far) | select(0u, 4u, _slw_wbc), _slw_sdepth, _slw_on, in.slw_orig_pos, _slw_bdepth0, in.slw_flow_xz, waterMeshWavePhaseAt(_slw_inst, in.slw_orig_pos.xz, in.slw_orig_pos.xz)));\n  if (_slw_is_far) { if (!waterFarMeshOutsideBounds(_slw_body, in.world_pos)) { discard; } } else if (!waterMeshCoverageContains(_slw_inst, in.slw_orig_pos.xz) || !waterDynamicBoundsContains(_slw_body, in.world_pos)) { discard; }\n  let _slw_is_planar_capture = (u_view.view_flags.x & 32u) != 0u; let _slw_clip_n_len = length(u_view.clip_plane.xyz); let _slw_planar_dist = (dot(in.slw_orig_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w) / max(_slw_clip_n_len, 1e-5); let _slw_planar_self = _slw_is_planar_capture && _slw_clip_n_len > 1e-4 && _slw_planar_dist <= max(0.35, abs(in.world_pos.y - in.slw_orig_pos.y) + 0.15);\n  if (_slw_surf.coverage <= 0.0 || _slw_planar_self) { discard; }\n  let _slw_cam_under = SLW_CAMERA_IS_UNDERWATER || (!is_front && u_view.camera_pos_exposure.y <= slwCausticsWaterLevelY); let _slw_gate_depth_m = select(max(0.0, _slw_bdepth0 - _slw_sdepth), min(max(0.0, _slw_bdepth0 - _slw_sdepth), _slw_vert_col_m), _slw_base_sc.rawDepth > 1e-6 && !_slw_cam_under); let _slw_bdepth_pno = _slw_sdepth + _slw_gate_depth_m;\n  let _slw_nl2 = dot(_slw_surf.normalWS, _slw_surf.normalWS); let _slw_ugn = normalize(vec3<f32>(_slw_gn.x, max(_slw_gn.y, 0.05), _slw_gn.z)); let _slw_underwater_back = !is_front && (u_view.camera_pos_exposure.y <= slwCausticsWaterLevelY); let _slw_ogn = select(_slw_ugn, -_slw_gn, _slw_underwater_back); n = select(_slw_ogn, _slw_surf.normalWS * inverseSqrt(max(_slw_nl2, 1e-12)), _slw_nl2 > 1e-12);\n  let _slw_off_px = slwBufferOffsetPx(n, _slw_ogn, _slw_surf.refractionPixelNormalStrength, _slw_surf.refractionDepthBias, _slw_bdepth_pno, _slw_sdepth, _slw_aspan, _slw_bd_size);\n  let _slw_refr = slwSampleRefractedBelowWater(_slw_base_sc, in.pos.xy, _slw_sdepth, _slw_stol, _slw_sd_grad, _slw_off_px, u_view.ssr_proj_meta, _slw_rect.xy, _slw_rect.zw, in.world_pos.y, in.slw_orig_pos.y, _slw_wy_grad, _slw_cam_under);\n  let _slw_refr_px = _slw_rect.xy + _slw_refr.uv * _slw_aspan; let _slw_sdepth_refr = max(0.0, _slw_sdepth + clamp(dot(_slw_sd_grad, _slw_refr_px - in.pos.xy), -2.0, 2.0)); let _slw_raw_vdepth = select(max(0.0, waterConvertFromDeviceZ(_slw_refr.rawDepth, u_view.ssr_proj_meta) - _slw_sdepth_refr), _slw_sdepth, SLW_CAMERA_IS_UNDERWATER); let _slw_vdepth = slwClampAboveWaterViewDepthM(_slw_raw_vdepth, _slw_refr, in.world_pos.y, in.slw_orig_pos.y, _slw_wy_grad, _slw_cam_under);\n  let _slw_opa = clamp(_slw_surf.opacity, 0.0, 1.0); let _slw_wvis = 1.0 - _slw_opa; let _slw_ior = max(_slw_surf.physicalIor, 1.0); let _slw_ir = (_slw_ior - 1.0) / (_slw_ior + 1.0); let _slw_df0 = clamp(_slw_ir * _slw_ir, 0.0, 0.99); var _slw_pr_cov = 0.0;\n  base = max(_slw_surf.baseColor, vec3<f32>(0.0)) * _slw_opa; roughness = clamp(max(_slw_surf.roughness, 0.02), 0.02, 1.0); metallic = 0.0; ao = 1.0; emissive = max(_slw_surf.emissive, vec3<f32>(0.0)); alpha = 1.0;`;
  const skyIrrWgsl =
    '    let _slw_lumen_tr_gi = slwSampleActiveLumenTranslucencyGi(in.world_pos, n, _lumen_tr_gi, _lumen_op_gi); let _slw_sky_irr = select(select(base_hemi_irr, env_irr_out, has_env), slwResolveSkyDiffuseIrradiance(n, has_env, _base_hemi_raw, probe_irr, probe_blend, _slw_lumen_tr_gi), _lumen_op_gi); if (_lumen_op_gi) { indirect_diffuse = base_diff * eval_dielectric_diffuse_kd_dfg(f0_dielectric, dielectric_f90, metallic, surface_dfg) * _slw_sky_irr * ao; }';
  const planarFarWgsl =
    '    var _slw_pr = planar_refl; var _slw_pr_pos = in.world_pos; var _slw_pr_fade = 1.0; if (u_planar_reflection.capture.x != 0.0) { if (_slw_is_far) { let _slw_pdist = dot(u_planar_reflection.plane, vec4<f32>(in.world_pos, 1.0)); let _slw_pdenom = dot(u_planar_reflection.plane.xyz, v); let _slw_pmax = max(cam_dist, 64.0); let _slw_praw = select(in.world_pos, in.world_pos - v * clamp(_slw_pdist / _slw_pdenom, -_slw_pmax, _slw_pmax), abs(_slw_pdenom) > 1e-4); _slw_pr_pos = _slw_praw - u_planar_reflection.plane.xyz * dot(u_planar_reflection.plane, vec4<f32>(_slw_praw, 1.0)); _slw_pr = samplePlanarReflection(u_planar_reflection, t_planar_reflection, s_env_cube, _slw_pr_pos, n, v, roughness); } _slw_pr_fade = slwPlanarReflectionFrustumFade(u_planar_reflection.viewProjection, u_planar_reflection.plane, u_planar_reflection.capture, _slw_pr_pos, n, v); _slw_pr = _slw_pr * _slw_pr_fade; }';
  const forwardPlanarFarSpecWgsl =
    '    if (u_planar_reflection.capture.x != 0.0 && (_slw_is_far || _slw_pr_fade < 1.0)) { let _slw_bg_rad = select(slwForwardEnvBackgroundRadiance(r_dir, roughness, has_env, u_view.sky_color_intensity.rgb, sky_i, _rp_base, ssr_hit), vec3<f32>(0.0), _lumen_op_refl || (!has_env && sky_irradiance_only)); let _slw_comb_rad = _slw_pr.rgb + _slw_bg_rad * (1.0 - _slw_pr.a); let _slw_eirr = select(select(base_hemi_irr, env_irr_out, has_env), vec3<f32>(0.0), !has_env && sky_irradiance_only); let _slw_eirr_ms = select(base_hemi_irr, env_irr_out + base_hemi_irr, has_env); indirect_specular = eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, _slw_comb_rad, _slw_eirr, _slw_eirr_ms, surface_dfg).specular; }';
  const baseHooks = {
    fsSurfaceWgsl,
    fsSpecularOverrideWgsl:
      '  f0_dielectric = vec3<f32>(_slw_df0); dielectric_f90 = clamp(50.0 * _slw_df0, 0.0, 1.0); spec_f90 = dielectric_f90; f0 = f0_dielectric;',
    fsDirectLightingPreLoopWgsl:
      '  let _slw_rray = slwWaterRefract(v, n, 1.0 / max(_slw_ior, 1.0001)); var _slw_vdir = slwEvalDirectionalVolumeLighting(in.world_pos, _slw_ogn, cam_dist, in.pos.xy, in.obj_meta.x, in.obj_meta.y, is_transparent, _slw_rray.w > 0.5, _slw_rray.xyz, _slw_surf.phaseG);',
    fsDirectLightingDeltaWgsl:
      '      if (light.flags_meta.x != 0u) { _slw_vdir += slwEvaluateLightPhase(_slw_rray.w > 0.5, _slw_rray.xyz, l, _slw_surf.phaseG) * radiance; }',
    fsIndirectLightingWgsl: `${skyIrrWgsl}
${planarFarWgsl}
${forwardPlanarFarSpecWgsl}`,
    fsFinishLightingWgsl:
      '  if (_slw_wvis > 0.0) { let _slw_dfg = env_approximate_dfg(roughness, ndotv); let _slw_ebrdf = clamp(f0_dielectric * _slw_dfg.x + vec3<f32>(_slw_dfg.y * dielectric_f90), vec3<f32>(0.0), vec3<f32>(1.0)); let _slw_vol = slwVolumeLuminance(_slw_surf, _slw_refr, in.world_pos, _slw_vdepth, _slw_rect, _slw_bd_size, _slw_sky_irr, _slw_vdir, _slw_ebrdf); let _slw_caustics = slwApplySeabedCaustics(_slw_surf, _slw_refr, in.world_pos, _slw_vdepth, _slw_rect, _slw_bd_size, _slw_sky_irr, _slw_ebrdf, v, in.pos.xy, in.obj_meta.y, _slw_ior, _slw_time, _slw_cam_under, _slw_is_far); outgoing_lit = max(outgoing_lit + _slw_wvis * (_slw_vol + _slw_caustics), vec3<f32>(0.0)); }',
  };
  if (!isDeferred) return baseHooks;
  const outStruct = `SlwDef${isCompact ? 'Compact' : 'Full'}${withTemporal ? 'Temporal' : ''}Out`;
  const encWgsl = isCompact
    ? '  let _slw_wb = encodeCompactWaterGBuffer(n, _slw_rcov, _slw_df0, roughness, _slw_wf); let _slw_ga = _slw_wb.x; let _slw_gb = _slw_wb.y;'
    : '  let _slw_ga = encodeFullWaterGBufferNormal(n, roughness, _slw_rcov, _slw_wf); let _slw_gb = encodeFullWaterGBufferSpecular(_slw_df0, _slw_rcov);';
  const tArg = withTemporal
    ? ', packSceneTemporalV1(in.slw_curr_clip, in.slw_prev_clip, u_view.ssr_proj_meta, clamp(max(_slw_opa, 0.25), 0.0, 1.0))'
    : '';
  return {
    ...baseHooks,
    fsIndirectLightingWgsl: `${skyIrrWgsl}
${planarFarWgsl}
    _slw_pr_cov = clamp(_slw_pr.a, 0.0, 1.0); let _slw_shore_opa = clamp(select(max(0.0, _slw_bdepth0 - _slw_sdepth), _slw_sdepth, SLW_CAMERA_IS_UNDERWATER) * 2.0, 0.0, 1.0); indirect_specular = select(vec3<f32>(0.0), eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, _slw_pr.rgb, vec3<f32>(0.0), vec3<f32>(0.0), surface_dfg).specular * (clamp(_slw_surf.coverage, 0.0, 1.0) * _slw_shore_opa), _slw_pr.a > 0.0);`,
    fsOutputPreambleWgsl: `struct ${outStruct} { @location(0) color: vec4<f32>, @location(1) gbA: ${isCompact ? 'u32' : 'vec2<u32>'}, @location(2) gbB: u32,${withTemporal ? ' @location(3) temporal: vec4<f32>,' : ''} };`,
    fsReturnTypeWgsl: outStruct,
    fsReturnWgsl: `  let _slw_ron = _slw_df0 > 1e-5; let _slw_wf = select(0u, COMPACT_WATER_FLAG_REFLECTIONS, _slw_ron) | select(0u, COMPACT_WATER_FLAG_SSR, _slw_ron && roughness < 0.75); let _slw_rcov = clamp(_slw_surf.coverage, 0.0, 1.0) * clamp(1.0 - _slw_pr_cov, 0.0, 1.0);\n${encWgsl}\n  return ${outStruct}(vec4<f32>(lit_out, direct_out.a), _slw_ga, _slw_gb${tArg});`,
  };
}

export function compileSingleLayerWaterProgramSet(
  options: CompileSingleLayerWaterOptions,
  ctx?: CustomSurfaceModelResolveContext,
): CompiledSingleLayerWaterProgramSet {
  const { asset } = options;
  const sw = options.staticSwitches ?? asset.staticSwitches ?? {};
  const hasDeform =
    options.deformationWgsl !== undefined || asset.surface?.deformation !== undefined;
  const hasFluid = sw.waterFluidSimulation === true;
  const hasFluidVel = hasFluid && options.hasFluidVelocity === true;
  const hasOcean = sw.waterOceanPatch === true;
  const useDefaultSchema =
    asset.surface?.module === undefined || asset.surface.module === WATER_SURFACE_SHADER_MODULE;
  const schema =
    asset.parameters !== undefined && asset.parameters.length > 0
      ? asset.parameters
      : useDefaultSchema
        ? WATER_SURFACE_MATERIAL_PARAMETER_SCHEMA
        : [];
  const hasWaterSurfaceParams = schema.some((param) => param.name === 'enableWaveVelocityMask');
  const defines: Readonly<Record<string, boolean>> = {
    WATER_BAKED_SIMULATION: sw.waterBakedSimulation === true,
    WATER_FLUID_SIMULATION: hasFluid,
    WATER_FLUID_VELOCITY_BINDING: hasFluidVel,
    WATER_OCEAN_PATCH: hasOcean,
    MATERIAL_WATER_DEFORMATION_AVAILABLE: hasDeform,
    WATER_SURFACE_MATERIAL_PARAMETERS: hasWaterSurfaceParams,
    SLW_KERNEL_4BGL_LOWERING: true,
  };
  const paramSlots = buildSlwParamSlots(schema);
  const causticsFallbackExpr = resolveSlwCausticsFallbackExpr(paramSlots);
  const includeFluid = hasFluid || hasOcean;
  const group1 = buildSlwGroup1Plan(schema, hasFluid, hasFluidVel, includeFluid);
  const modWgsl = (name: string | undefined, fallback: string, defaultId: string): string => {
    if (name === undefined || name === defaultId) return fallback;
    const reg = ctx?.shaderRegistry;
    const src =
      reg?.materialTemplateModuleSource?.(name) ??
      reg?.shaderTemplateSources?.()?.[name] ??
      ctx?.templateSources?.project?.[name] ??
      ctx?.templateSources?.engine?.[name];
    return typeof src === 'string' && src.length > 0 ? src : fallback;
  };
  const surfMod = asset.surface?.module;
  const defMod = asset.surface?.deformation?.module;
  const rawSurf =
    options.surfaceWgsl ?? modWgsl(surfMod, WATER_SURFACE_WGSL, WATER_SURFACE_SHADER_MODULE);
  const rawDef = hasDeform
    ? (options.deformationWgsl ??
      modWgsl(defMod, WATER_DEFORMATION_DEFAULT_WGSL, WATER_DEFAULT_DEFORMATION_MODULE))
    : '';
  const prep = (src: string) =>
    rewriteParamReads(preprocessWaterWgslModule(src, defines), paramSlots);
  const useForwardExtras =
    options.forwardExtras ??
    (ctx?.source as { readonly supportsForwardExtras?: boolean } | undefined)
      ?.supportsForwardExtras ??
    true;
  // RenderGraph common-passes.ts:278 & 1499 binds water-slw-backdrop-copy to extraBindings slot 4
  // (@group(2) @binding(18) t_ssr_history) in both Forward and Deferred SLW passes.
  const slwSceneSamplingWgsl = buildSlwSceneSamplingWgsl(
    useForwardExtras ? 't_ssr_history' : 't_scene_backdrop',
  );
  const baseHelperWgsl = [
    CLEAN_SURFACE_V1_WGSL,
    WATER_DEFORMATION_V1_ABI_WGSL,
    CLEAN_WAVES_WGSL,
    preprocessWaterWgslModule(WATER_DEFORMATION_INPUT_WGSL, defines),
    ...(includeFluid ? [preprocessWaterWgslModule(WATER_FLUID_RAW_WGSL, defines)] : []),
    ...(hasOcean ? [preprocessWaterWgslModule(WATER_ADVANCED_SAMPLING_RAW_WGSL, defines)] : []),
    ...(hasDeform ? [prep(rawDef)] : []),
    slwSceneSamplingWgsl,
    SLW_HELPERS_WGSL,
    prep(rawSurf),
  ].join('\n\n');
  const vertexMode = options.vertexMode ?? 'auto';
  const buildVariant = (variant: SlwVariant): string => {
    const isDef = variant !== 'forward';
    const isTemp = variant === 'deferred-full-temporal' || variant === 'deferred-compact-temporal';
    const gbufParts = isDef ? [CLEAN_GBUFFER_WGSL] : [];
    const tempParts = isTemp ? [CLEAN_TEMPORAL_WGSL] : [];
    return buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: Math.max(1, paramSlots.length),
      customGroup1BindingsWgsl: group1.customGroup1BindingsWgsl,
      customObjectParamsXY: true,
      standardPbrOnly: true,
      opaqueSurface: true,
      lumenTranslucencyMode: useForwardExtras ? 'gi-only' : 'none',
      inlineSsr: !isDef,
      reflectionProbes: !isDef,
      hdrOnlyOutput: isDef,
      unfoggedOpaque: isDef,
      skipAlphaClip: true,
      noTransparentAerial: true,
      forceInlineFogAndAerial: false,
      forwardExtras: useForwardExtras,
      pointShadow: options.pointShadow,
      ltcManualBilinear: options.ltcManualBilinear,
      helperWgsl: [baseHelperWgsl, ...gbufParts, ...tempParts].join('\n\n'),
      ...buildSlwVertexHooks(vertexMode, hasDeform, isTemp),
      ...buildSlwFragmentHooks(variant, causticsFallbackExpr),
    });
  };
  const forwardWgsl = buildVariant('forward');
  const signature = hashSlwSignature(`${vertexMode}|${JSON.stringify(defines)}|${forwardWgsl}`);
  return createLazyCompiledSlwProgramSet(signature, forwardWgsl, buildVariant, paramSlots, group1);
}

function createLazyCompiledSlwProgramSet(
  signature: string,
  forwardWgsl: string,
  buildVariant: (variant: SlwVariant) => string,
  paramSlots: CompiledSingleLayerWaterProgramSet['paramSlots'],
  group1: ReturnType<typeof buildSlwGroup1Plan>,
): CompiledSingleLayerWaterProgramSet {
  let deferredFull: string | undefined;
  let deferredFullTemporal: string | undefined;
  let deferredCompact: string | undefined;
  let deferredCompactTemporal: string | undefined;
  return {
    signature,
    forwardWgsl,
    get deferredFullWgsl(): string {
      if (deferredFull === undefined) deferredFull = buildVariant('deferred-full');
      return deferredFull;
    },
    get deferredFullTemporalWgsl(): string {
      if (deferredFullTemporal === undefined) {
        deferredFullTemporal = buildVariant('deferred-full-temporal');
      }
      return deferredFullTemporal;
    },
    get deferredCompactWgsl(): string {
      if (deferredCompact === undefined) deferredCompact = buildVariant('deferred-compact');
      return deferredCompact;
    },
    get deferredCompactTemporalWgsl(): string {
      if (deferredCompactTemporal === undefined) {
        deferredCompactTemporal = buildVariant('deferred-compact-temporal');
      }
      return deferredCompactTemporal;
    },
    paramSlots,
    customTextureParams: group1.customTextureParams,
    customSamplerParams: group1.customSamplerParams,
    customMaterialLayout: group1.customMaterialLayout,
  };
}

const colorTarget = (format: 'rgba16float' | 'rg32uint' | 'r32uint') => ({
  format,
  blendMode: 'none' as const,
});

export function registerSingleLayerWaterProgramSet(
  source: KernelSceneSource,
  programs: CompiledSingleLayerWaterProgramSet,
  keyPrefix = 'water.slw',
): RegisterSingleLayerWaterProgramKeys | undefined {
  const base = `${keyPrefix}:${programs.signature}`;
  const fwdKey = `${base}:fwd`;
  const fullKey = `${base}:gbuf-full`;
  const compactKey = `${base}:gbuf-compact`;
  const shared: KernelStandardCustomShaderOptions = {
    layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    cullMode: 'none',
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    customMaterialLayout: programs.customMaterialLayout,
  };
  if (!source.registerCustomShader(fwdKey, programs.forwardWgsl, shared).ok) return undefined;
  const regDef = (
    k: string,
    code: string,
    buildTemporalCode: () => string,
    gbA: 'rg32uint' | 'r32uint',
  ): boolean => {
    const colorTargets = [colorTarget('rgba16float'), colorTarget(gbA), colorTarget('r32uint')];
    const tTargets = [...colorTargets, colorTarget('rgba16float')];
    return source.registerCustomShader(k, code, {
      ...shared,
      colorTargets,
      lazy: true,
      temporalVariant: {
        key: `${k}:temporal`,
        build: () => ({
          code: buildTemporalCode(),
          options: { ...shared, colorTargets: tTargets },
        }),
      },
    }).ok;
  };
  if (
    !regDef(fullKey, programs.deferredFullWgsl, () => programs.deferredFullTemporalWgsl, 'rg32uint')
  ) {
    return undefined;
  }
  if (
    !regDef(
      compactKey,
      programs.deferredCompactWgsl,
      () => programs.deferredCompactTemporalWgsl,
      'r32uint',
    )
  ) {
    return undefined;
  }
  return {
    customShaderKey: fwdKey,
    customDeferredGbufferShaderKey: fullKey,
    compactDeferredShaderKey: compactKey,
  };
}

const SLW_MATERIAL_OVERRIDES: NonNullable<CustomSurfaceResolution['materialOverrides']> =
  Object.freeze({
    transparent: false,
    alphaMode: 'opaque',
    blendMode: 'none',
    noBlending: true,
    depthWrite: true,
    queue: SINGLE_LAYER_WATER_KERNEL_QUEUE,
  });

export class SingleLayerWaterSurfaceModelProvider implements CustomSurfaceModelProvider {
  readonly model = SINGLE_LAYER_WATER_SURFACE_MODEL;
  private readonly programCache = new Map<string, CompiledSingleLayerWaterProgramSet>();
  private readonly registeredBySource = new WeakMap<
    KernelSceneSource,
    Map<string, RegisterSingleLayerWaterProgramKeys>
  >();
  private readonly slotsByKey = new Map<KernelResourceKey, readonly SlwParamSlot[]>();

  matches(asset: MaterialAsset): boolean {
    return isSingleLayerWaterMaterialAsset(asset);
  }

  usesTimeSlot(_customShaderKey: KernelResourceKey): boolean {
    return false;
  }

  repackExtraParams(
    key: KernelResourceKey,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): Float32Array | undefined {
    const slots = this.slotsByKey.get(key);
    return slots === undefined ? undefined : packSingleLayerWaterMaterialParameters(slots, values);
  }

  resolve(ctx: CustomSurfaceModelResolveContext): CustomSurfaceResolution | undefined {
    if (!this.matches(ctx.asset)) return undefined;
    const surfaceModule = ctx.asset.surface?.module ?? WATER_SURFACE_SHADER_MODULE;
    const useForwardExtras =
      (ctx.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras ?? true;
    const schemaKey =
      ctx.asset.parameters
        ?.map(
          (p) =>
            `${p.name}:${p.type}:${'sampleType' in p ? (p.sampleType ?? '') : ''}:${p.default === undefined ? '' : JSON.stringify(p.default)}`,
        )
        .join('|') ?? null;
    const cacheKey = JSON.stringify([
      surfaceModule,
      ctx.asset.surface?.deformation?.module ?? null,
      ctx.asset.staticSwitches ?? null,
      schemaKey,
      useForwardExtras,
    ]);
    let programs = this.programCache.get(cacheKey);
    if (programs === undefined) {
      programs = compileSingleLayerWaterProgramSet(
        { asset: ctx.asset, forwardExtras: useForwardExtras },
        ctx,
      );
      this.programCache.set(cacheKey, programs);
    }
    let sourceMap = this.registeredBySource.get(ctx.source);
    if (sourceMap === undefined) {
      sourceMap = new Map();
      this.registeredBySource.set(ctx.source, sourceMap);
    }
    let keys = sourceMap.get(programs.signature);
    if (keys === undefined) {
      keys = registerSingleLayerWaterProgramSet(ctx.source, programs);
      if (keys === undefined) return undefined;
      sourceMap.set(programs.signature, keys);
      this.slotsByKey.set(keys.customShaderKey, programs.paramSlots);
      this.slotsByKey.set(keys.customDeferredGbufferShaderKey, programs.paramSlots);
      this.slotsByKey.set(keys.compactDeferredShaderKey, programs.paramSlots);
    }
    return {
      ...keys,
      extraParams: packSingleLayerWaterMaterialParameters(programs.paramSlots, ctx.values),
      paramSlots: programs.paramSlots,
      customTextureParams: programs.customTextureParams,
      customSamplerParams: programs.customSamplerParams,
      requiresSceneBackdrop: true,
      compiledWgsl: programs.forwardWgsl,
      surfaceModule,
      surfaceModel: SINGLE_LAYER_WATER_SURFACE_MODEL,
      materialOverrides: SLW_MATERIAL_OVERRIDES,
    };
  }
}

export function createSingleLayerWaterSurfaceModelProvider(): SingleLayerWaterSurfaceModelProvider {
  return new SingleLayerWaterSurfaceModelProvider();
}
