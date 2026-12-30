import { addHwrtDirectionalShadowPasses } from './hwrt-directional-shadow.js';
import { hasPositiveLightRadiance } from './math.js';

// Wave B Unified Forward Screen Pass (Route A & Route B, #5368), Single Shared Per-View HZB,
// Pre-Opaque Atmosphere loadOp helper, and Post-Opaque Analytic/Atmosphere Fog + `main-unfogged` Split.

import {
  addOpaqueFogPasses,
  forwardOpaqueFogSplit,
  type OpaqueFogShaderCache,
} from './analytic-fog-pass.js';
import {
  buildKernelDepthPyramidPlan,
  createKernelViewHzb,
  DEPTH_PYRAMID_FORMAT,
  isOddMipScratchLevel,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidPlan,
  type KernelDepthPyramidShaders,
  publishKernelDepthPyramidPlan,
  readKernelDepthPyramidPlan,
  resolveKernelViewHzbMipLimit,
  SHARED_VIEW_HZB_EXTRA_KEY,
} from './depth-pyramid.js';
import {
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY,
  hasPreOpaqueAtmosphereBackground,
  readGraphAtmosphereBundle,
} from './feature-keys.js';
import type { CapsuleShadowRouteBProducer } from './features/capsule-shadow-feature.js';
import type { KernelScreenAoShaders } from './features/gtao-feature.js';
import type { ProjectedDecalKernelFeatureHandle } from './features/projected-decal-feature.js';
import {
  addForwardScreenData,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
  type ForwardScreenDataShaders,
} from './forward-screen-data.js';
import {
  addForwardDirectionalShadowRouteAPass,
  type ForwardDirectionalShadowRouteAShaders,
  type ForwardPunctualPlanResult,
  type ForwardShadowAdmission,
  type ScreenToShadowPacker,
} from './forward-screen-shadow.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelGraphTextureViewHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import type { BindingSetId, BufferId, SamplerId } from './kernel-primitives.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import { kernelMat4Invert, resolveRenderScaledExtent } from './math.js';
import type { KernelStandardGraphTopology } from './standard-graph-passes.js';
import type { TemporalHistoryPool } from './temporal-history.js';
import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from './types.js';

const ROUTE_A_VIEW_UBO_FLOATS = 68; // 272 B: 2*mat4(128) + 2*(vec3+f32)(32) + 3*vec4(48) + 4*vec4(64)
const ROUTE_A_CASTER_UBO_FLOATS = 16; // 64 B: array<vec4<f32>, 4>
const ROUTE_A_SSAO_UBO_FLOATS = 68; // 272 B: 3*mat4(192) + 5*vec4(80)
const ROUTE_A_SHADOW_PARAMS_FLOATS = 64; // 256 B: array<vec4<f32>, 16>
const ROUTE_A_LIGHT_SLOT_FLOATS = 20; // 80 B: DirectLightSlot
const ROUTE_A_IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function findRouteADirectionalLight(
  lights: readonly KernelStandardLightInput[] | undefined,
): KernelStandardLightInput | undefined {
  if (lights === undefined) return undefined;
  let fallbackDir: KernelStandardLightInput | undefined;
  for (let i = 0; i < lights.length; i++) {
    const lt = lights[i];
    if (lt === undefined || lt.kind !== 'directional') continue;
    if (lt.castShadow === true && hasPositiveLightRadiance(lt)) return lt;
    fallbackDir ??= lt;
  }
  return fallbackDir;
}

function findRouteAContactLight(
  camera: KernelStandardCameraInput,
  lights: readonly KernelStandardLightInput[] | undefined,
): KernelStandardLightInput | undefined {
  if (camera.contactShadows === false || lights === undefined) return undefined;
  for (let i = 0; i < lights.length; i++) {
    const lt = lights[i];
    if (lt === undefined || lt.kind !== 'directional') continue;
    const len = lt.contactShadowLength ?? 0;
    return hasPositiveLightRadiance(lt) && Number.isFinite(len) && len > 0 ? lt : undefined;
  }
  return undefined;
}

function finiteNonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function finiteUnit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function hasValidProjMat4(
  proj: KernelStandardCameraInput['proj'],
): proj is NonNullable<KernelStandardCameraInput['proj']> {
  return proj !== undefined && proj.length >= 16;
}

function resolveRouteAOrthoFlag(camera: KernelStandardCameraInput): boolean {
  const proj = camera.proj;
  if (!hasValidProjMat4(proj)) return camera.projection === 'orthographic';
  const m11 = proj[11] ?? -1;
  const m15 = proj[15] ?? 0;
  return Math.abs(m15 - 1) < 1e-4 && Math.abs(m11) < 1e-4;
}

function writeClampedNearFarOrtho(
  out: Float32Array,
  offset: number,
  rawNear: number,
  rawFar: number,
  isOrtho: boolean,
): void {
  const near = Math.max(0.001, Number.isFinite(rawNear) ? rawNear : 0.1);
  const far = Math.max(near + 0.1, Number.isFinite(rawFar) ? rawFar : 1e6);
  out[offset] = near;
  out[offset + 1] = far;
  out[offset + 2] = isOrtho ? 1 : 0;
}

function writeProjDerivedNearFarOrtho(
  out: Float32Array,
  offset: number,
  proj: NonNullable<KernelStandardCameraInput['proj']>,
  isOrtho: boolean,
  defaultNear: number,
  hasExplicitNear: boolean,
): void {
  const m10 = proj[10] ?? 0;
  const m14 = proj[14] ?? 0.1;
  let near = defaultNear;
  let far = 1e6;
  if (Math.abs(m10) >= 1e-6) {
    if (isOrtho) {
      far = m10 > 0 ? m14 / m10 : m14 / m10 - 1 / m10;
      near = m10 > 0 ? far - 1 / m10 : m14 / m10;
    } else if (Math.abs(m10 + 1) >= 1e-6) {
      far = m10 > 0 ? Math.abs(m14 / m10) : Math.abs(m14 / (m10 + 1));
      near = m10 > 0 ? Math.abs(m14 / (m10 + 1)) : Math.abs(m14 / m10);
    }
  } else if (!isOrtho && m14 > 0 && !hasExplicitNear) {
    near = m14;
  }
  writeClampedNearFarOrtho(out, offset, near, far, isOrtho);
}

function writeRouteACameraNearFarOrtho(
  out: Float32Array,
  offset: number,
  camera: KernelStandardCameraInput,
): void {
  const isOrtho = resolveRouteAOrthoFlag(camera);
  const near =
    camera.near !== undefined && Number.isFinite(camera.near) && camera.near > 0
      ? camera.near
      : 0.1;
  if (camera.far !== undefined && Number.isFinite(camera.far) && camera.far > near) {
    writeClampedNearFarOrtho(out, offset, near, camera.far, isOrtho);
    return;
  }
  if (hasValidProjMat4(camera.proj)) {
    writeProjDerivedNearFarOrtho(
      out,
      offset,
      camera.proj,
      isOrtho,
      near,
      camera.near !== undefined,
    );
    return;
  }
  writeClampedNearFarOrtho(out, offset, near, 1e6, isOrtho);
}

function resolveRouteACascadeSplitDistance(
  c: number,
  clampedCount: number,
  explicitSplits: ArrayLike<number> | undefined,
  frameSplits: ArrayLike<number> | undefined,
  camFar: number,
  maxDist: number,
): number {
  const expSplit = explicitSplits?.[c];
  if (expSplit !== undefined && Number.isFinite(expSplit) && expSplit > 0) return expSplit;
  if (c === clampedCount - 1) return camFar;
  const frameSplit = c < 3 ? frameSplits?.[c] : undefined;
  if (frameSplit !== undefined && Number.isFinite(frameSplit) && frameSplit > 0) {
    return frameSplit;
  }
  return maxDist * Math.min(1, (c + 1) / Math.max(1, clampedCount));
}

