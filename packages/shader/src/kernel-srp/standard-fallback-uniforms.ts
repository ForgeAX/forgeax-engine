import {
  MOBILE_PCF3,
  UNIFORM_EXTERNAL_OPAQUE_FOG,
  UNIFORM_GATHER_CSM,
  UNIFORM_NO_CLIP,
  UNIFORM_NO_SCREEN_MASKS,
  UNIFORM_PER_PIXEL_SUN,
  UNIFORM_PREFILTERED_PERSPECTIVE,
  UNIFORM_PRIMARY_ONLY,
  UNIFORM_SCENE_COLOR_ONLY,
  uniformCascadeFlags,
} from '../kernel/forward-pass-variant.js';
import {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_NO_LOCAL,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
} from '../kernel/shared-pbr-wgsl.js';
import { usesMobileBrdf } from '../kernel/standard-material-slots.js';
import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import { writeCascadeScales } from './cascade-projection.js';
import type { KernelClusterFallbackTextureMeta } from './cluster-lighting.js';
import {
  applyGroundSunIlluminance,
  hasOnlyPrimaryDirectional,
  partitionForwardLightRows,
} from './forward-light-rows.js';
import type { FrameSubmitReceipt, KernelGraphTextureHandle } from './kernel-interfaces.js';
import type { MeshId, SamplerId, TextureId } from './kernel-primitives.js';
import { hasPositiveLightRadiance, kernelMat4Invert } from './math.js';
import { packDirectOutputUniform } from './output-effects.js';
import {
  fogModeToCode,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  type KernelViewUniform,
  materialMipBias,
  writeFogUniform,
} from './shared-shaders.js';
import {
  mobileCsmInvTransition,
  packAtmosphereAerialUniform,
} from './standard-renderer-helpers.js';
import type {
  KernelResourceKey,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardPipelineFrame,
  KernelStandardRenderObjectInput,
  KernelUniformFallbackDraw,
  UniformPbrVariantKind,
} from './types.js';

function uniformViewClipFlags(camera: KernelStandardPipelineFrame['camera']): number {
  if (!camera || camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined)
    return 0;
  return camera.clippingPlanes?.length ? 0 : UNIFORM_NO_CLIP;
}

function resolveOpaqueUniformMaskAndOutputFlags(
  frame: KernelStandardPipelineFrame,
  contactMask?: KernelGraphTextureHandle,
  forwardSsaoMask?: KernelGraphTextureHandle,
): number {
  // Follow actual pass inputs. Route B also uses the contact slot for packed decals.
  // Hosts with fixed fallback shaders must retain the full layout.
  const masks =
    contactMask === undefined &&
    forwardSsaoMask === undefined &&
    frame.forwardScreenRoute !== 'route-b' &&
    frame.getUniformPbrShader !== undefined &&
    frame.getFallbackBiasedShader !== undefined
      ? UNIFORM_NO_SCREEN_MASKS
      : 0;
  const output = frame.uniformSceneColorOnly ? UNIFORM_SCENE_COLOR_ONLY : 0;
  const fog = frame.externalOpaqueFog === true ? UNIFORM_EXTERNAL_OPAQUE_FOG : 0;
  const view = frame.uniformPrefilteredPerspective ? UNIFORM_PREFILTERED_PERSPECTIVE : 0;
  return masks | output | fog | view | uniformViewClipFlags(frame.camera);
}

function uniformLightFlags(lights: KernelStandardPipelineFrame['lights']): number {
  if (hasOnlyPrimaryDirectional(lights)) return UNIFORM_PBR_FLAG_NO_LOCAL | UNIFORM_PRIMARY_ONLY;
  return lights?.every((light) => light.kind === 'directional') ? UNIFORM_PBR_FLAG_NO_LOCAL : 0;
}

export function resolveUniformPbrFeatureFlags(
  frame: KernelStandardPipelineFrame,
  transparent: boolean,
  forwardHzb?: KernelGraphTextureHandle,
  ssrHistoryRead?: KernelGraphTextureHandle,
  contactMask?: KernelGraphTextureHandle,
  forwardSsaoMask?: KernelGraphTextureHandle,
): number {
  const ssr =
    !transparent && forwardHzb !== undefined && ssrHistoryRead !== undefined
      ? UNIFORM_PBR_FLAG_INLINE_SSR
      : 0;
  const planar =
    frame.planarReflectionTextureId !== undefined && frame.planarReflectionTextureId !== 0
      ? UNIFORM_PBR_FLAG_PLANAR_REFLECTION
      : 0;
  const ltc = frame.hasRectAreaLights === true ? UNIFORM_PBR_FLAG_RECT_AREA_LTC : 0;
  const lighting = transparent ? 0 : uniformLightFlags(frame.lights);
  const csm = transparent ? 0 : uniformCascadeFlags(frame.forwardPrimaryCascades);
  const gather =
    frame.forwardPrimaryCascades !== 0 && frame.uniformShadowGatherSampler !== undefined
      ? UNIFORM_GATHER_CSM
      : 0;
  const sun = frame.uniformPerPixelSun ? UNIFORM_PER_PIXEL_SUN : 0;
  const opaqueExtras = transparent
    ? 0
    : resolveOpaqueUniformMaskAndOutputFlags(frame, contactMask, forwardSsaoMask);
  return ssr | planar | ltc | lighting | csm | gather | sun | opaqueExtras;
}

export const MAX_FALLBACK_LIGHTS = 32;
const FALLBACK_LIGHTS_OFFSET = 136;
const FALLBACK_LIGHT_FLOATS = 16;
const PER_PIXEL_SUN_FLAG = 2;
const ENV_CUBE_MODE_OFFSET = 37;
const PREFILTERED_CUBE = 2;

function fallbackLightOffset(row: number): number {
  return FALLBACK_LIGHTS_OFFSET + row * FALLBACK_LIGHT_FLOATS;
}
// view_proj(16) + 7 vec4(28) + cascade_vp[4](64) + cascade_atlas_rect[4](16)
// + cascade_splits(4) + shadow_meta(4) + shadow_params(4)
// + 32 lights(512) + 32 light_channels vec4<u32>(128) + atmo_aerial[7](28)
// + view_mat(16) + cluster_grid(4) + cluster_near_far_log_vp(4) + cluster_tex_meta(4)
// + direct_output_params(4) + ssr_prev_view_proj(16) + ssr_params(4) + ssr_proj_meta(4)
// + shadow_pcss_params(4)
export const FALLBACK_SCENE_ATMO_OFFSET =
  fallbackLightOffset(MAX_FALLBACK_LIGHTS) + MAX_FALLBACK_LIGHTS * 4;
export const FALLBACK_SCENE_CLUSTER_OFFSET = FALLBACK_SCENE_ATMO_OFFSET + 28;
export const FALLBACK_SCENE_DIRECT_OFFSET = FALLBACK_SCENE_CLUSTER_OFFSET + 28;
export const FALLBACK_SCENE_SSR_OFFSET = FALLBACK_SCENE_DIRECT_OFFSET + 4;
export const FALLBACK_SCENE_PCSS_OFFSET = FALLBACK_SCENE_SSR_OFFSET + 24;
export const FALLBACK_SCENE_CLIP_EXT_OFFSET = FALLBACK_SCENE_PCSS_OFFSET + 4;
export const FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET = FALLBACK_SCENE_CLIP_EXT_OFFSET + 20;
export const FALLBACK_SCENE_UBO_FLOATS = FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET + 4;
export const CONTACT_SHADOW_UBO_FLOATS = 40;

