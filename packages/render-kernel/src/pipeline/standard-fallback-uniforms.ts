import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type { FrameSubmitReceipt } from '../contract.js';
import type { MeshId, SamplerId, TextureId } from '../handles.js';
import type { KernelClusterFallbackTextureMeta } from './cluster-lighting.js';
import { kernelMat4Invert } from './math.js';
import { fogModeToCode } from './shared-shaders.js';
import { packAtmosphereAerialUniform } from './standard-renderer-helpers.js';
import type {
  KernelResourceKey,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardRenderObjectInput,
  KernelUniformFallbackDraw,
} from './types.js';

export const MAX_FALLBACK_LIGHTS = 32;
// view_proj(16) + 7 vec4(28) + cascade_vp[4](64) + cascade_atlas_rect[4](16)
// + cascade_splits(4) + shadow_meta(4) + shadow_params(4)
// + 32 lights(512) + 32 light_channels vec4<u32>(128) + atmo_aerial[7](28)
// + view_mat(16) + cluster_grid(4) + cluster_near_far_log_vp(4) + cluster_tex_meta(4)
// + direct_output_params(4) + ssr_prev_view_proj(16) + ssr_params(4) + ssr_proj_meta(4)
// + shadow_pcss_params(4)
export const FALLBACK_SCENE_ATMO_OFFSET = 136 + MAX_FALLBACK_LIGHTS * 20;
export const FALLBACK_SCENE_CLUSTER_OFFSET = FALLBACK_SCENE_ATMO_OFFSET + 28;
export const FALLBACK_SCENE_DIRECT_OFFSET = FALLBACK_SCENE_CLUSTER_OFFSET + 28;
export const FALLBACK_SCENE_SSR_OFFSET = FALLBACK_SCENE_DIRECT_OFFSET + 4;
export const FALLBACK_SCENE_PCSS_OFFSET = FALLBACK_SCENE_SSR_OFFSET + 24;
export const FALLBACK_SCENE_UBO_FLOATS = FALLBACK_SCENE_PCSS_OFFSET + 4;
export const CONTACT_SHADOW_UBO_FLOATS = 40;

const EMPTY_U32 = new Uint32Array(0);