function writeRouteACascadeSlot(
  splitPlanesOut: Float32Array,
  casterOut: Float32Array,
  c: number,
  distance: number,
  vp: Float32Array | undefined,
  tileDim: number,
  normalBias: number,
  depthBias: number,
): void {
  let texelWorld = 0;
  let depthSpan = 0;
  if (vp !== undefined && vp.length >= 16) {
    const sx = Math.hypot(vp[0] ?? 0, vp[4] ?? 0, vp[8] ?? 0);
    const sz = Math.hypot(vp[2] ?? 0, vp[6] ?? 0, vp[10] ?? 0);
    texelWorld = sx > 1e-6 ? 2 / sx / tileDim : 0;
    depthSpan = sz > 1e-6 ? 1 / sz : 0;
  }
  const base = c * 4;
  splitPlanesOut[base] = distance;
  splitPlanesOut[base + 1] = texelWorld;
  splitPlanesOut[base + 2] = depthSpan;
  casterOut[base] = texelWorld;
  casterOut[base + 1] = depthSpan;
  casterOut[base + 2] = normalBias;
  casterOut[base + 3] = depthBias;
}

function packRouteACascadeAndCasterParams(
  frame: KernelStandardPipelineFrame,
  dirLight: KernelStandardLightInput | undefined,
  csmVps: readonly Float32Array[],
  cascadeCount: number,
  depthBias: number,
  splitPlanesOut: Float32Array,
  casterOut: Float32Array,
): void {
  const normalBias = finiteNonNegative(dirLight?.shadowNormalBias, 0);
  const tileDim = Math.max(1, frame.csmShadowTileDim ?? frame.shadowTileDim ?? 512);
  const camNear = Math.max(0.01, frame.camera.near ?? 0.1);
  const rawFar = frame.camera.far;
  const camFar =
    rawFar !== undefined && Number.isFinite(rawFar) && rawFar > camNear ? rawFar : 1000;
  const nearSplit = Math.max(camNear, dirLight?.shadowNear ?? camNear);
  const maxDist = Math.min(Math.max(nearSplit + 1, dirLight?.shadowDistance ?? 24), camFar);
  const clampedCount = Math.max(0, Math.min(4, cascadeCount));
  const explicitSplits = dirLight?.shadowCascadeSplits;

  splitPlanesOut.fill(0);
  casterOut.fill(0);
  for (let c = 0; c < clampedCount; c++) {
    const distance = resolveRouteACascadeSplitDistance(
      c,
      clampedCount,
      explicitSplits,
      frame.cascadeSplits,
      camFar,
      maxDist,
    );
    writeRouteACascadeSlot(
      splitPlanesOut,
      casterOut,
      c,
      distance,
      csmVps[c],
      tileDim,
      normalBias,
      depthBias,
    );
  }
  // Reserved `.w` lanes matching `9f09ae2490~1:view-ubo.ts:832-835` & `forward-screen-shadow.ts`.
  splitPlanesOut[3] = dirLight?.shadowBiasMode === 'constant' ? 1 : 0;
  splitPlanesOut[7] = 1 - Math.max(0, Math.min(1, dirLight?.shadowIntensity ?? 1));
  splitPlanesOut[11] = 0;
  splitPlanesOut[15] = 1;
}

function packRouteAViewUniform(
  viewOut: Float32Array,
  invVpScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  dirLight: KernelStandardLightInput | undefined,
  contactLight: KernelStandardLightInput | undefined,
  width: number,
  height: number,
  cascadeCount: number,
  hasDirectional: boolean,
  depthBias: number,
  cascadeBlend: number,
  splitPlanes: Float32Array,
): void {
  viewOut.fill(0);
  const cvp = frame.camera.viewProj;
  for (let i = 0; i < 16; i++) viewOut[i] = cvp[i] as number;
  if (!kernelMat4Invert(frame.camera.viewProj, invVpScratch)) {
    invVpScratch.set(ROUTE_A_IDENTITY_MAT4);
  }
  viewOut.set(invVpScratch, 16);
  viewOut[32] = frame.camera.position[0];
  viewOut[33] = frame.camera.position[1];
  viewOut[34] = frame.camera.position[2];
  viewOut[35] = width;
  const lightDir = dirLight?.direction ?? frame.fallbackLightDir;
  viewOut[36] = lightDir[0];
  viewOut[37] = lightDir[1];
  viewOut[38] = lightDir[2];
  viewOut[39] = height;
  writeRouteACameraNearFarOrtho(viewOut, 40, frame.camera);
  viewOut[43] = hasDirectional ? 1 : 0;
  const rawFilter = dirLight?.shadowFilter;
  viewOut[44] =
    rawFilter !== undefined && Number.isFinite(rawFilter) && rawFilter > 0
      ? Math.max(1, Math.min(8, Math.round(rawFilter)))
      : 2;
  const angRad =
    dirLight?.sourceAngle !== undefined && Number.isFinite(dirLight.sourceAngle)
      ? 0.5 * Math.max(0, dirLight.sourceAngle) * (Math.PI / 180)
      : dirLight?.shadowAngularRadius;
  viewOut[45] =
    angRad !== undefined && Number.isFinite(angRad) && angRad >= 0
      ? angRad
      : 0.5 * 0.5357 * (Math.PI / 180);
  const maxPen = dirLight?.shadowMaxPenumbraTexels;
  viewOut[46] = maxPen !== undefined && Number.isFinite(maxPen) && maxPen > 0 ? maxPen : 4.0;
  viewOut[47] = contactLight?.contactShadowLength ?? 0;
  viewOut[48] = Math.max(0, Math.min(4, cascadeCount));
  viewOut[49] = depthBias;
  viewOut[50] = cascadeBlend;
  viewOut[51] = 0;
  viewOut.set(splitPlanes, 52);
}

interface RouteALightsScratch {
  f32: Float32Array;
  u32: Uint32Array;
  bytes: Uint8Array;
  maxSlots: number;
}

function createRouteALightsScratch(initialSlots = 64): RouteALightsScratch {
  const f32 = new Float32Array(initialSlots * ROUTE_A_LIGHT_SLOT_FLOATS);
  return {
    f32,
    u32: new Uint32Array(f32.buffer),
    bytes: new Uint8Array(f32.buffer),
    maxSlots: initialSlots,
  };
}