const EMPTY_U32 = new Uint32Array(0);
const SPOT_ATLAS_SLOT_SCRATCH = new Int8Array(MAX_FALLBACK_LIGHTS);
const SPOT_LOCAL_SLOT_SCRATCH = new Int8Array(MAX_FALLBACK_LIGHTS);

export function buildAsyncExternalReceipt(
  frameId: number,
  sceneRevision: number,
): FrameSubmitReceipt {
  return {
    queued: true,
    frameId,
    sceneRevision,
    status: 'ready',
    submittedPassCount: 0,
    mergedPassCount: 0,
    submittedDrawCount: 0,
    submittedIndirectCount: 0,
    pendingPipelineCount: 0,
    firstMissingObjectId: 0,
    firstMissingSubmesh: 0,
    poolTextureCount: 0,
    poolAllocations: 0,
    poolReuses: 0,
    resolvedPhysicalCommands: EMPTY_U32,
    submittedBitmap: EMPTY_U32,
  };
}

export function populateFallbackLightingInto(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  dirOut: [number, number, number],
  colorOut: [number, number, number, number],
  ambientOut: [number, number, number, number],
  fog0Out: [number, number, number, number],
  fog1Out: [number, number, number, number],
): void {
  const lights = input.lights;
  let primaryDir = lights[0];
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l !== undefined && l.kind === 'directional') {
      primaryDir = l;
      break;
    }
  }
  if (primaryDir?.direction !== undefined) {
    dirOut[0] = primaryDir.direction[0];
    dirOut[1] = primaryDir.direction[1];
    dirOut[2] = primaryDir.direction[2];
  } else {
    dirOut[0] = -0.5;
    dirOut[1] = -1;
    dirOut[2] = -0.3;
  }
  colorOut[0] = primaryDir?.color[0] ?? 1;
  colorOut[1] = primaryDir?.color[1] ?? 1;
  colorOut[2] = primaryDir?.color[2] ?? 1;
  colorOut[3] = primaryDir?.intensity ?? 2.5;
  const sky = input.skylight;
  ambientOut[0] = sky?.skyColor[0] ?? 0.2;
  ambientOut[1] = sky?.skyColor[1] ?? 0.22;
  ambientOut[2] = sky?.skyColor[2] ?? 0.25;
  ambientOut[3] = sky?.intensity ?? 0.35;
  const fog = input.fog;
  fog0Out[0] = fog?.color[0] ?? 0;
  fog0Out[1] = fog?.color[1] ?? 0;
  fog0Out[2] = fog?.color[2] ?? 0;
  fog0Out[3] = fogModeToCode(fog?.mode);
  fog1Out[0] = fog?.density ?? 0.02;
  fog1Out[1] = fog?.heightFalloff ?? 0;
  fog1Out[2] = fog?.near ?? 10;
  fog1Out[3] = fog?.far ?? 100;
}

export function buildFallbackLightingPayload(input: Omit<KernelStandardFrameInput, 'objects'>): {
  readonly fallbackLightDir: readonly [number, number, number];
  readonly fallbackLightColorIntensity: readonly [number, number, number, number];
  readonly fallbackAmbient: readonly [number, number, number, number];
  readonly fallbackFog0: readonly [number, number, number, number];
  readonly fallbackFog1: readonly [number, number, number, number];
} {
  const primaryDir = input.lights.find((l) => l.kind === 'directional') ?? input.lights[0];
  const sky = input.skylight;
  const fog = input.fog;
  return {
    fallbackLightDir: primaryDir?.direction ?? [-0.5, -1, -0.3],
    fallbackLightColorIntensity: [
      primaryDir?.color[0] ?? 1,
      primaryDir?.color[1] ?? 1,
      primaryDir?.color[2] ?? 1,
      primaryDir?.intensity ?? 2.5,
    ],
    fallbackAmbient: [
      sky?.skyColor[0] ?? 0.2,
      sky?.skyColor[1] ?? 0.22,
      sky?.skyColor[2] ?? 0.25,
      sky?.intensity ?? 0.35,
    ],
    fallbackFog0: [
      fog?.color[0] ?? 0,
      fog?.color[1] ?? 0,
      fog?.color[2] ?? 0,
      fogModeToCode(fog?.mode),
    ],
    fallbackFog1: [fog?.density ?? 0.02, fog?.heightFalloff ?? 0, fog?.near ?? 10, fog?.far ?? 100],
  };
}

function packFallbackAmbient(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  defaultAmbientColor: readonly [number, number, number] | undefined,
): void {
  const sky = input.skylight;
  if (sky !== undefined) {
    out[20] = sky.skyColor[0];
    out[21] = sky.skyColor[1];
    out[22] = sky.skyColor[2];
    out[23] = sky.intensity ?? 0.35;
    const grd = sky.groundColor ?? sky.skyColor;
    out[24] = grd[0];
    out[25] = grd[1];
    out[26] = grd[2];
    return;
  }
  const amb = input.ambientColor ?? defaultAmbientColor;
  if (amb !== undefined) {
    out[20] = amb[0];
    out[21] = amb[1];
    out[22] = amb[2];
    out[23] = 1.0;
    out[24] = amb[0];
    out[25] = amb[1];
    out[26] = amb[2];
    return;
  }
  out[20] = 0.2;
  out[21] = 0.22;
  out[22] = 0.25;
  out[23] = 0.35;
  out[24] = 0.14;
  out[25] = 0.15;
  out[26] = 0.17;
}

type RectLightFallbackExtras = KernelStandardLightInput & {
  readonly twoSided?: boolean | undefined;
  readonly rectTwoSided?: boolean | undefined;
  readonly sourceTextureSlot?: number | undefined;
  readonly rectSourceTextureSlot?: number | undefined;
};

function readRectTwoSidedBit(lt: KernelStandardLightInput): number {
  const extra = lt as RectLightFallbackExtras;
  return extra.twoSided === true || extra.rectTwoSided === true ? 1 : 0;
}

function readRectSourceTextureSlot(lt: KernelStandardLightInput): number {
  const extra = lt as RectLightFallbackExtras;
  const raw = extra.sourceTextureSlot ?? extra.rectSourceTextureSlot ?? 0;
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) >>> 0 : 0;
}

const ZERO_POS3: readonly [number, number, number] = [0, 0, 0];
const DEFAULT_RECT_RIGHT3: readonly [number, number, number] = [1, 0, 0];
const DEFAULT_RECT_UP4: readonly [number, number, number, number] = [0, 1, 0, 0.5];