export function buildAsyncExternalReceipt(
  frameId: number,
  sceneRevision: number,
): FrameSubmitReceipt {
  return {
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

function packFallbackFog(out: Float32Array, fog: KernelStandardFrameInput['fog']): void {
  out[28] = fog?.color[0] ?? 0;
  out[29] = fog?.color[1] ?? 0;
  out[30] = fog?.color[2] ?? 0;
  out[31] = fogModeToCode(fog?.mode);
  out[32] = fog?.density ?? 0.02;
  out[33] = fog?.heightFalloff ?? 0;
  out[34] = fog?.near ?? 10;
  out[35] = fog?.far ?? 100;
  out[36] = fog?.maxOpacity ?? 1.0;
  out[37] = 0;
  out[38] = 0;
  out[39] = 0;
}

function packFallbackLight(out: Float32Array, offset: number, lt: KernelStandardLightInput): void {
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
  readonly clusterMeta?: KernelClusterFallbackTextureMeta | undefined;
  readonly directOutputModePlusOne?: number | undefined;
  readonly directOutputEncodeSrgb?: boolean | undefined;
  readonly ssrPrevViewProj?: Float32Array | undefined;
  readonly ssrActive?: boolean | undefined;
  readonly ssrMaxDistance?: number | undefined;
  readonly ssrThickness?: number | undefined;
  readonly ssrMaxRoughness?: number | undefined;
  readonly hasForwardSsaoMask?: boolean | undefined;
}

export function resolveContactShadowLight(
  input: Omit<KernelStandardFrameInput, 'objects'>,
): KernelStandardLightInput | undefined {
  if (input.camera.contactShadows === false) return undefined;
  for (let i = 0; i < input.lights.length; i++) {
    const lt = input.lights[i] as KernelStandardLightInput;
    if (lt.kind !== 'directional') continue;
    const len = lt.contactShadowLength ?? 0;
    return Number.isFinite(len) && len > 0 ? lt : undefined;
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
  if (isOrtho) {
    if (Math.abs(m10) < 1e-6) return [0.1, 100, true];
    // Reverse-Z ortho: m10 = 1 / (far - near) > 0, m14 = far / (far - near).
    if (m10 > 0) {
      const far = m14 / m10;
      const near = far - 1 / m10;
      return [Math.max(0.001, near), Math.max(near + 0.1, far), true];
    }
    const near = m14 / m10;
    const far = near - 1 / m10;
    return [Math.max(0.001, near), Math.max(near + 0.1, far), true];
  }
  if (Math.abs(m10) < 1e-6 || Math.abs(m10 + 1) < 1e-6) return [0.1, 100, false];
  // Reverse-Z perspective: m10 = near / (far - near) > 0, m14 = near * far / (far - near) > 0.
  if (m10 > 0) {
    const far = m14 / m10;
    const near = m14 / (m10 + 1);
    return [Math.max(0.001, Math.abs(near)), Math.max(Math.abs(near) + 0.1, Math.abs(far)), false];
  }
  const near = m14 / m10;
  const far = m14 / (m10 + 1);
  return [Math.max(0.001, Math.abs(near)), Math.max(Math.abs(near) + 0.1, Math.abs(far)), false];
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
  const dir = contactLight?.direction ?? [0, -1, 0];
  const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  out[32] = -dir[0] / len;
  out[33] = -dir[1] / len;
  out[34] = -dir[2] / len;
  out[35] = contactLight?.contactShadowLength ?? 0;
  const [near, far, isOrtho] = extractCameraNearFarOrtho(input.camera);
  out[36] = near;
  out[37] = far;
  out[38] = isOrtho ? 1.0 : 0.0;
  // 0 = disabled; >= 1 = enabled, with (proj_meta.w - 1) carrying temporal IGN frame phase (0 when static).
  out[39] = contactLight !== undefined ? 1.0 + (temporalActive ? temporalFrameIndex & 63 : 0) : 0.0;
}

export function packFallbackSceneUniform(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  defaultAmbientColor: readonly [number, number, number] | undefined,
  shadow?: FallbackShadowUniformInput,
): void {
  out.fill(0);
  out.set(input.camera.viewProj, 0);
  out[16] = input.camera.position[0];
  out[17] = input.camera.position[1];
  out[18] = input.camera.position[2];
  const directUsesExposure =
    shadow?.directTargetOutput === true &&
    shadow?.directOutputModePlusOne !== TONEMAP_SHADER_MODE.none + 1;
  out[19] = directUsesExposure ? (input.camera.exposure ?? 1.0) : 1.0;

  packFallbackAmbient(out, input, defaultAmbientColor);

  const lightCount = Math.min(input.lights.length, MAX_FALLBACK_LIGHTS);
  out[27] = lightCount;
  packFallbackFog(out, input.fog);
  out[37] =
    input.envCubeTextureId !== undefined ? (input.envCubePrefiltered === true ? 2.0 : 1.0) : 0.0;
  out[38] = Math.max(0, (input.envCubeMipCount ?? 1) - 1);
  out[39] =
    input.envCubeIntensity !== undefined && Number.isFinite(input.envCubeIntensity)
      ? input.envCubeIntensity
      : (input.skylight?.intensity ?? 1.0);

  const cp = input.camera.clippingPlane;
  if (cp !== undefined) {
    out[40] = cp[0];
    out[41] = cp[1];
    out[42] = cp[2];
    out[43] = cp[3];
  }

  if (shadow?.hasShadow && (shadow.shadowVps !== undefined || shadow.shadowVp !== undefined)) {
    const dirCascadeCount = Math.max(0, Math.min(4, shadow.cascadeCount ?? 0));
    const totalSlots = Math.max(
      dirCascadeCount,
      Math.min(4, shadow.totalShadowSlots ?? dirCascadeCount),
    );
    const cols = Math.max(1, shadow.atlasCols ?? 1);
    const rows = Math.max(1, shadow.atlasRows ?? 1);
    const invCols = 1 / cols;
    const invRows = 1 / rows;
    for (let c = 0; c < 4; c++) {
      const vp = shadow.shadowVps?.[c] ?? shadow.shadowVp;
      const vpOff = 44 + c * 16;
      if (vp !== undefined && c < totalSlots) {
        out.set(vp.subarray(0, 16), vpOff);
      } else {
        out[vpOff] = 1;
        out[vpOff + 5] = 1;
        out[vpOff + 10] = 1;
        out[vpOff + 15] = 1;
      }
      const rectOff = 108 + c * 4;
      out[rectOff] = (c % cols) * invCols;
      out[rectOff + 1] = Math.floor(c / cols) * invRows;
      out[rectOff + 2] = invCols;
      out[rectOff + 3] = invRows;
    }
    if (shadow.cascadeSplits !== undefined) {
      out[124] = shadow.cascadeSplits[0] ?? 1000;
      out[125] = shadow.cascadeSplits[1] ?? 1000;
      out[126] = shadow.cascadeSplits[2] ?? 1000;
      out[127] = shadow.cascadeSplits[3] ?? 0;
    } else {
      out[124] = 1000;
      out[125] = 1000;
      out[126] = 1000;
      out[127] = 0;
    }
    const invW = 1 / Math.max(1, shadow.shadowMapSize);
    const invH = 1 / Math.max(1, shadow.shadowMapHeight ?? shadow.shadowMapSize);
    out[128] = invW;
    out[129] = invH;
    out[130] = shadow.shadowLight?.shadowBias ?? 0.00001;
    out[131] = shadow.shadowLight?.shadowNormalBias ?? 0;
    out[132] = dirCascadeCount;
    out[133] = shadow.shadowLight?.shadowIntensity ?? 1.0;
    const filterFlags =
      ((shadow.shadowLight?.shadowFilter ?? 0) & 0xf) |
      (shadow.shadowLight?.shadowBiasMode === 'constant' ? 16 : 0);
    out[134] = filterFlags;
  } else {
    for (let c = 0; c < 4; c++) {
      const vpOff = 44 + c * 16;
      out[vpOff] = 1;
      out[vpOff + 5] = 1;
      out[vpOff + 10] = 1;
      out[vpOff + 15] = 1;
      const rectOff = 108 + c * 4;
      out[rectOff + 2] = 1;
      out[rectOff + 3] = 1;
    }
  }
  out[135] = shadow?.hasContactMask === true ? 1.0 : 0.0;

  const channelsU32 = new Uint32Array(
    out.buffer,
    out.byteOffset + (136 + MAX_FALLBACK_LIGHTS * 16) * 4,
    MAX_FALLBACK_LIGHTS * 4,
  );
  const spotSlotByLight = new Map<number, number>();
  if (shadow?.spotShadowSlots !== undefined) {
    for (const entry of shadow.spotShadowSlots) {
      if (entry.slot >= 0 && entry.slot < 4) {
        spotSlotByLight.set(entry.lightIndex, entry.slot);
      }
    }
  }
  for (let i = 0; i < lightCount; i++) {
    const lt = input.lights[i] as KernelStandardLightInput;
    packFallbackLight(out, 136 + i * 16, lt);
    channelsU32[i * 4] =
      lt.lightingChannels === undefined ? 0xffff_ffff : lt.lightingChannels >>> 0;
    const spotSlot = spotSlotByLight.get(i);
    channelsU32[i * 4 + 1] = spotSlot !== undefined ? (spotSlot + 1) >>> 0 : 0;
    out[136 + i * 16 + 15] = spotSlot !== undefined ? (lt.shadowIntensity ?? 1.0) : 0;
  }
  packAtmosphereAerialUniform(out, FALLBACK_SCENE_ATMO_OFFSET, input.atmosphereAerial);
  const vm = input.camera.view;
  if (vm !== undefined && vm.length >= 16) {
    out.set(vm.subarray(0, 16), FALLBACK_SCENE_CLUSTER_OFFSET);
  } else {
    out[FALLBACK_SCENE_CLUSTER_OFFSET] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 5] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 10] = 1;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 15] = 1;
  }
  const cm = shadow?.clusterMeta;
  if (cm?.active) {
    const clusterU32 = new Uint32Array(
      out.buffer,
      out.byteOffset + (FALLBACK_SCENE_CLUSTER_OFFSET + 16) * 4,
      12,
    );
    clusterU32[0] = cm.gridX >>> 0;
    clusterU32[1] = cm.gridY >>> 0;
    clusterU32[2] = cm.gridZ >>> 0;
    clusterU32[3] = cm.dirCount >>> 0;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 20] = cm.near;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 21] = cm.far;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 22] = cm.logFarOverNear;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 23] = cm.viewportWidth;
    clusterU32[8] = cm.gridWordOffset >>> 0;
    clusterU32[9] = cm.indexWordOffset >>> 0;
    clusterU32[10] = cm.dirWordOffset >>> 0;
    out[FALLBACK_SCENE_CLUSTER_OFFSET + 27] = cm.viewportHeight;
  }
  const directOff = FALLBACK_SCENE_DIRECT_OFFSET;
  out[directOff] = shadow?.directOutputModePlusOne ?? 0;
  out[directOff + 1] = shadow?.directOutputEncodeSrgb === true ? 1 : 0;
  out[directOff + 2] = 0;
  out[directOff + 3] = 0;
  const ssrOff = FALLBACK_SCENE_SSR_OFFSET;
  if (shadow?.ssrPrevViewProj !== undefined && shadow.ssrPrevViewProj.length >= 16) {
    out.set(shadow.ssrPrevViewProj.subarray(0, 16), ssrOff);
  } else {
    out.set(input.camera.viewProj.subarray(0, 16), ssrOff);
  }
  out[ssrOff + 16] = shadow?.ssrActive === true ? 1.0 : 0.0;
  out[ssrOff + 17] = shadow?.ssrMaxDistance ?? 12.0;
  out[ssrOff + 18] = shadow?.ssrThickness ?? 0.2;
  out[ssrOff + 19] = shadow?.ssrMaxRoughness ?? 0.65;
  const [camNear, camFar, camOrtho] = extractCameraNearFarOrtho(input.camera);
  out[ssrOff + 20] = camNear;
  out[ssrOff + 21] = camFar;
  out[ssrOff + 22] = camOrtho ? 1.0 : 0.0;
  out[ssrOff + 23] = shadow?.hasForwardSsaoMask === true ? 1.0 : 0.0;
  packFallbackShadowPcssParams(out, shadow?.shadowLight);
}