function packRouteAShadowParams(outF32: Float32Array, frame: KernelStandardPipelineFrame): void {
  outF32.fill(0);
  const lights = frame.lights;
  const pointShadows = frame.pointShadows;
  if (pointShadows !== undefined) {
    const pLim = Math.min(pointShadows.length, 4);
    for (let layer = 0; layer < pLim; layer++) {
      const ps = pointShadows[layer];
      if (ps === undefined) continue;
      const lt = lights?.[ps.lightIndex];
      const depthBias =
        lt?.shadowBias !== undefined && Number.isFinite(lt.shadowBias)
          ? Math.max(0, lt.shadowBias)
          : 0.08;
      const normalBias =
        lt?.shadowNormalBias !== undefined && Number.isFinite(lt.shadowNormalBias)
          ? Math.max(0, lt.shadowNormalBias)
          : 0.6;
      const b0 = layer * 4;
      outF32[b0] = ps.near;
      outF32[b0 + 1] = ps.far;
      outF32[b0 + 2] = depthBias;
      outF32[b0 + 3] = normalBias;
      const b1 = 16 + layer * 4;
      outF32[b1] = 3;
      outF32[b1 + 1] = lt?.shadowBiasMode === 'constant' ? 1 : 0;
      outF32[b1 + 2] =
        lt?.shadowIntensity !== undefined && Number.isFinite(lt.shadowIntensity)
          ? Math.max(0, Math.min(1, lt.shadowIntensity))
          : 1;
      outF32[b1 + 3] =
        lt?.shadowFilter !== undefined && Number.isFinite(lt.shadowFilter)
          ? Math.round(lt.shadowFilter)
          : 6;
      const b3 = 48 + layer * 4;
      outF32[b3] = ps.position[0];
      outF32[b3 + 1] = ps.position[1];
      outF32[b3 + 2] = ps.position[2];
    }
  }
  const spotSlots = frame.spotShadowSlots;
  if (spotSlots !== undefined) {
    const sLim = Math.min(spotSlots.length, 4);
    for (let tile = 0; tile < sLim; tile++) {
      const entry = spotSlots[tile];
      if (entry === undefined) continue;
      const lt = lights?.[entry.lightIndex];
      const b2 = 32 + tile * 4;
      outF32[b2] = 3;
      outF32[b2 + 1] = lt?.shadowBiasMode === 'constant' ? 1 : 0;
      outF32[b2 + 2] =
        lt?.shadowFilter !== undefined && Number.isFinite(lt.shadowFilter)
          ? Math.round(lt.shadowFilter)
          : 6;
      outF32[b2 + 3] = 1;
    }
  }
}

function ensureRouteALightsScratchCapacity(
  scratch: RouteALightsScratch,
  requiredSlots: number,
): void {
  if (requiredSlots <= scratch.maxSlots) return;
  const nextSlots = Math.max(requiredSlots, scratch.maxSlots * 2);
  scratch.f32 = new Float32Array(nextSlots * ROUTE_A_LIGHT_SLOT_FLOATS);
  scratch.u32 = new Uint32Array(scratch.f32.buffer);
  scratch.bytes = new Uint8Array(scratch.f32.buffer);
  scratch.maxSlots = nextSlots;
}

function writeVec3Fallback(
  out: Float32Array,
  offset: number,
  vec: readonly [number, number, number] | undefined,
  dx: number,
  dy: number,
  dz: number,
): void {
  if (vec !== undefined) {
    out[offset] = vec[0] ?? dx;
    out[offset + 1] = vec[1] ?? dy;
    out[offset + 2] = vec[2] ?? dz;
    return;
  }
  out[offset] = dx;
  out[offset + 1] = dy;
  out[offset + 2] = dz;
}

function writeRouteAPunctualLightKinematics(
  f32: Float32Array,
  base: number,
  lt: KernelStandardLightInput,
): void {
  const range = lt.range ?? 10;
  const invRangeSq = range > 0 && Number.isFinite(range) && range < 1e8 ? 1 / (range * range) : 0;
  writeVec3Fallback(f32, base, lt.position, 0, 0, 0);
  f32[base + 3] = invRangeSq;
  const col = lt.color;
  const intensity = lt.intensity ?? 0;
  const cosOuter = lt.outerConeCos ?? Math.cos(Math.PI / 4);
  f32[base + 4] = (col?.[0] ?? 1) * intensity;
  f32[base + 5] = (col?.[1] ?? 1) * intensity;
  f32[base + 6] = (col?.[2] ?? 1) * intensity;
  f32[base + 7] = lt.innerConeCos ?? cosOuter;
  writeVec3Fallback(f32, base + 8, lt.direction, 0, -1, 0);
  f32[base + 11] = cosOuter;
}

function writeRouteAPunctualLightShadowMeta(
  f32: Float32Array,
  u32: Uint32Array,
  base: number,
  lt: KernelStandardLightInput,
  item: ForwardPunctualPlanResult['lights'][number],
): void {
  const isPoint = item.kind === 'point';
  f32[base + 12] = finiteNonNegative(lt.shadowBias, isPoint ? 0.08 : 0.001);
  f32[base + 13] = finiteNonNegative(lt.shadowNormalBias, 0);
  f32[base + 14] = finiteUnit(lt.shadowIntensity, 1);
  f32[base + 15] = lt.decay ?? 2;
  u32[base + 16] = 3 << 8;
  u32[base + 17] =
    (isPoint ? Math.max(0, item.pointAtlasLayer) : Math.max(0, item.spotAtlasTile)) >>> 0;
  u32[base + 18] = item.channel >>> 0;
  u32[base + 19] = isPoint ? 1 : 2;
}

function packRouteAPunctualLights(
  scratch: RouteALightsScratch,
  frame: KernelStandardPipelineFrame,
  plan: ForwardPunctualPlanResult | undefined,
): Uint8Array | undefined {
  const lights = frame.lights;
  if (
    lights === undefined ||
    lights.length === 0 ||
    plan === undefined ||
    plan.lights.length === 0
  ) {
    return undefined;
  }
  ensureRouteALightsScratchCapacity(scratch, lights.length);
  const { f32, u32 } = scratch;
  f32.fill(0, 0, lights.length * ROUTE_A_LIGHT_SLOT_FLOATS);
  for (let i = 0; i < plan.lights.length; i++) {
    const item = plan.lights[i];
    if (item === undefined) continue;
    const lt = lights[item.slot];
    if (lt === undefined) continue;
    const base = item.slot * ROUTE_A_LIGHT_SLOT_FLOATS;
    writeRouteAPunctualLightKinematics(f32, base, lt);
    writeRouteAPunctualLightShadowMeta(f32, u32, base, lt, item);
  }
  return scratch.bytes.subarray(0, lights.length * ROUTE_A_LIGHT_SLOT_FLOATS * 4);
}

function populateRouteAPunctualFades(
  plan: ForwardPunctualPlanResult | undefined,
  spotPool: readonly { shadowAtlasTile: number; fade: number }[],
  pointPool: readonly { shadowAtlasLayer: number; fade: number }[],
  activeSpotFades: { shadowAtlasTile: number; fade: number }[],
  activePointFades: { shadowAtlasLayer: number; fade: number }[],
): void {
  activeSpotFades.length = 0;
  activePointFades.length = 0;
  if (plan === undefined) return;
  for (let i = 0; i < plan.lights.length; i++) {
    const item = plan.lights[i];
    if (item === undefined) continue;
    if (item.kind === 'spot' && item.spotAtlasTile >= 0 && item.spotAtlasTile < 4) {
      const entry = spotPool[item.spotAtlasTile];
      if (entry !== undefined) {
        entry.fade = item.fade;
        activeSpotFades.push(entry);
      }
    } else if (item.kind === 'point' && item.pointAtlasLayer >= 0 && item.pointAtlasLayer < 4) {
      const entry = pointPool[item.pointAtlasLayer];
      if (entry !== undefined) {
        entry.fade = item.fade;
        activePointFades.push(entry);
      }
    }
  }
}

export interface StandardForwardScreenRuntimeDeps {
  readonly depthPyramidShaders?: KernelDepthPyramidShaders | undefined;
  readonly forwardRouteAShaders?: ForwardDirectionalShadowRouteAShaders | undefined;
  readonly forwardRouteBShaders?: ForwardScreenDataShaders | undefined;
  readonly screenAoShaders?: KernelScreenAoShaders | undefined;
  readonly opaqueFogShaders?: OpaqueFogShaderCache | undefined;
  readonly projectedDecalHandle?: ProjectedDecalKernelFeatureHandle | undefined;
  readonly capsuleShadowProducer?: CapsuleShadowRouteBProducer | undefined;
  readonly screenToShadowPacker?: ScreenToShadowPacker | undefined;
  readonly defaultShadowSampler?: SamplerId | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly onGtaoHistoryAdvance?: ((frames: number) => void) | undefined;
}