function packFallbackRectLight(
  out: Float32Array,
  offset: number,
  lt: KernelStandardLightInput,
): void {
  const pos = lt.position ?? ZERO_POS3;
  const dir = lt.direction ?? DEFAULT_RECT_RIGHT3;
  const halfW = lt.range !== undefined && Number.isFinite(lt.range) ? lt.range : 0.5;
  const rh = lt.rectHalfHeight ?? DEFAULT_RECT_UP4;
  const halfH = Number.isFinite(rh[3]) ? rh[3] : 0.5;
  out[offset] = pos[0];
  out[offset + 1] = pos[1];
  out[offset + 2] = pos[2];
  // Rect lights store half-width in `lt.range`; keep attenuation range unbounded (0) on fallback UBO.
  out[offset + 3] = 0;
  // Pack `right * halfW` into direction_intensity.xyz.
  out[offset + 4] = dir[0] * halfW;
  out[offset + 5] = dir[1] * halfW;
  out[offset + 6] = dir[2] * halfW;
  out[offset + 7] = lt.intensity;
  out[offset + 8] = lt.color[0];
  out[offset + 9] = lt.color[1];
  out[offset + 10] = lt.color[2];
  out[offset + 11] = halfH;
  out[offset + 12] = 3; // LIGHT_TYPE_RECT = 3u
  // Pack `up * halfH` into meta_inner_decay.yzw.
  out[offset + 13] = rh[0] * halfH;
  out[offset + 14] = rh[1] * halfH;
  out[offset + 15] = rh[2] * halfH;
}

function packFallbackLightChannelRow(
  out: Float32Array,
  channelsU32: Uint32Array,
  channelsOffset: number,
  index: number,
  lt: KernelStandardLightInput,
  atlasSlot: number | undefined,
  localSlot: number | undefined,
): void {
  const row = channelsOffset + index * 4;
  channelsU32[row] = (lt.lightingChannels ?? 0xffff_ffff) >>> 0;
  if (lt.kind === 'rect') {
    channelsU32[row + 1] = 0;
    channelsU32[row + 2] = readRectTwoSidedBit(lt);
    channelsU32[row + 3] = readRectSourceTextureSlot(lt);
    return;
  }
  channelsU32[row + 1] = atlasSlot !== undefined ? (atlasSlot + 1) >>> 0 : 0;
  channelsU32[row + 2] = localSlot !== undefined ? localSlot >>> 0 : 0;
  channelsU32[row + 3] = 0;
  out[fallbackLightOffset(index) + 15] = atlasSlot !== undefined ? (lt.shadowIntensity ?? 1.0) : 0;
}

const UNIFORM_DIRECTION_ROWS = new Uint32Array(MAX_FALLBACK_LIGHTS);
const UNIFORM_LOCAL_ROWS = new Uint32Array(MAX_FALLBACK_LIGHTS);

function packFallbackLightRows(
  out: Float32Array,
  lights: readonly KernelStandardLightInput[],
  maxLocalLights: number,
  spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[] | undefined,
  outU32?: Uint32Array,
): number {
  const channelsBase = fallbackLightOffset(MAX_FALLBACK_LIGHTS);
  const channelsU32 =
    outU32 ??
    new Uint32Array(out.buffer, out.byteOffset + channelsBase * 4, MAX_FALLBACK_LIGHTS * 4);
  const channelsOffset = outU32 !== undefined ? channelsBase : 0;
  // The uniform table has a fixed row budget. Reserve the primary before
  // admitting locals, even when its scene index is beyond that budget.
  const localLimit = Math.min(MAX_FALLBACK_LIGHTS, Math.max(0, Math.floor(maxLocalLights)));
  const dirCount = Math.min(
    MAX_FALLBACK_LIGHTS,
    partitionForwardLightRows(lights, UNIFORM_DIRECTION_ROWS, UNIFORM_LOCAL_ROWS, localLimit),
  );
  const lightCount = Math.min(MAX_FALLBACK_LIGHTS, lights.length, dirCount + localLimit);
  out[27] = lightCount;
  SPOT_ATLAS_SLOT_SCRATCH.fill(-1, 0, lightCount);
  SPOT_LOCAL_SLOT_SCRATCH.fill(-1, 0, lightCount);
  if (spotShadowSlots !== undefined) {
    for (let s = 0; s < spotShadowSlots.length; s++) {
      const entry = spotShadowSlots[s];
      if (entry === undefined || entry.slot < 0 || entry.slot >= 4) continue;
      if (entry.lightIndex >= 0 && entry.lightIndex < lightCount) {
        SPOT_ATLAS_SLOT_SCRATCH[entry.lightIndex] = entry.slot;
        SPOT_LOCAL_SLOT_SCRATCH[entry.lightIndex] = s;
      }
      // Encode 1-based local `t_shadow_spot` array layer into `cascade_atlas_rect[atlasSlot].w`
      // so `fb_sample_spot_shadow(atlasSlot, ...)` resolves the spot layer identically for both
      // non-clustered (`light_channels`) and clustered (`t_cluster_data`) WebGL2 fallback paths.
      out[108 + entry.slot * 4 + 3] = s + 1;
    }
  }
  // Only the private direct UBO is reordered. Resolve atlas slots in the
  // original scene domain, then move each channel row with its light.
  for (let i = 0; i < lightCount; i++) {
    const source = (
      i < dirCount ? UNIFORM_DIRECTION_ROWS[i] : UNIFORM_LOCAL_ROWS[i - dirCount]
    ) as number;
    const lt = lights[source] as KernelStandardLightInput;
    packFallbackLight(out, fallbackLightOffset(i), lt);
    const atlasSlotRaw = SPOT_ATLAS_SLOT_SCRATCH[source] ?? -1;
    const localSlotRaw = SPOT_LOCAL_SLOT_SCRATCH[source] ?? -1;
    packFallbackLightChannelRow(
      out,
      channelsU32,
      channelsOffset,
      i,
      lt,
      atlasSlotRaw >= 0 ? atlasSlotRaw : undefined,
      localSlotRaw >= 0 ? localSlotRaw : undefined,
    );
  }
  return dirCount;
}

// Cluster textures have their own producer. This is the private uniform row only.
function normalizeUniformDirectional(out: Float32Array, offset: number): void {
  const x = out[offset] ?? 0;
  const y = out[offset + 1] ?? 0;
  const z = out[offset + 2] ?? 0;
  const length = Math.hypot(x, y, z);
  const valid = Number.isFinite(length) && length > 1e-5;
  out[offset] = valid ? x / length : 0;
  out[offset + 1] = valid ? y / length : -1;
  out[offset + 2] = valid ? z / length : 0;
}

function packFallbackLight(out: Float32Array, offset: number, lt: KernelStandardLightInput): void {
  if (lt.kind === 'rect') {
    packFallbackRectLight(out, offset, lt);
    return;
  }
  const kindCode = lt.kind === 'point' ? 1 : lt.kind === 'spot' ? 2 : 0;
  const pos = lt.position;
  const dir = lt.direction;
  out[offset] = pos !== undefined ? pos[0] : 0;
  out[offset + 1] = pos !== undefined ? pos[1] : 0;
  out[offset + 2] = pos !== undefined ? pos[2] : 0;
  out[offset + 3] = lt.range ?? 0;
  out[offset + 4] = dir !== undefined ? dir[0] : 0;
  out[offset + 5] = dir !== undefined ? dir[1] : -1;
  out[offset + 6] = dir !== undefined ? dir[2] : 0;
  if (lt.kind === 'directional') normalizeUniformDirectional(out, offset + 4);
  out[offset + 7] = lt.intensity;
  out[offset + 8] = lt.color[0];
  out[offset + 9] = lt.color[1];
  out[offset + 10] = lt.color[2];
  const outer = lt.outerConeCos ?? 0.7;
  out[offset + 11] = outer;
  out[offset + 12] = kindCode;
  out[offset + 13] = lt.innerConeCos ?? Math.min(1, outer + 0.1);
  out[offset + 14] = lt.decay ?? 2.0;
  out[offset + 15] = 0;
}