function packFallbackShadowPcssParams(
  out: Float32Array,
  pcssLight:
    | {
        readonly shadowAngularRadius?: number | undefined;
        readonly shadowMaxPenumbraTexels?: number | undefined;
      }
    | undefined,
): void {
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
  out[pcssOff] = Math.tan(pcssAngRad);
  out[pcssOff + 1] = pcssMaxPenumbra;
  out[pcssOff + 2] = 0;
  out[pcssOff + 3] = 0;
}

export interface FallbackMeshRecordLike {
  readonly meshId: MeshId;
  readonly skinned: boolean;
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
}

function isFallbackClipCapCandidate(mat: FallbackMaterialRecordLike): boolean {
  return (
    !mat.transparent &&
    !mat.masked &&
    mat.input.cullMode !== 'none' &&
    mat.input.doubleSided !== true
  );
}

export function collectUniformFallbackDraws(
  objects: readonly KernelStandardRenderObjectInput[],
  meshes: ReadonlyMap<KernelResourceKey, FallbackMeshRecordLike>,
  materials: ReadonlyMap<KernelResourceKey, FallbackMaterialRecordLike>,
  clipCaps = false,
  skinPalettes?: ReadonlyMap<KernelResourceKey, { readonly matrices: Float32Array }>,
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
    const sub = mesh.submeshes[obj.submeshIndex ?? 0] ?? mesh.submeshes[0];
    if (sub === undefined) continue;
    const mi = mat.input;
    const capCandidate = clipCaps && isFallbackClipCapCandidate(mat);
    const skinJoints =
      mesh.skinned && obj.skinKey !== undefined
        ? skinPalettes?.get(obj.skinKey)?.matrices
        : undefined;
    if (mesh.skinned && skinJoints !== undefined) skinnedCount += 1;
    fallbackDraws.push({
      layerMask: obj.layerMask,
      lightingChannels: obj.lightingChannels,
      entityOrder: obj.entityId & 0xffff,
      meshId: mesh.meshId,
      indexCount: sub.indexCount,
      vertexCount: sub.vertexCount,
      isUint32Index: mesh.isUint32Index,
      firstIndex: sub.firstIndex,
      baseVertex: sub.baseVertex,
      firstVertex: sub.firstVertex,
      transparent: mat.transparent,
      additive: mi.additive === true,
      masked: mat.masked,
      alphaCutoff: mi.alphaCutoff,
      doubleSided: mi.doubleSided === true || capCandidate,
      cullMode: capCandidate ? 'none' : mi.cullMode,
      depthWrite: mi.depthWrite,
      depthTest: mi.depthTest,
      ...(mi.depthCompare === undefined ? {} : { depthCompare: mi.depthCompare }),
      ...(mi.depthBias === undefined ? {} : { depthBias: mi.depthBias }),
      ...(mi.depthBiasSlopeScale === undefined
        ? {}
        : { depthBiasSlopeScale: mi.depthBiasSlopeScale }),
      ...(mi.depthBiasClamp === undefined ? {} : { depthBiasClamp: mi.depthBiasClamp }),
      hasAlphaTexture: mi.hasAlphaTexture,
      alphaTextureChannel: mi.alphaTextureChannel,
      unlit: mat.unlit,
      fog: mi.fog,
      vertexColors: mi.vertexColors === true,
      flipYBaseColor: mi.flipYBaseColor === true,
      primitiveTopology: mi.primitiveTopology,
      baseColor: mat.baseColor,
      ...(obj.tint === undefined ? {} : { tint: obj.tint }),
      emissive: mat.emissive,
      roughness: mat.roughness,
      metallic: mat.metallic,
      normalScale: mi.normalScale,
      normalScaleY: mi.normalScaleY,
      ...(mi.specularIntensity === undefined ? {} : { specularIntensity: mi.specularIntensity }),
      occlusionStrength: mi.occlusionStrength,
      envMapIntensity: mi.envMapIntensity,
      uvTransform: mi.uvTransform,
      worldMatrix: obj.worldMatrix,
      castShadow:
        obj.castShadow !== false &&
        (mi.primitiveTopology === undefined || mi.primitiveTopology === 'triangle-list'),
      receiveShadow: obj.receiveShadow !== false,
      baseColorTexId: mat.baseColorTexId,
      normalTexId: mat.normalTexId,
      metallicRoughnessTexId: mat.metallicRoughnessTexId,
      emissiveTexId: mat.emissiveTexId,
      occlusionTexId: mat.occlusionTexId,
      samplerId: mat.samplerId,
      ...(mesh.skinned ? { skinned: true } : {}),
      ...(skinJoints === undefined ? {} : { skinJoints }),
      ...(obj.skinInLocalSpace || obj.skinAffinePoint ? { skinInLocalSpace: true } : {}),
    });
  }
  return { hasTransparent, skinnedCount, fallbackDraws };
}