/**
 * Returns `true` when an active pre-opaque `atmosphere-background` pass already painted
 * the sky into `sceneColor`, so `main` / `g-buffer` MUST use `loadOp: 'load'` (`R4-P0-8`).
 */
export function shouldPreservePreOpaqueAtmosphereSky(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: MutableKernelPipelineTargets,
): boolean {
  return (
    hasPreOpaqueAtmosphereBackground(features) ||
    targets.extras[ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY] !== undefined
  );
}

export type SharedViewHzbResult = KernelDepthPyramidGraphOutput;

function buildHzbViews(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  texture: KernelGraphTextureHandle,
  plan: KernelDepthPyramidPlan,
): KernelDepthPyramidGraphOutput {
  const mipCount = Math.max(1, plan.mipLevelCount);
  const levelViews = Array.from({ length: mipCount }, (_, m) =>
    builder.view(texture, { baseMipLevel: m, mipLevelCount: 1 }),
  );
  const pyramidView = builder.view(texture, { baseMipLevel: 0, mipLevelCount: mipCount });
  return { texture, pyramidView, levelViews, plan };
}

function resolveHzbDepthIsMsaa(
  topology: KernelStandardGraphTopology,
  depthSource: KernelGraphTextureHandle,
  depthIsMsaa?: boolean,
): boolean {
  return (
    depthIsMsaa ??
    (topology.sampleCount === 4 &&
      topology.needsMsaaDepthResolve !== true &&
      depthSource.name === 'standard-scene-depth')
  );
}

function forwardScreenExtent(topology: KernelStandardGraphTopology) {
  const surfW = Math.max(1, topology.surfaceWidth ?? 1);
  const surfH = Math.max(1, topology.surfaceHeight ?? 1);
  return resolveRenderScaledExtent(surfW, surfH, topology.renderScale, topology.fixedSceneScale);
}

function resolveSharedHzbMipLimit(topology: KernelStandardGraphTopology): number | undefined {
  const ambientOcclusion =
    topology.aoEnabled === true ||
    topology.forwardFullDepthSsao === true ||
    topology.deferredAo === true ||
    topology.deferredGtao === true ||
    topology.forwardScreenRoute === 'route-a';
  return resolveKernelViewHzbMipLimit({
    renderPath: topology.deferredPath === true ? 'deferred' : 'forward',
    ambientOcclusion,
    aoMethod: topology.deferredGtao === true || topology.forwardGtao === true ? 'gtao' : 'ssao',
    inlineSsr: topology.forwardInlineSsr === true,
    deferredSsr: topology.deferredSsr === true,
    occlusionCulling: topology.opaqueHzbTwoPhase === true,
  });
}

function shouldUseInlineSsrRawDepthHzb(topology: KernelStandardGraphTopology): boolean {
  return (
    topology.forwardInlineSsr === true &&
    topology.deferredPath !== true &&
    topology.forwardScreenRoute !== 'route-a' &&
    topology.forwardScreenRoute !== 'route-b'
  );
}

function addFallbackHzbReduceLevel(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcRef: KernelGraphTextureRef,
  dstMip: KernelGraphTextureViewHandle,
  mipLevel: number,
  width: number,
  height: number,
  hasExplicitSize: boolean,
  useOddMipScratch: boolean,
): Result<KernelGraphTextureRef, KernelError> {
  const passName = `hzb-reduce-${mipLevel}`;
  const useScratch = useOddMipScratch && isOddMipScratchLevel(mipLevel);
  const mipW = Math.max(1, width >>> mipLevel);
  const mipH = Math.max(1, height >>> mipLevel);
  let target: KernelGraphTextureRef = dstMip;
  let scratchTex: KernelGraphTextureHandle | undefined;
  if (useScratch) {
    const scratchRes = builder.createTexture(
      `${passName}-scratch`,
      hasExplicitSize
        ? { format: DEPTH_PYRAMID_FORMAT, width: mipW, height: mipH }
        : { format: DEPTH_PYRAMID_FORMAT, scale: 1 / (1 << mipLevel) },
    );
    if (!scratchRes.ok) return scratchRes;
    scratchTex = scratchRes.value;
    target = scratchTex;
  }
  let reduceBg = 0;
  const redPass = builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcRef],
    colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] }],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcRef);
      reduceBg = b.finish();
    },
    encode(pass, frame) {
      if (reduceBg === 0 || frame.shaders.hzbReduce === 0) return;
      if (!hasExplicitSize && useScratch) {
        const dw = Math.max(1, frame.width >>> mipLevel);
        const dh = Math.max(1, frame.height >>> mipLevel);
        pass.setViewport(0, 0, dw, dh, 0, 1);
        pass.setScissor(0, 0, dw, dh);
      }
      pass.drawFullscreen(frame.shaders.hzbReduce, reduceBg as BindingSetId);
    },
  });
  if (!redPass.ok) return redPass;
  if (scratchTex !== undefined) {
    const copyRes = builder.addCopyTexturePass(`${passName}-publish`, {
      when: (frame) => !frame.compositeOnly,
      source: scratchTex,
      destination: dstMip,
      width: hasExplicitSize ? mipW : (frame) => Math.max(1, frame.width >>> mipLevel),
      height: hasExplicitSize ? mipH : (frame) => Math.max(1, frame.height >>> mipLevel),
    });
    if (!copyRes.ok) return copyRes;
  }
  return ok(target);
}

function buildFallbackSharedHzbPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  depthSource: KernelGraphTextureHandle,
  width: number,
  height: number,
  mipLimit: number | undefined,
  depthIsMsaa?: boolean,
): Result<SharedViewHzbResult, KernelError> {
  const plan = buildKernelDepthPyramidPlan(width, height, {
    paddedView: false,
    ...(mipLimit === undefined ? {} : { mipLevelLimit: mipLimit }),
  });
  const mipCount = Math.max(1, plan.mipLevelCount);
  const scale = topology.renderScale;
  const hzbRes = builder.createTexture('standard-forward-hzb', {
    format: DEPTH_PYRAMID_FORMAT,
    ...(scale !== undefined && scale < 0.999 ? { width, height } : {}),
    mipLevelCount: mipCount,
  });
  if (!hzbRes.ok) return hzbRes;
  const hzb = hzbRes.value;
  const useMsaaSeed = resolveHzbDepthIsMsaa(topology, depthSource, depthIsMsaa);
  const depthView = builder.view(depthSource, { aspect: 'depth-only' });
  const views = buildHzbViews(builder, hzb, plan);
  const mip0 = views.levelViews[0] as KernelGraphTextureViewHandle;

  let seedBg = 0;
  const seedPass = builder.addRasterPass('hzb-seed', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView],
    colorAttachments: [
      { target: mip0, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      seedBg = b.finish();
    },
    encode(pass, frame) {
      if (seedBg === 0) return;
      const shader =
        useMsaaSeed && frame.shaders.hzbSeedMsaa !== undefined && frame.shaders.hzbSeedMsaa !== 0
          ? frame.shaders.hzbSeedMsaa
          : frame.shaders.hzbSeed;
      if (shader !== 0) pass.drawFullscreen(shader, seedBg as BindingSetId);
    },
  });
  if (!seedPass.ok) return seedPass;

  // On non-compute / WebGL2 raster paths, odd mips render into a single-mip scratch texture
  // and publish into `hzb` mip `m` via copyTexture so no pass reads and writes the same texture.
  const supportsCompute = topology.supportsCompute ?? topology.supportsScene4Bgl;
  const useOddMipScratch = !supportsCompute;
  const hasExplicitSize =
    topology.surfaceWidth !== undefined && topology.surfaceHeight !== undefined;
  let previousRef: KernelGraphTextureRef = mip0;
  for (let m = 1; m < mipCount; m++) {
    const dstMip = views.levelViews[m] as KernelGraphTextureViewHandle;
    const redRes = addFallbackHzbReduceLevel(
      builder,
      previousRef,
      dstMip,
      m,
      width,
      height,
      hasExplicitSize,
      useOddMipScratch,
    );
    if (!redRes.ok) return redRes;
    previousRef = redRes.value;
  }

  targets.setExtra(SHARED_VIEW_HZB_EXTRA_KEY, hzb);
  publishKernelDepthPyramidPlan(targets, plan);
  return ok(views);
}