export interface FallbackShadowUniformInput {
  readonly hasShadow: boolean;
  readonly shadowVp?: Float32Array | undefined;
  readonly shadowVps?: readonly Float32Array[] | undefined;
  readonly cascadeCount?: number | undefined;
  readonly totalShadowSlots?: number | undefined;
  readonly spotShadowSlots?:
    | readonly { readonly lightIndex: number; readonly slot: number }[]
    | undefined;
  readonly atlasCols?: number | undefined;
  readonly atlasRows?: number | undefined;
  readonly cascadeSplits?: Float32Array | undefined;
  readonly shadowMapSize: number;
  readonly shadowMapHeight?: number | undefined;
  readonly shadowLight?: KernelStandardLightInput | undefined;
  readonly hasContactMask: boolean;
  readonly directTargetOutput?: boolean | undefined;
  readonly preExposure?: number | undefined;
  readonly clusterMeta?: KernelClusterFallbackTextureMeta | undefined;
  readonly directOutputModePlusOne?: number | undefined;
  readonly directOutputEncodeSrgb?: boolean | undefined;
  readonly ssrPrevViewProj?: Float32Array | undefined;
  readonly ssrActive?: boolean | undefined;
  readonly ssrMaxDistance?: number | undefined;
  readonly ssrThickness?: number | undefined;
  readonly ssrMaxRoughness?: number | undefined;
  readonly hasForwardSsaoMask?: boolean | undefined;
  readonly externalOpaqueFog?: boolean | undefined;
  readonly solarTransmittance?: boolean | undefined;
  /** The view already resolved the sun and atmosphere, including underwater suppression. */
  readonly packedView?: KernelViewUniform;
  readonly surfaceMipBias?: number | undefined;
  readonly outputDither?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
}

export function resolveContactShadowLight(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): KernelStandardLightInput | undefined {
  if (input.camera.contactShadows === false) return undefined;
  for (let i = 0; i < input.lights.length; i++) {
    const lt = input.lights[i] as KernelStandardLightInput;
    if (lt.kind !== 'directional') continue;
    const len = lt.contactShadowLength ?? 0;
    return hasPositiveLightRadiance(lt) && Number.isFinite(len) && len > 0 ? lt : undefined;
  }
  return undefined;
}

export function extractCameraNearFarOrtho(
  camera: Omit<KernelStandardFrameInput, 'objects'>['camera'],
): readonly [number, number, boolean] {
  const proj = camera.proj;
  if (proj === undefined || proj.length < 16) {
    const near = camera.near !== undefined && camera.near > 0 ? camera.near : 0.1;
    const far = camera.far !== undefined && camera.far > near ? camera.far : 100;
    return [near, far, camera.projection === 'orthographic'];
  }
  const m10 = proj[10] ?? 0;
  const m11 = proj[11] ?? -1;
  const m14 = proj[14] ?? 0.1;
  const m15 = proj[15] ?? 0;
  const isOrtho = Math.abs(m15 - 1) < 1e-4 && Math.abs(m11) < 1e-4;
  if (
    camera.near !== undefined &&
    camera.near > 0 &&
    camera.far !== undefined &&
    camera.far > camera.near
  ) {
    return [camera.near, camera.far, isOrtho];
  }
  return isOrtho ? extractOrthoNearFar(m10, m14) : extractPerspectiveNearFar(m10, m14);
}

function extractOrthoNearFar(m10: number, m14: number): readonly [number, number, true] {
  if (Math.abs(m10) < 1e-6) return [0.1, 100, true];
  if (m10 > 0) {
    const far = m14 / m10;
    const near = far - 1 / m10;
    return [Math.max(0.001, near), Math.max(near + 0.1, far), true];
  }
  const near = m14 / m10;
  const far = near - 1 / m10;
  return [Math.max(0.001, near), Math.max(near + 0.1, far), true];
}

function extractPerspectiveNearFar(m10: number, m14: number): readonly [number, number, false] {
  if (Math.abs(m10) < 1e-6 || Math.abs(m10 + 1) < 1e-6) return [0.1, 100, false];
  const far = m10 > 0 ? m14 / m10 : m14 / (m10 + 1);
  const near = m10 > 0 ? m14 / (m10 + 1) : m14 / m10;
  const absNear = Math.abs(near);
  return [Math.max(0.001, absNear), Math.max(absNear + 0.1, Math.abs(far)), false];
}

export function packContactShadowUniform(
  out: Float32Array,
  invVpScratch: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  contactLight: KernelStandardLightInput | undefined,
  temporalActive = false,
  temporalFrameIndex = 0,
): void {
  out.fill(0);
  out.set(input.camera.viewProj, 0);
  kernelMat4Invert(input.camera.viewProj, invVpScratch);
  out.set(invVpScratch, 16);
  const dir = contactLight?.direction;
  const dx = dir !== undefined ? dir[0] : 0;
  const dy = dir !== undefined ? dir[1] : -1;
  const dz = dir !== undefined ? dir[2] : 0;
  const len = Math.hypot(dx, dy, dz) || 1;
  out[32] = -dx / len;
  out[33] = -dy / len;
  out[34] = -dz / len;
  out[35] = contactLight?.contactShadowLength ?? 0;
  writeCameraNearFarOrtho(input.camera, out, 36);
  // 0 = disabled; >= 1 = enabled, with (proj_meta.w - 1) carrying temporal IGN frame phase (0 when static).
  out[39] = contactLight !== undefined ? 1.0 + (temporalActive ? temporalFrameIndex & 63 : 0) : 0.0;
}

function packFallbackSceneClipPlanes(
  out: Float32Array,
  camera: KernelStandardFrameInput['camera'],
): void {
  const extraCps = camera.clippingPlanes;
  const cp = camera.clippingPlane ?? extraCps?.[0];
  if (cp !== undefined) {
    out[40] = cp[0];
    out[41] = cp[1];
    out[42] = cp[2];
    out[43] = cp[3];
  }
  const cp1 = camera.clippingPlane1 ?? extraCps?.[1];
  if (cp1 !== undefined) out.set(cp1, FALLBACK_SCENE_CLIP_EXT_OFFSET);
  for (let ci = 1; ci < 5; ci++) {
    const extP = extraCps?.[ci + 1];
    if (extP !== undefined) out.set(extP, FALLBACK_SCENE_CLIP_EXT_OFFSET + ci * 4);
  }
}