/**
 * Single shared per-view HZB builder (replaces duplicate Forward HZB builders):
 * memoizes into `targets.extras['hzb']` + `hzbPlan`, shared across Route A inline AO,
 * Deferred GTAO, Forward Inline SSR, and Deferred SSR.
 */
export function ensureSharedViewHzb(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  depthSource: KernelGraphTextureHandle,
  deps?: StandardForwardScreenRuntimeDeps,
  depthIsMsaa?: boolean,
): Result<SharedViewHzbResult, KernelError> {
  const existing = targets.extras[SHARED_VIEW_HZB_EXTRA_KEY];
  const existingPlan = readKernelDepthPyramidPlan(targets);
  if (existing !== undefined && existingPlan !== undefined) {
    return ok(buildHzbViews(builder, existing, existingPlan));
  }
  const scaled = forwardScreenExtent(topology);
  const mipLimit = resolveSharedHzbMipLimit(topology);

  // Forward inline SSR (`kernel_trace_inline_ssr`) reads unpadded full-res raw Reverse-Z device
  // depth from `t_hzb`, whereas `createKernelViewHzb` writes padded half-res linear view depth.
  if (deps?.depthPyramidShaders !== undefined && !shouldUseInlineSsrRawDepthHzb(topology)) {
    const isMsaa = resolveHzbDepthIsMsaa(topology, depthSource, depthIsMsaa);
    const supportsCompute = topology.supportsCompute ?? topology.supportsScene4Bgl;
    const hzbReader = createKernelViewHzb(builder, {
      depth: depthSource,
      width: scaled.width,
      height: scaled.height,
      mipLevelLimit: mipLimit,
      supportsCompute,
      supportsStorageTexture: topology.supportsStorageTexture ?? supportsCompute,
      shaders: deps.depthPyramidShaders,
      targets,
      multisampled: isMsaa ? 'nearest' : false,
      depthSampleCount: isMsaa ? 4 : 1,
    });
    const outRes = hzbReader();
    if (!outRes.ok) return outRes;
    publishKernelDepthPyramidPlan(targets, outRes.value.plan);
    return ok(outRes.value);
  }

  return buildFallbackSharedHzbPasses(
    builder,
    topology,
    targets,
    depthSource,
    scaled.width,
    scaled.height,
    mipLimit,
    depthIsMsaa,
  );
}

export interface ForwardScreenSurfacePhaseInput {
  readonly directionalVisibility?: KernelGraphTextureHandle | undefined;
  readonly topology: KernelStandardGraphTopology;
  readonly targets: MutableKernelPipelineTargets;
  readonly depthSource: KernelGraphTextureHandle;
  readonly depthIsMsaa?: boolean | undefined;
  readonly csmShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly spotShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly deps?: StandardForwardScreenRuntimeDeps | undefined;
}

function addForwardScreenVisibility(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenSurfacePhaseInput,
  scaled: { readonly width: number; readonly height: number },
  hzb: SharedViewHzbResult,
  shaders: KernelScreenAoShaders,
): Result<KernelGraphTextureHandle, KernelError> {
  const aoDestRes = builder.createTexture('standard-preopaque-ssao', {
    format: 'r8unorm',
    width: scaled.width,
    height: scaled.height,
  });
  if (!aoDestRes.ok) return aoDestRes;
  const { topology, targets, deps } = input;
  const aoRes =
    topology.forwardGtao === true
      ? (shaders.addScreenGtaoPasses?.(builder, {
          mainDepth: input.depthSource,
          sceneTemporal: targets.extras.sceneTemporal,
          destination: aoDestRes.value,
          hzb,
          hzbEncoding: 'view',
          width: scaled.width,
          height: scaled.height,
          spatialFilter: topology.forwardGtaoSpatialFilter,
          temporalFilter: topology.forwardGtaoTemporalFilter,
          downsample: topology.forwardGtaoDownsample,
          useNormals: false,
          useCompute:
            topology.forwardGtaoCompute ?? topology.supportsCompute ?? topology.supportsScene4Bgl,
          historyPool: deps?.historyPool,
          shaders,
          targets,
          onHistoryAdvance: deps?.onGtaoHistoryAdvance,
        }) ?? ok(undefined))
      : (shaders.addPreOpaqueScreenSsaoPass?.(builder, {
          mainDepth: input.depthSource,
          hzb,
          destination: aoDestRes.value,
          width: scaled.width,
          height: scaled.height,
          shaders,
          levels: topology.forwardAoLevels,
          resolutionScale: topology.forwardSsaoScale,
          targets,
        }) ?? ok(undefined));
  if (!aoRes.ok) return aoRes;
  return aoDestRes;
}

function addRouteBForwardScreenSurface(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenSurfacePhaseInput,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  const { topology, targets, depthSource, deps } = input;
  if (deps?.forwardRouteBShaders === undefined) return ok(undefined);
  const scaled = forwardScreenExtent(topology);

  let decals:
    | import('./features/projected-decal-feature.js').ProjectedDecalChannelHandles
    | undefined;
  if (deps.projectedDecalHandle?.supported) {
    const decalRes = deps.projectedDecalHandle.installPreOpaqueChannels(builder, {
      depth: depthSource,
      width: scaled.width,
      height: scaled.height,
      targets,
    });
    if (!decalRes.ok) return decalRes;
    decals = decalRes.value;
  }

  let aoTex: KernelGraphTextureHandle | undefined;
  if (
    (topology.aoEnabled === true || topology.forwardFullDepthSsao === true) &&
    deps.screenAoShaders !== undefined
  ) {
    const hzbRes = ensureSharedViewHzb(
      builder,
      topology,
      targets,
      depthSource,
      deps,
      input.depthIsMsaa,
    );
    if (!hzbRes.ok) return hzbRes;
    const ao = addForwardScreenVisibility(
      builder,
      input,
      scaled,
      hzbRes.value,
      deps.screenAoShaders,
    );
    if (!ao.ok) return ao;
    aoTex = ao.value;
  }

  // Keep the same primary visibility producer as the standalone mask path.
  // The atlas replaces that binding, so feed the filtered visibility into it once.
  let directionalVisibility = input.directionalVisibility;
  if (topology.hwrtDirectionalShadow === true) {
    const mask = builder.createTexture('standard-contact-mask', {
      format: 'rgba8unorm',
      width: scaled.width,
      height: scaled.height,
    });
    if (!mask.ok) return mask;
    const shadow = addHwrtDirectionalShadowPasses(builder, depthSource, mask.value, scaled);
    if (!shadow.ok) return shadow;
    directionalVisibility = mask.value;
  }
  const routeBRes = addForwardScreenData(builder, {
    directionalVisibility,
    size: scaled,
    depth: depthSource,
    depthSampleCount: depthSource.name === 'standard-scene-depth' ? (topology.sampleCount ?? 1) : 1,
    contact: topology.hasContactShadow === true,
    capsules: deps.capsuleShadowProducer?.isRouteBActive() === true,
    decals,
    ao: aoTex,
    shaders: deps.forwardRouteBShaders,
    capsuleProducer: deps.capsuleShadowProducer,
    targets,
    atlasFormat: topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
    getTemporalFrameIndex: (frame) =>
      frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) : 0,
  });
  if (!routeBRes.ok) return routeBRes;
  targets.setExtra(FORWARD_SCREEN_SURFACE_EXTRA_KEY, routeBRes.value.atlas);
  return ok(routeBRes.value.atlas);
}

interface RouteAPrepareState {
  readonly viewF32: Float32Array;
  readonly casterF32: Float32Array;
  readonly ssaoF32: Float32Array;
  readonly shadowParamsF32: Float32Array;
  readonly shadowParamsBytes: Uint8Array;
  readonly lightsScratch: RouteALightsScratch;
  readonly invVpScratch: Float32Array;
  readonly invProjScratch: Float32Array;
  readonly splitPlanesScratch: Float32Array;
  readonly spotPool: readonly { shadowAtlasTile: number; lightViewProj: Float32Array }[];
  readonly spotFadePool: readonly { shadowAtlasTile: number; fade: number }[];
  readonly pointFadePool: readonly { shadowAtlasLayer: number; fade: number }[];
  readonly activeSpots: { shadowAtlasTile: number; lightViewProj: Float32Array }[];
  readonly activeSpotFades: { shadowAtlasTile: number; fade: number }[];
  readonly activePointFades: { shadowAtlasLayer: number; fade: number }[];
  readonly cascadesInput: {
    lightViewProj: readonly Float32Array[];
    splitPlanes: Float32Array;
    cascadeCount: number;
    cascadeBlend: number;
  };
  readonly packerInput: {
    worldToClip: Float32Array;
    clipToWorld: Float32Array;
    projection: ArrayLike<number>;
    cascades: RouteAPrepareState['cascadesInput'];
    spots: RouteAPrepareState['activeSpots'];
    spotFades: RouteAPrepareState['activeSpotFades'];
    pointFades: RouteAPrepareState['activePointFades'];
    sunSize: number;
    spotSize: number;
    hasDirectional: boolean;
    hasContact: boolean;
    temporalFrameIndex: number;
    aoSource: 0 | 1 | 2;
  };
  readonly preparedOut: {
    readonly viewBytes: Uint8Array;
    readonly casterBytes: Uint8Array;
    readonly ssaoBytes: Uint8Array;
    shadowParamsBytes: Uint8Array | undefined;
    lightsBuffer: BufferId | undefined;
    cascadeCount: number;
    plan: ForwardPunctualPlanResult | undefined;
    hasDirectional: boolean;
    hasContact: boolean;
    hasAo: boolean;
    gatherSpot: boolean;
    spotMode: false | 'uniform' | 'compact' | undefined;
  };
}

interface RouteAPrepareConfig {
  readonly admission: Extract<ForwardShadowAdmission, { mode: 'screen' }>;
  readonly routeAShaders: ForwardDirectionalShadowRouteAShaders;
  readonly screenAoShaders: KernelScreenAoShaders | undefined;
  readonly wantAo: boolean;
  readonly aoSource: 0 | 1 | 2;
  readonly hzbMipCount: number;
}

function createRouteAPrepareState(): RouteAPrepareState {
  const viewF32 = new Float32Array(ROUTE_A_VIEW_UBO_FLOATS);
  const viewBytes = new Uint8Array(viewF32.buffer);
  const casterF32 = new Float32Array(ROUTE_A_CASTER_UBO_FLOATS);
  const casterBytes = new Uint8Array(casterF32.buffer);
  const ssaoF32 = new Float32Array(ROUTE_A_SSAO_UBO_FLOATS);
  const ssaoBytes = new Uint8Array(ssaoF32.buffer);
  const shadowParamsF32 = new Float32Array(ROUTE_A_SHADOW_PARAMS_FLOATS);
  const shadowParamsBytes = new Uint8Array(shadowParamsF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invProjScratch = new Float32Array(16);
  const splitPlanesScratch = new Float32Array(16);
  const spotPool: readonly { shadowAtlasTile: number; lightViewProj: Float32Array }[] = [
    { shadowAtlasTile: 0, lightViewProj: ROUTE_A_IDENTITY_MAT4 },
    { shadowAtlasTile: 1, lightViewProj: ROUTE_A_IDENTITY_MAT4 },
    { shadowAtlasTile: 2, lightViewProj: ROUTE_A_IDENTITY_MAT4 },
    { shadowAtlasTile: 3, lightViewProj: ROUTE_A_IDENTITY_MAT4 },
  ];
  const spotFadePool: readonly { shadowAtlasTile: number; fade: number }[] = [
    { shadowAtlasTile: 0, fade: 1 },
    { shadowAtlasTile: 1, fade: 1 },
    { shadowAtlasTile: 2, fade: 1 },
    { shadowAtlasTile: 3, fade: 1 },
  ];
  const pointFadePool: readonly { shadowAtlasLayer: number; fade: number }[] = [
    { shadowAtlasLayer: 0, fade: 1 },
    { shadowAtlasLayer: 1, fade: 1 },
    { shadowAtlasLayer: 2, fade: 1 },
    { shadowAtlasLayer: 3, fade: 1 },
  ];
  const activeSpots: { shadowAtlasTile: number; lightViewProj: Float32Array }[] = [];
  const activeSpotFades: { shadowAtlasTile: number; fade: number }[] = [];
  const activePointFades: { shadowAtlasLayer: number; fade: number }[] = [];
  const cascadesInput: RouteAPrepareState['cascadesInput'] = {
    lightViewProj: [],
    splitPlanes: splitPlanesScratch,
    cascadeCount: 0,
    cascadeBlend: 0.1,
  };
  const packerInput: RouteAPrepareState['packerInput'] = {
    worldToClip: ROUTE_A_IDENTITY_MAT4,
    clipToWorld: invVpScratch,
    projection: ROUTE_A_IDENTITY_MAT4,
    cascades: cascadesInput,
    spots: activeSpots,
    spotFades: activeSpotFades,
    pointFades: activePointFades,
    sunSize: 512,
    spotSize: 512,
    hasDirectional: false,
    hasContact: false,
    temporalFrameIndex: 0,
    aoSource: 0,
  };
  const preparedOut: RouteAPrepareState['preparedOut'] = {
    viewBytes,
    casterBytes,
    ssaoBytes,
    shadowParamsBytes: undefined,
    lightsBuffer: undefined,
    cascadeCount: 0,
    plan: undefined,
    hasDirectional: false,
    hasContact: false,
    hasAo: false,
    gatherSpot: false,
    spotMode: undefined,
  };
  return {
    viewF32,
    casterF32,
    ssaoF32,
    shadowParamsF32,
    shadowParamsBytes,
    lightsScratch: createRouteALightsScratch(),
    invVpScratch,
    invProjScratch,
    splitPlanesScratch,
    spotPool,
    spotFadePool,
    pointFadePool,
    activeSpots,
    activeSpotFades,
    activePointFades,
    cascadesInput,
    packerInput,
    preparedOut,
  };
}

function shouldSkipForwardScreenSurface(topology: KernelStandardGraphTopology): boolean {
  return (
    topology.compositeOnly === true ||
    topology.hasExternalDepthTarget === true ||
    topology.directTargetOutput === true ||
    topology.deferredPath === true ||
    topology.forwardPrepass === false
  );
}

function resolveForwardScreenRoute(
  topology: KernelStandardGraphTopology,
): 'none' | 'route-a' | 'route-b' {
  if (topology.forwardScreenRoute !== undefined) return topology.forwardScreenRoute;
  return topology.forwardScreenShadow !== undefined ? 'route-a' : 'none';
}

function buildRouteAShadowAdmission(
  topology: KernelStandardGraphTopology,
  width: number,
  height: number,
  isNeutral: boolean,
  wantAo: boolean,
  format: 'r8unorm' | 'rgba8unorm',
): Extract<ForwardShadowAdmission, { mode: 'screen' }> {
  if (isNeutral) {
    return { mode: 'screen', format, width, height, directional: false };
  }
  return {
    mode: 'screen',
    format,
    width,
    height,
    ...(topology.hasContactShadow === true ? { contact: true as const } : {}),
    ...(wantAo ? { ambientOcclusion: true as const } : {}),
  };
}

function resolveRouteACascadeBlend(dirLight: KernelStandardLightInput | undefined): number {
  const raw = dirLight?.cascadeBlend;
  return raw !== undefined && Number.isFinite(raw) ? Math.max(0, Math.min(0.5, raw)) : 0.1;
}

function populateRouteAActiveSpots(
  spotVps: readonly Float32Array[] | undefined,
  spotPool: readonly { shadowAtlasTile: number; lightViewProj: Float32Array }[],
  activeSpots: { shadowAtlasTile: number; lightViewProj: Float32Array }[],
): void {
  activeSpots.length = 0;
  if (spotVps === undefined) return;
  const spotLimit = Math.min(spotVps.length, 4);
  for (let i = 0; i < spotLimit; i++) {
    const vp = spotVps[i];
    const entry = spotPool[i];
    if (vp !== undefined && entry !== undefined) {
      entry.lightViewProj = vp;
      activeSpots.push(entry);
    }
  }
}

function updateRouteAShadowPacker(
  packer: ScreenToShadowPacker,
  state: RouteAPrepareState,
  frame: KernelStandardPipelineFrame,
  csmVps: readonly Float32Array[],
  cascadeCount: number,
  cascadeBlend: number,
  hasDirectional: boolean,
  hasContact: boolean,
  aoSource: 0 | 1 | 2,
): void {
  const proj = frame.camera.proj;
  if (proj === undefined) return;
  const { cascadesInput, packerInput } = state;
  cascadesInput.lightViewProj = csmVps;
  cascadesInput.cascadeCount = cascadeCount;
  cascadesInput.cascadeBlend = cascadeBlend;
  packerInput.worldToClip = frame.camera.viewProj;
  packerInput.projection = proj;
  packerInput.sunSize = frame.csmShadowTileDim ?? frame.shadowTileDim;
  packerInput.spotSize = frame.spotShadowTileDim ?? frame.shadowTileDim;
  packerInput.hasDirectional = hasDirectional;
  packerInput.hasContact = hasContact;
  packerInput.temporalFrameIndex =
    frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) : 0;
  packerInput.aoSource = aoSource;
  packer.update(packerInput);
}