export function packFallbackSceneUniform(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  defaultAmbientColor: readonly [number, number, number] | undefined,
  shadow?: FallbackShadowUniformInput,
  outU32?: Uint32Array,
): void {
  out.fill(0);
  out.set(input.camera.viewProj, 0);
  out[16] = input.camera.position[0];
  out[17] = input.camera.position[1];
  out[18] = input.camera.position[2];
  const directUsesExposure =
    shadow?.directTargetOutput === true &&
    shadow?.directOutputModePlusOne !== TONEMAP_SHADER_MODE.none + 1;
  out[19] =
    shadow?.directTargetOutput === true
      ? directUsesExposure
        ? (input.camera.exposure ?? 1.0)
        : 1.0
      : (shadow?.preExposure ?? 1.0);

  packFallbackAmbient(out, input, defaultAmbientColor);

  writeFogUniform(out, 28, input.fog, input.camera.preViewTranslation, input.atmosphereAerial);
  out[ENV_CUBE_MODE_OFFSET] =
    input.envCubeTextureId !== undefined
      ? input.envCubePrefiltered === true
        ? PREFILTERED_CUBE
        : 1
      : 0;
  out[38] = Math.max(0, (input.envCubeMipCount ?? 1) - 1);
  out[39] = Math.max(
    0,
    input.envCubeIntensity !== undefined && Number.isFinite(input.envCubeIntensity)
      ? input.envCubeIntensity
      : (input.skylight?.intensity ?? 1.0),
  );

  packFallbackSceneClipPlanes(out, input.camera);

  packFallbackCascadeAtlasUniform(out, shadow);
  const directions = packFallbackLightRows(
    out,
    input.lights,
    input.maxLocalLights ?? MAX_FALLBACK_LIGHTS,
    shadow?.spotShadowSlots,
    outU32,
  );
  const perPixelSolarRow = packFallbackAtmosphereAndSolarRow(out, input, shadow, directions);

  packFallbackClusterUniform(out, input.camera.view, shadow?.clusterMeta, directions, outU32);
  packFallbackDirectOutputUniform(out, input, shadow);
  packFallbackSsrUniform(out, input.camera, shadow);
  packFallbackShadowPcssParams(out, input, shadow, perPixelSolarRow);
  packFallbackTranslatedWorldOrigin(out, input.camera.preViewTranslation);
}

function packFallbackAtmosphereAndSolarRow(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  shadow: FallbackShadowUniformInput | undefined,
  directions: number,
): number {
  const view = shadow?.packedView;
  if (view) out.set(view.atmosphere, FALLBACK_SCENE_ATMO_OFFSET);
  const sun =
    view?.atmosphereSunIndex ??
    packAtmosphereAerialUniform(
      out,
      FALLBACK_SCENE_ATMO_OFFSET,
      input.waterUnderwater ? undefined : input.atmosphereAerial,
      shadow?.solarTransmittance === false ? undefined : input.lights,
    );
  // The two layouts have independent admission limits. Never address another
  // light when a sun was not admitted to the small uniform table.
  const directRow = sun < 0 ? -1 : UNIFORM_DIRECTION_ROWS.indexOf(sun);
  const admitted = directRow >= 0 && directRow < directions;
  if (admitted)
    applyGroundSunIlluminance(
      out,
      fallbackLightOffset(directRow) + 8,
      out,
      FALLBACK_SCENE_ATMO_OFFSET,
    );
  const solarRow = shadow?.clusterMeta?.active
    ? (shadow.clusterMeta.sunDirectionRow ?? -1)
    : admitted
      ? directRow
      : -1;
  return (out[FALLBACK_SCENE_ATMO_OFFSET + 25] ?? -1) < 0 ? solarRow : -1;
}

function copyMat4Offset(dst: Float32Array, dstOff: number, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[dstOff + i] = src[i] as number;
}

function packFallbackCascadeAtlasMatrices(
  out: Float32Array,
  shadow: FallbackShadowUniformInput,
  dirCascadeCount: number,
  totalSlots: number,
  cols: number,
  rows: number,
): void {
  const invCols = 1 / cols;
  const invRows = 1 / rows;
  for (let c = 0; c < 4; c++) {
    const vp = shadow.shadowVps?.[c] ?? shadow.shadowVp;
    const vpOff = 44 + c * 16;
    if (vp !== undefined && c < totalSlots) {
      copyMat4Offset(out, vpOff, vp);
    } else {
      out[vpOff] = out[vpOff + 5] = out[vpOff + 10] = out[vpOff + 15] = 1;
    }
    const rectOff = 108 + c * 4;
    if (c < dirCascadeCount) {
      // Directional depth layers use xyz for per-cascade scales. Spot layers own w.
      writeCascadeScales(out, vpOff, rectOff);
      continue;
    }
    out[rectOff] = (c % cols) * invCols;
    out[rectOff + 1] = Math.floor(c / cols) * invRows;
    out[rectOff + 2] = invCols;
    out[rectOff + 3] = 0;
  }
}

function packFallbackCascadeAtlasUniform(
  out: Float32Array,
  shadow: FallbackShadowUniformInput | undefined,
): void {
  if (shadow?.hasShadow && (shadow.shadowVps !== undefined || shadow.shadowVp !== undefined)) {
    const dirCascadeCount = Math.max(0, Math.min(4, shadow.cascadeCount ?? 0));
    const totalSlots = Math.max(
      dirCascadeCount,
      Math.min(4, shadow.totalShadowSlots ?? dirCascadeCount),
    );
    packFallbackCascadeAtlasMatrices(
      out,
      shadow,
      dirCascadeCount,
      totalSlots,
      Math.max(1, shadow.atlasCols ?? 1),
      Math.max(1, shadow.atlasRows ?? 1),
    );
    const splits = shadow.cascadeSplits;
    out[124] = splits?.[0] ?? 1000;
    out[125] = splits?.[1] ?? 1000;
    out[126] = splits?.[2] ?? 1000;
    out[127] = splits?.[3] ?? 0;
    out[128] = 1 / Math.max(1, shadow.shadowMapSize);
    out[129] = 1 / Math.max(1, shadow.shadowMapHeight ?? shadow.shadowMapSize);
    const sl = shadow.shadowLight;
    out[130] = sl?.shadowBias ?? 0.00001;
    out[131] = sl?.shadowNormalBias ?? 0;
    out[132] = dirCascadeCount;
    out[133] = sl?.shadowIntensity ?? 1.0;
    out[134] = ((sl?.shadowFilter ?? 0) & 0xf) | (sl?.shadowBiasMode === 'constant' ? 16 : 0);
  } else {
    for (let c = 0; c < 4; c++) {
      const vpOff = 44 + c * 16;
      out[vpOff] = out[vpOff + 5] = out[vpOff + 10] = out[vpOff + 15] = 1;
      out[108 + c * 4 + 2] = 1;
    }
  }
  out[135] = shadow?.hasContactMask === true ? 1.0 : 0.0;
}

function packFallbackClusterUniform(
  out: Float32Array,
  vm: Float32Array | undefined,
  cm: FallbackShadowUniformInput['clusterMeta'],
  directDirections: number,
  outU32?: Uint32Array,
): void {
  if (vm !== undefined && vm.length >= 16) {
    copyMat4Offset(out, FALLBACK_SCENE_CLUSTER_OFFSET, vm);
  } else {
    out[FALLBACK_SCENE_CLUSTER_OFFSET] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 5] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 10] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 15] = 1;
  }
  const base = FALLBACK_SCENE_CLUSTER_OFFSET + 16;
  const clusterU32 = outU32 ?? new Uint32Array(out.buffer, out.byteOffset + base * 4, 12);
  const off = outU32 !== undefined ? base : 0;
  if (!cm?.active) {
    clusterU32[off + 3] = directDirections;
    return;
  }
  clusterU32[off + 0] = cm.gridX >>> 0;
  clusterU32[off + 1] = cm.gridY >>> 0;
  clusterU32[off + 2] = cm.gridZ >>> 0;
  clusterU32[off + 3] = cm.dirCount >>> 0;
  out[FALLBACK_SCENE_CLUSTER_OFFSET + 20] = cm.near;
  out[FALLBACK_SCENE_CLUSTER_OFFSET + 21] = cm.far;
  out[FALLBACK_SCENE_CLUSTER_OFFSET + 22] = cm.logFarOverNear;
  out[FALLBACK_SCENE_CLUSTER_OFFSET + 23] = cm.viewportWidth;
  clusterU32[off + 8] = cm.gridWordOffset >>> 0;
  clusterU32[off + 9] = cm.indexWordOffset >>> 0;
  clusterU32[off + 10] = cm.dirWordOffset >>> 0;
  out[FALLBACK_SCENE_CLUSTER_OFFSET + 27] = cm.viewportHeight;
}