function applyRouteAPunctualLighting(
  state: RouteAPrepareState,
  frame: KernelStandardPipelineFrame,
  plan: ForwardPunctualPlanResult | undefined,
  routeAShaders: ForwardDirectionalShadowRouteAShaders,
): void {
  const packedLights = packRouteAPunctualLights(state.lightsScratch, frame, plan);
  if (packedLights !== undefined) {
    packRouteAShadowParams(state.shadowParamsF32, frame);
    state.preparedOut.shadowParamsBytes = state.shadowParamsBytes;
    state.preparedOut.lightsBuffer = routeAShaders.uploadPunctualLights?.(packedLights);
  } else {
    state.preparedOut.shadowParamsBytes = undefined;
    state.preparedOut.lightsBuffer = undefined;
  }
}

function prepareRouteAViewUniforms(
  frame: KernelStandardPipelineFrame,
  packer: ScreenToShadowPacker,
  state: RouteAPrepareState,
  config: RouteAPrepareConfig,
): RouteAPrepareState['preparedOut'] {
  const { admission, routeAShaders, wantAo, aoSource, hzbMipCount } = config;
  const cfg = frame.forwardScreenShadow;
  const csmVps = frame.csmShadowVps ?? frame.cascadeVps;
  const cascadeCount = Math.max(0, Math.min(4, frame.dirCascadeCount ?? frame.cascadeCount));
  const dirLight = findRouteADirectionalLight(frame.lights);
  const contactLight = findRouteAContactLight(frame.camera, frame.lights);
  const directionalAllowed = cfg !== undefined ? cfg.directional : admission.directional !== false;
  const hasDirectional = directionalAllowed && cascadeCount > 0 && csmVps.length > 0;
  const hasContact =
    (cfg?.contact === true || admission.contact === true) && contactLight !== undefined;
  const hasAo = aoSource !== 0 && (cfg?.ambientOcclusion === true || wantAo);
  const depthBias = finiteNonNegative(dirLight?.shadowBias, 0.00001);
  const cascadeBlend = resolveRouteACascadeBlend(dirLight);

  packRouteACascadeAndCasterParams(
    frame,
    dirLight,
    csmVps,
    cascadeCount,
    depthBias,
    state.splitPlanesScratch,
    state.casterF32,
  );
  packRouteAViewUniform(
    state.viewF32,
    state.invVpScratch,
    frame,
    dirLight,
    contactLight,
    admission.width,
    admission.height,
    cascadeCount,
    hasDirectional,
    depthBias,
    cascadeBlend,
    state.splitPlanesScratch,
  );
  config.screenAoShaders?.writeForwardScreenAoUniform?.(
    state.ssaoF32,
    state.invProjScratch,
    frame,
    admission.width,
    admission.height,
    hzbMipCount,
  );
  populateRouteAActiveSpots(frame.spotShadowVps, state.spotPool, state.activeSpots);
  const plan = cfg?.plan;
  populateRouteAPunctualFades(
    plan,
    state.spotFadePool,
    state.pointFadePool,
    state.activeSpotFades,
    state.activePointFades,
  );
  updateRouteAShadowPacker(
    packer,
    state,
    frame,
    csmVps,
    cascadeCount,
    cascadeBlend,
    hasDirectional,
    hasContact,
    hasAo ? aoSource : 0,
  );
  applyRouteAPunctualLighting(state, frame, plan, routeAShaders);

  const { preparedOut } = state;
  preparedOut.cascadeCount = cascadeCount;
  preparedOut.plan = plan;
  preparedOut.hasDirectional = hasDirectional;
  preparedOut.hasContact = hasContact;
  preparedOut.hasAo = hasAo;
  preparedOut.gatherSpot = cfg?.gatherSpot === true;
  preparedOut.spotMode = cfg?.spotMode;
  return preparedOut;
}

function shouldUseRouteAResolvedAo(
  topology: KernelStandardGraphTopology,
  deps: StandardForwardScreenRuntimeDeps,
): boolean {
  return (
    deps.screenAoShaders !== undefined &&
    (topology.forwardSsaoScale !== undefined ||
      topology.forwardGtao === true ||
      (topology.forwardAoLevels ?? 1) > 1)
  );
}

/**
 * Emits the pre-opaque Fused Forward Screen Pass (`#5368`) for Route A or Route B,
 * strictly honoring Wave A's `compositeOnly` / `hasExternalDepthTarget` guards.
 */
export function addForwardScreenSurfacePhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenSurfacePhaseInput,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  const { topology, targets, depthSource, deps } = input;
  if (shouldSkipForwardScreenSurface(topology)) {
    return ok(undefined);
  }
  const route = resolveForwardScreenRoute(topology);
  if (route === 'route-b') {
    return addRouteBForwardScreenSurface(builder, input);
  }
  if (route !== 'route-a' || deps?.forwardRouteAShaders === undefined) {
    return ok(undefined);
  }
  const scaled = forwardScreenExtent(topology);
  const isNeutral = topology.forwardScreenShadow?.neutral === true;
  const wantAo =
    topology.aoEnabled === true ||
    topology.forwardFullDepthSsao === true ||
    topology.forwardSsaoScale !== undefined;
  const format = topology.forwardScreenShadow?.format ?? (wantAo ? 'rgba8unorm' : 'r8unorm');
  let hzbTex: KernelGraphTextureHandle | undefined;
  let resolvedAo: KernelGraphTextureHandle | undefined;
  let hzbMipCount = 1;
  if (!isNeutral && (wantAo || format === 'rgba8unorm')) {
    const hzbRes = ensureSharedViewHzb(
      builder,
      topology,
      targets,
      depthSource,
      deps,
      input.depthIsMsaa,
    );
    if (!hzbRes.ok) return hzbRes;
    if (shouldUseRouteAResolvedAo(topology, deps) && deps.screenAoShaders !== undefined) {
      // Route A reuses binding 16 for either inline HZB or resolved visibility.
      const ao = addForwardScreenVisibility(
        builder,
        input,
        scaled,
        hzbRes.value,
        deps.screenAoShaders,
      );
      if (!ao.ok) return ao;
      resolvedAo = ao.value;
    } else {
      hzbTex = hzbRes.value.texture;
      hzbMipCount = hzbRes.value.plan.mipLevelCount;
    }
  }
  const admission = buildRouteAShadowAdmission(
    topology,
    scaled.width,
    scaled.height,
    isNeutral,
    wantAo,
    format,
  );
  const routeAShaders = deps.forwardRouteAShaders;
  const state = createRouteAPrepareState();
  const config: RouteAPrepareConfig = {
    admission,
    routeAShaders,
    screenAoShaders: deps.screenAoShaders,
    wantAo,
    aoSource: resolvedAo !== undefined ? 2 : hzbTex !== undefined ? 1 : 0,
    hzbMipCount,
  };
  const passRes = addForwardDirectionalShadowRouteAPass(builder, {
    admission,
    depth: depthSource,
    directionalShadowMap: input.csmShadowDepth,
    spotShadowMap: input.spotShadowDepth,
    pointShadowMap: input.pointShadowDepth,
    hzbTexture: hzbTex,
    aoTexture: resolvedAo,
    shadowSampler: deps.defaultShadowSampler ?? (0 as SamplerId),
    shaders: routeAShaders,
    prepareViewUniforms: (frame, packer) => prepareRouteAViewUniforms(frame, packer, state, config),
    targets,
    hasStencil: topology.hasStencil === true,
  });
  if (!passRes.ok) return passRes;
  targets.setExtra(FORWARD_SCREEN_SURFACE_EXTRA_KEY, passRes.value);
  return ok(passRes.value);
}

/**
 * Emits dedicated post-opaque, pre-cloud/pre-transparent opaque fog (`addOpaqueFogPasses`)
 * and optional Forward `main-unfogged` split pass (`forwardOpaqueFogSplit`).
 */
export function addStandardOpaqueFogAndUnfoggedPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: MutableKernelPipelineTargets,
  opaqueColor: KernelGraphTextureHandle,
  opaqueDepth: KernelGraphTextureHandle,
  sampleCount: 1 | 4,
  deps: StandardForwardScreenRuntimeDeps | undefined,
  emitUnfoggedOpaquePass?: () => Result<void, KernelError>,
  resolveTarget?: KernelGraphTextureHandle,
): Result<void, KernelError> {
  if (
    topology.hasOpaqueFog !== true ||
    topology.directTargetOutput === true ||
    topology.compositeOnly === true ||
    deps?.opaqueFogShaders === undefined
  ) {
    return ok(undefined);
  }
  const useResolved1xDepth = sampleCount === 4 && !topology.supportsScene4Bgl;
  const effectiveDepth = useResolved1xDepth ? targets.resolvedDepth : opaqueDepth;
  if (effectiveDepth === undefined) {
    return ok(undefined);
  }
  const atmosphere = readGraphAtmosphereBundle(targets);
  const fogRes = addOpaqueFogPasses(builder, {
    shaders: deps.opaqueFogShaders,
    color: opaqueColor,
    ...(resolveTarget !== undefined ? { resolveTarget } : {}),
    depth: effectiveDepth,
    sampleCount,
    ...(useResolved1xDepth ? { depthSampleCount: 1 as const } : {}),
    atmosphere,
    analyticFog: true,
    targets,
    when: (frame) => !frame.compositeOnly && frame.externalOpaqueFog !== false,
  });
  if (!fogRes.ok) return fogRes;

  const hasClouds = features.some((f) => f.enabled !== false && f.name.includes('cloud'));
  const split = forwardOpaqueFogSplit({
    lane: topology.deferredPath === true ? 'deferred' : 'forward',
    analyticFog: true,
    clouds: hasClouds,
    hasUnfoggedOpaque: topology.unfoggedOpaque === true,
    atmosphere: atmosphere !== undefined,
    atmosphereBackgroundOnly: atmosphere?.isBackgroundOnly(),
  });
  if (split && emitUnfoggedOpaquePass !== undefined) {
    return emitUnfoggedOpaquePass();
  }
  return ok(undefined);
}

/**
 * Emits pre-opaque screen-space SSAO (`screenSsaoResolvedDepth`) onto `destination`
 * when HZB + Screen AO shaders are available, returning `true` when emitted.
 */
export function tryAddForwardScreenSsaoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  screenDepth: KernelGraphTextureHandle,
  hzbDepthSource: KernelGraphTextureHandle,
  hzbSourceIsMsaa: boolean,
  destination: KernelGraphTextureHandle,
  compositeOnly: boolean,
  deps: StandardForwardScreenRuntimeDeps | undefined,
): Result<boolean, KernelError> {
  if (
    compositeOnly ||
    deps?.screenAoShaders === undefined ||
    deps?.depthPyramidShaders === undefined
  ) {
    return ok(false);
  }
  const hzbRes = ensureSharedViewHzb(
    builder,
    topology,
    targets,
    hzbDepthSource,
    deps,
    hzbSourceIsMsaa,
  );
  if (!hzbRes.ok) return hzbRes;
  const scaled = forwardScreenExtent(topology);
  const hzbEncoding = shouldUseInlineSsrRawDepthHzb(topology) ? 'device' : 'view';
  const aoRes =
    topology.forwardGtao === true
      ? (deps.screenAoShaders.addScreenGtaoPasses?.(builder, {
          mainDepth: screenDepth,
          sceneTemporal: targets.extras.sceneTemporal,
          destination,
          hzb: hzbRes.value,
          hzbEncoding,
          width: scaled.width,
          height: scaled.height,
          spatialFilter: topology.forwardGtaoSpatialFilter,
          temporalFilter: topology.forwardGtaoTemporalFilter,
          downsample: topology.forwardGtaoDownsample,
          useNormals: false,
          useCompute:
            topology.forwardGtaoCompute ?? topology.supportsCompute ?? topology.supportsScene4Bgl,
          historyPool: deps.historyPool,
          shaders: deps.screenAoShaders,
          targets,
          onHistoryAdvance: deps.onGtaoHistoryAdvance,
        }) ?? ok(undefined))
      : (deps.screenAoShaders.addPreOpaqueScreenSsaoPass?.(builder, {
          mainDepth: screenDepth,
          hzb: hzbRes.value,
          destination,
          levels: topology.forwardAoLevels,
          resolutionScale: topology.forwardSsaoScale,
          hzbEncoding,
          width: scaled.width,
          height: scaled.height,
          shaders: deps.screenAoShaders,
          targets,
        }) ?? ok(undefined));
  return aoRes.ok ? ok(true) : aoRes;
}