function hasExplicitCameraNearFar(
  camera: Omit<KernelStandardFrameInput, 'objects'>['camera'],
): boolean {
  return (
    camera.near !== undefined &&
    camera.near > 0 &&
    camera.far !== undefined &&
    camera.far > camera.near
  );
}

function writeOrthoNearFarFromProj(
  m10: number,
  m14: number,
  out: Float32Array,
  offset: number,
): void {
  if (Math.abs(m10) < 1e-6) {
    out[offset] = 0.1;
    out[offset + 1] = 100;
  } else {
    const base = m14 / m10;
    const other = base - 1 / m10;
    const near = m10 > 0 ? other : base;
    const far = m10 > 0 ? base : other;
    const safeNear = Math.max(0.001, near);
    out[offset] = safeNear;
    out[offset + 1] = Math.max(safeNear + 0.1, far);
  }
  out[offset + 2] = 1.0;
}

function writeCameraNearFarOrtho(
  camera: Omit<KernelStandardFrameInput, 'objects'>['camera'],
  out: Float32Array,
  offset: number,
): void {
  const proj = camera.proj;
  if (proj === undefined || proj.length < 16) {
    const near = camera.near !== undefined && camera.near > 0 ? camera.near : 0.1;
    out[offset] = near;
    out[offset + 1] = camera.far !== undefined && camera.far > near ? camera.far : 100;
    out[offset + 2] = camera.projection === 'orthographic' ? 1.0 : 0.0;
    return;
  }
  const m10 = proj[10] ?? 0;
  const m11 = proj[11] ?? -1;
  const m14 = proj[14] ?? 0.1;
  const m15 = proj[15] ?? 0;
  const isOrtho = Math.abs(m15 - 1) < 1e-4 && Math.abs(m11) < 1e-4;
  if (hasExplicitCameraNearFar(camera)) {
    out[offset] = camera.near as number;
    out[offset + 1] = camera.far as number;
    out[offset + 2] = isOrtho ? 1.0 : 0.0;
    return;
  }
  if (isOrtho) {
    writeOrthoNearFarFromProj(m10, m14, out, offset);
    return;
  }
  if (Math.abs(m10) < 1e-6 || Math.abs(m10 + 1) < 1e-6) {
    out[offset] = 0.1;
    out[offset + 1] = 100;
  } else {
    const far = m10 > 0 ? m14 / m10 : m14 / (m10 + 1);
    const near = m10 > 0 ? m14 / (m10 + 1) : m14 / m10;
    const absNear = Math.max(0.001, Math.abs(near));
    out[offset] = absNear;
    out[offset + 1] = Math.max(absNear + 0.1, Math.abs(far));
  }
  out[offset + 2] = 0.0;
}

function packFallbackSsrUniform(
  out: Float32Array,
  camera: Omit<KernelStandardFrameInput, 'objects'>['camera'],
  shadow: FallbackShadowUniformInput | undefined,
): void {
  const ssrOff = FALLBACK_SCENE_SSR_OFFSET;
  const prevVp =
    shadow?.ssrPrevViewProj !== undefined && shadow.ssrPrevViewProj.length >= 16
      ? shadow.ssrPrevViewProj
      : camera.viewProj;
  copyMat4Offset(out, ssrOff, prevVp);
  out[ssrOff + 16] = shadow?.ssrActive === true ? 1.0 : 0.0;
  out[ssrOff + 17] = shadow?.ssrMaxDistance ?? 12.0;
  out[ssrOff + 18] = shadow?.ssrThickness ?? 0.2;
  out[ssrOff + 19] = shadow?.ssrMaxRoughness ?? 0.65;
  writeCameraNearFarOrtho(camera, out, ssrOff + 20);
  out[ssrOff + 23] = shadow?.hasForwardSsaoMask === true ? 1.0 : 0.0;
}

function packFallbackTranslatedWorldOrigin(
  out: Float32Array,
  pvt: readonly [number, number, number] | undefined,
): void {
  if (pvt === undefined) return;
  out[FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET] = pvt[0];
  out[FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET + 1] = pvt[1];
  out[FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET + 2] = pvt[2];
  out[FALLBACK_SCENE_TRANSLATED_WORLD_OFFSET + 3] = 1.0;
}

function packFallbackDirectOutputUniform(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  shadow: FallbackShadowUniformInput | undefined,
): void {
  const modePlusOne = shadow?.directOutputModePlusOne ?? 0;
  packDirectOutputUniform(out, FALLBACK_SCENE_DIRECT_OFFSET, {
    enabled: modePlusOne > 0,
    tonemapCode: modePlusOne > 0 ? modePlusOne - 1 : 0,
    encodeSrgb: shadow?.directOutputEncodeSrgb === true,
    whitePoint: input.camera.whitePoint,
    outputColorSpace: input.camera.outputColorSpace,
    outputDither: shadow?.outputDither ?? input.outputDither ?? input.camera.outputDither ?? true,
    premultipliedAlpha:
      shadow?.premultipliedAlpha ??
      input.premultipliedAlpha ??
      input.camera.premultipliedAlpha ??
      false,
    honorMaterialToneMapped: input.camera.honorMaterialToneMapped === true,
  });
}

/** Read the exact VP and environment mode uploaded to the uniform receiver. */
export function fallbackUsesPrefilteredPerspective(scene: Float32Array): boolean {
  if (scene[ENV_CUBE_MODE_OFFSET] !== PREFILTERED_CUBE) return false;
  const x = scene[3] ?? 0;
  const y = scene[7] ?? 0;
  const z = scene[11] ?? 0;
  const w2 = x * x + y * y + z * z;
  // Keep the shader's general path near its 1e-8 orthographic threshold.
  return Number.isFinite(w2) && w2 > 2e-8;
}

/** The source variant and directional ordinal come from the same packed view. */
export function fallbackUsesPerPixelSun(scene: Float32Array): boolean {
  return ((scene[FALLBACK_SCENE_PCSS_OFFSET + 2] ?? 0) & PER_PIXEL_SUN_FLAG) !== 0;
}

function packFallbackShadowPcssParams(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  shadow: FallbackShadowUniformInput | undefined,
  solarRow: number,
): void {
  const pcssLight = shadow?.shadowLight;
  const pcssOff = FALLBACK_SCENE_PCSS_OFFSET;
  const pcssAngRad =
    pcssLight?.shadowAngularRadius !== undefined &&
    Number.isFinite(pcssLight.shadowAngularRadius) &&
    pcssLight.shadowAngularRadius > 0
      ? pcssLight.shadowAngularRadius
      : 0.00872665;
  const pcssMaxPenumbra =
    pcssLight?.shadowMaxPenumbraTexels !== undefined &&
    Number.isFinite(pcssLight.shadowMaxPenumbraTexels) &&
    pcssLight.shadowMaxPenumbraTexels > 0
      ? pcssLight.shadowMaxPenumbraTexels
      : 4.0;
  const extOpaqueFog = shadow?.externalOpaqueFog === true;
  const solarTrans = solarRow >= 0;
  const extraFlags =
    (extOpaqueFog ? 1 : 0) | (solarTrans ? PER_PIXEL_SUN_FLAG | (solarRow << 2) : 0);
  const rawMipBias = shadow?.surfaceMipBias ?? input.surfaceMipBias ?? input.camera.surfaceMipBias;
  const mipBias = materialMipBias(rawMipBias);
  out[pcssOff] =
    shadow !== undefined && ((pcssLight?.shadowFilter ?? 0) & 0xf) === MOBILE_PCF3
      ? mobileCsmInvTransition(out, 44, shadow.shadowMapSize / Math.max(1, shadow.atlasCols ?? 1))
      : Math.tan(pcssAngRad);
  out[pcssOff + 1] = pcssMaxPenumbra;
  out[pcssOff + 2] = extraFlags;
  out[pcssOff + 3] = mipBias;
  if (extOpaqueFog || solarTrans) {
    const curFlags = Math.round(Math.max(out[134] ?? 0, 0));
    out[134] =
      curFlags |
      (extOpaqueFog ? KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG : 0) |
      (solarTrans ? KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE : 0);
  }
}

export interface FallbackMeshRecordLike {
  readonly uniformUvStream?:
    | import('./kernel-interfaces.js').KernelMeshVertexStreamDesc
    | undefined;
  readonly meshId: MeshId;
  readonly skinned: boolean;
  readonly singleJointMax?: number | undefined;
  readonly vertexStrideBytes?: number | undefined;
  readonly hasExternalVb?: boolean | undefined;
  readonly isUint32Index: boolean;
  readonly submeshes: readonly {
    readonly firstIndex: number;
    readonly indexCount: number;
    readonly baseVertex: number;
    readonly firstVertex: number;
    readonly vertexCount: number;
  }[];
}

export interface FallbackMaterialRecordLike {
  readonly uniformLayers?: KernelUniformFallbackDraw['uniformLayers'];
  readonly uniformStandardOnly?: boolean | undefined;
  readonly standardParent?:
    | import('./standard-renderer-resources.js').StandardMaterialParent
    | undefined;
  readonly input: KernelStandardMaterialInput;
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly unlit: boolean;
  readonly baseColor: readonly [number, number, number, number];
  readonly emissive: readonly [number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly baseColorTexId: TextureId | undefined;
  readonly normalTexId?: TextureId | undefined;
  readonly metallicRoughnessTexId?: TextureId | undefined;
  readonly emissiveTexId?: TextureId | undefined;
  readonly occlusionTexId?: TextureId | undefined;
  readonly samplerId?: SamplerId | undefined;
  readonly params?: Float32Array | undefined;
  readonly customBindingTexIds?: readonly (TextureId | undefined)[] | undefined;
  readonly uniformFallbackSurface?:
    | import('./types.js').KernelUniformFallbackSurfaceSpec
    | undefined;
}

function isFallbackClipCapCandidate(mat: FallbackMaterialRecordLike): boolean {
  return (
    !mat.transparent &&
    !mat.masked &&
    mat.input.cullMode !== 'none' &&
    mat.input.doubleSided !== true
  );
}

interface UniformSkinPalette {
  readonly matrices: Float32Array;
  readonly linearJointCount?: number | undefined;
}

/** The incremental and batch lanes resolve exactly one draw per visible submesh.
 * Keep the snapshot independent of subsequent updates, including optional slots. */
export function resolveUniformFallbackDraw(
  obj: KernelStandardRenderObjectInput,
  mesh: FallbackMeshRecordLike | undefined,
  mat: FallbackMaterialRecordLike | undefined,
  clipCaps: boolean,
  skinPalettes?: ReadonlyMap<KernelResourceKey, UniformSkinPalette>,
  skinKey = obj.skinKey,
): KernelUniformFallbackDraw | undefined {
  if (obj.visible === false || mesh === undefined || mat === undefined) return undefined;
  const sub = mesh.submeshes[obj.submeshIndex ?? 0] ?? mesh.submeshes[0];
  if (sub === undefined) return undefined;
  const palette = mesh.skinned && skinKey !== undefined ? skinPalettes?.get(skinKey) : undefined;
  return buildUniformFallbackDraw(obj, mesh, mat, sub, clipCaps, palette);
}

function enabledFlag(value: boolean | undefined): true | undefined {
  return value === true ? true : undefined;
}

function fallbackBumpMap(mi: KernelStandardMaterialInput): true | undefined {
  return enabledFlag(
    mi.hasBumpMap === true ||
      (mi.normalTextureKey === undefined && mi.bumpTextureKey !== undefined),
  );
}

function buildUniformFallbackDraw(
  obj: KernelStandardRenderObjectInput,
  mesh: FallbackMeshRecordLike,
  mat: FallbackMaterialRecordLike,
  sub: FallbackMeshRecordLike['submeshes'][number],
  clipCaps: boolean,
  palette: UniformSkinPalette | undefined,
): KernelUniformFallbackDraw {
  const mi = mat.input;
  const capCandidate = clipCaps && isFallbackClipCapCandidate(mat);
  const surface = mat.uniformFallbackSurface;
  return {
    layerMask: obj.layerMask,
    lightingChannels: obj.lightingChannels,
    entityOrder:
      obj.renderOrder !== undefined
        ? Math.max(0, Math.min(65535, Math.trunc(obj.renderOrder)))
        : obj.entityId & 0xffff,
    meshId: mesh.meshId,
    uniformUvStream: surface?.meshUvChannels?.length ? mesh.uniformUvStream : undefined,
    indexCount: sub.indexCount,
    vertexCount: sub.vertexCount,
    isUint32Index: mesh.isUint32Index,
    firstIndex: sub.firstIndex,
    baseVertex: sub.baseVertex,
    firstVertex: sub.firstVertex,
    transparent: mat.transparent,
    additive: mi.additive === true,
    blendMode: mi.blendMode,
    premultipliedAlpha: enabledFlag(mi.premultipliedAlpha),
    mirroredFrontFace: enabledFlag(mi.mirroredFrontFace),
    flatShading: enabledFlag(mi.flatShading),
    specularAa: mi.specularAa === false ? false : undefined,
    mobileBrdf: enabledFlag(usesMobileBrdf(mi)),
    masked: mat.masked,
    alphaCutoff: mi.alphaCutoff,
    alphaHash: enabledFlag(mi.alphaHash),
    hasBumpMap: fallbackBumpMap(mi),
    bumpScale: mi.bumpScale,
    clearcoat: mi.clearcoat,
    clearcoatRoughness: mi.clearcoatRoughness,
    sheen: mi.sheen,
    sheenColor: mi.sheenColor,
    sheenRoughness: mi.sheenRoughness,
    ior: mi.ior,
    iridescence: mi.iridescence,
    iridescenceIor: mi.iridescenceIor,
    iridescenceThicknessMin: mi.iridescenceThicknessMin,
    iridescenceThicknessMax: mi.iridescenceThicknessMax,
    anisotropy: mi.anisotropy ?? mi.anisotropyStrength,
    anisotropyRotation: mi.anisotropyRotation,
    clippingPlane: mi.clippingPlanes?.[0],
    doubleSided: mi.doubleSided === true || capCandidate,
    cullMode: capCandidate ? 'none' : mi.cullMode,
    depthWrite: mi.depthWrite,
    depthTest: mi.depthTest,
    depthCompare: mi.depthCompare,
    depthBias: mi.depthBias,
    depthBiasSlopeScale: mi.depthBiasSlopeScale,
    depthBiasClamp: mi.depthBiasClamp,
    hasAlphaTexture: mi.hasAlphaTexture,
    alphaTextureChannel: mi.alphaTextureChannel,
    unlit: mat.unlit,
    fog: mi.fog,
    toneMapped: mi.toneMapped,
    vertexColors: mi.vertexColors === true,
    flipYBaseColor: mi.flipYBaseColor === true,
    primitiveTopology: mi.primitiveTopology,
    baseColor: mat.baseColor,
    emissive: mat.emissive,
    roughness: mat.roughness,
    metallic: mat.metallic,
    normalScale: mi.normalScale,
    normalScaleY: mi.normalScaleY,
    specularIntensity: mi.specularIntensity,
    occlusionStrength: mi.occlusionStrength,
    envMapIntensity: mi.envMapIntensity,
    uvTransform: mi.uvTransform,
    standardLayout: mat.standardParent?.layout,
    uniformStandardOnly: mat.uniformStandardOnly,
    uniformLayers: mat.uniformLayers,
    baseColorTexId: mat.baseColorTexId,
    normalTexId: mat.normalTexId,
    metallicRoughnessTexId: mat.metallicRoughnessTexId,
    emissiveTexId: mat.emissiveTexId,
    occlusionTexId: mat.occlusionTexId,
    samplerId: mat.samplerId,
    customSurface: surface,
    customParams: surface === undefined ? undefined : mat.params,
    customBindingTexIds: surface === undefined ? undefined : mat.customBindingTexIds,
    tint: obj.tint,
    worldMatrix: obj.worldMatrix,
    castShadow:
      obj.castShadow !== false &&
      (mi.primitiveTopology === undefined || mi.primitiveTopology === 'triangle-list'),
    receiveShadow: obj.receiveShadow !== false,
    skinned: enabledFlag(mesh.skinned),
    skinMesh: mesh.skinned ? mesh : undefined,
    skinJoints: palette?.matrices,
    skinPalette: palette,
    skinInLocalSpace: enabledFlag(obj.skinInLocalSpace || obj.skinAffinePoint),
  };
}

export function collectUniformFallbackDraws(
  objects: readonly KernelStandardRenderObjectInput[],
  meshes: ReadonlyMap<KernelResourceKey, FallbackMeshRecordLike>,
  materials: ReadonlyMap<KernelResourceKey, FallbackMaterialRecordLike>,
  clipCaps = false,
  skinPalettes?: ReadonlyMap<KernelResourceKey, UniformSkinPalette>,
): {
  readonly hasTransparent: boolean;
  readonly skinnedCount: number;
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
} {
  let hasTransparent = false;
  let skinnedCount = 0;
  const fallbackDraws: KernelUniformFallbackDraw[] = [];
  for (const obj of objects) {
    if (obj.visible === false) continue;
    const mesh = meshes.get(obj.meshKey);
    const mat = materials.get(obj.materialKey);
    if (mesh === undefined || mat === undefined) continue;
    if (mat.transparent) hasTransparent = true;
    const draw = resolveUniformFallbackDraw(obj, mesh, mat, clipCaps, skinPalettes);
    if (draw === undefined) continue;
    if (draw.skinPalette !== undefined) skinnedCount += 1;
    fallbackDraws.push(draw);
  }
  return { hasTransparent, skinnedCount, fallbackDraws };
}

/** Authoritative WebGL2 `SkinUniformTask` UBO layout (`255 * 64 + 16 = 16,336 B <= 16 KiB`). */
export const SKIN_UNIFORM_TASK_MAX_JOINTS = 255;
export const SKIN_UNIFORM_TASK_BYTE_LENGTH = SKIN_UNIFORM_TASK_MAX_JOINTS * 64 + 16;
export const FALLBACK_EMPTY_SKIN_UNIFORM_BYTES = new Uint8Array(SKIN_UNIFORM_TASK_BYTE_LENGTH);

export function resolveFallbackPbrVariantKind(
  draw: KernelUniformFallbackDraw,
  routeBActive: boolean,
  independentDepth: boolean,
): UniformPbrVariantKind {
  if (draw.primitiveTopology === 'line-list') return 'line-list';
  if (draw.primitiveTopology === 'line-strip') return 'line-strip';
  if (draw.primitiveTopology === 'point-list') return 'points';
  if (!draw.transparent && routeBActive) {
    return draw.skinned === true ? 'forward-screen-skinned' : 'forward-screen';
  }
  if (!draw.skinned) return 'opaque';
  const mesh = draw.skinMesh;
  const count = draw.skinPalette?.linearJointCount ?? 0;
  if (
    independentDepth &&
    !draw.transparent &&
    mesh?.singleJointMax !== undefined &&
    !mesh.hasExternalVb &&
    mesh.singleJointMax < count &&
    count <= SKIN_UNIFORM_TASK_MAX_JOINTS
  ) {
    return 'opaque-single-matrix';
  }
  return 'opaque-skinned';
}

export function packSkinUniformTaskBytes(
  outBytes: Uint8Array,
  skinJoints: Float32Array | undefined,
  skinInLocalSpace = false,
  outF32?: Float32Array,
  outU32?: Uint32Array,
): Uint8Array {
  const jointFloats =
    skinJoints === undefined
      ? 0
      : Math.min(skinJoints.length & ~15, SKIN_UNIFORM_TASK_MAX_JOINTS * 16);
  const jointCount = jointFloats >> 4;
  if (jointCount <= 0 || skinJoints === undefined) {
    return FALLBACK_EMPTY_SKIN_UNIFORM_BYTES;
  }
  const f32 =
    outF32 ??
    new Float32Array(outBytes.buffer, outBytes.byteOffset, SKIN_UNIFORM_TASK_MAX_JOINTS * 16);
  if (jointFloats === skinJoints.length) {
    f32.set(skinJoints, 0);
  } else {
    for (let i = 0; i < jointFloats; i++) {
      f32[i] = skinJoints[i] as number;
    }
  }
  if (jointFloats < f32.length) {
    f32.fill(0, jointFloats);
  }
  const u32 =
    outU32 ??
    new Uint32Array(outBytes.buffer, outBytes.byteOffset + SKIN_UNIFORM_TASK_MAX_JOINTS * 64, 4);
  u32[0] = jointCount >>> 0;
  u32[1] = skinInLocalSpace ? 1 : 0;
  u32[2] = 0;
  u32[3] = 0;
  return outBytes;
}
