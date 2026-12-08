import type { FrameSubmitReceipt } from '../contract.js';
import type { MeshId, SamplerId, TextureId } from '../handles.js';
import { kernelMat4Invert } from './math.js';
import { fogModeToCode } from './shared-shaders.js';
import type {
  KernelResourceKey,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardRenderObjectInput,
  KernelUniformFallbackDraw,
} from './types.js';

export const MAX_FALLBACK_LIGHTS = 32;
// view_proj(16) + 7 vec4(28) + shadow_vp(16) + shadow_meta(4) + shadow_params(4)
// + 32 lights(512) + 32 light_channels vec4<u32>(128)
export const FALLBACK_SCENE_UBO_FLOATS = 16 + 7 * 4 + 16 + 8 + MAX_FALLBACK_LIGHTS * 20;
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
  readonly shadowMapSize: number;
  readonly shadowLight?: KernelStandardLightInput | undefined;
  readonly hasContactMask: boolean;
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

function extractCameraNearFarOrtho(
  proj: Float32Array | undefined,
): readonly [number, number, boolean] {
  if (proj === undefined || proj.length < 16) return [0.1, 100, false];
  const m10 = proj[10] ?? -1;
  const m11 = proj[11] ?? -1;
  const m14 = proj[14] ?? -0.1;
  const m15 = proj[15] ?? 0;
  const isOrtho = Math.abs(m15 - 1) < 1e-4 && Math.abs(m11) < 1e-4;
  if (isOrtho) {
    if (Math.abs(m10) < 1e-6) return [0.1, 100, true];
    const near = m14 / m10;
    const far = near - 1 / m10;
    return [Math.max(0.001, near), Math.max(near + 0.1, far), true];
  }
  if (Math.abs(m10) < 1e-6 || Math.abs(m10 + 1) < 1e-6) return [0.1, 100, false];
  const near = m14 / m10;
  const far = m14 / (m10 + 1);
  return [Math.max(0.001, Math.abs(near)), Math.max(Math.abs(near) + 0.1, Math.abs(far)), false];
}

export function packContactShadowUniform(
  out: Float32Array,
  invVpScratch: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  contactLight: KernelStandardLightInput | undefined,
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
  const [near, far, isOrtho] = extractCameraNearFarOrtho(input.camera.proj);
  out[36] = near;
  out[37] = far;
  out[38] = isOrtho ? 1.0 : 0.0;
  out[39] = contactLight !== undefined ? 1.0 : 0.0;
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
  out[19] = input.camera.exposure ?? 1.0;

  packFallbackAmbient(out, input, defaultAmbientColor);

  const lightCount = Math.min(input.lights.length, MAX_FALLBACK_LIGHTS);
  out[27] = lightCount;
  packFallbackFog(out, input.fog);

  const cp = input.camera.clippingPlane;
  if (cp !== undefined) {
    out[40] = cp[0];
    out[41] = cp[1];
    out[42] = cp[2];
    out[43] = cp[3];
  }

  if (shadow?.hasShadow && shadow.shadowVp !== undefined) {
    out.set(shadow.shadowVp, 44);
    const invDim = 1 / Math.max(1, shadow.shadowMapSize);
    out[60] = invDim;
    out[61] = invDim;
    out[62] = shadow.shadowLight?.shadowBias ?? 0.0005;
    out[63] = shadow.shadowLight?.shadowNormalBias ?? 0.04;
    out[64] = 1.0;
    out[65] = shadow.shadowLight?.shadowIntensity ?? 1.0;
    const filterFlags =
      ((shadow.shadowLight?.shadowFilter ?? 0) & 0xf) |
      (shadow.shadowLight?.shadowBiasMode === 'constant' ? 16 : 0);
    out[66] = filterFlags;
  } else {
    out[44] = 1;
    out[49] = 1;
    out[54] = 1;
    out[59] = 1;
  }
  out[67] = shadow?.hasContactMask === true ? 1.0 : 0.0;

  const channelsU32 = new Uint32Array(
    out.buffer,
    out.byteOffset + (68 + MAX_FALLBACK_LIGHTS * 16) * 4,
    MAX_FALLBACK_LIGHTS * 4,
  );
  for (let i = 0; i < lightCount; i++) {
    const lt = input.lights[i] as KernelStandardLightInput;
    packFallbackLight(out, 68 + i * 16, lt);
    channelsU32[i * 4] =
      lt.lightingChannels === undefined ? 0xffff_ffff : lt.lightingChannels >>> 0;
  }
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
): {
  readonly hasTransparent: boolean;
  readonly skinnedCount: number;
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
} {
  let hasTransparent = false;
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
      occlusionStrength: mi.occlusionStrength,
      envMapIntensity: mi.envMapIntensity,
      uvTransform: mi.uvTransform,
      worldMatrix: obj.worldMatrix,
      castShadow: obj.castShadow !== false,
      receiveShadow: obj.receiveShadow !== false,
      baseColorTexId: mat.baseColorTexId,
      normalTexId: mat.normalTexId,
      metallicRoughnessTexId: mat.metallicRoughnessTexId,
      emissiveTexId: mat.emissiveTexId,
      occlusionTexId: mat.occlusionTexId,
      samplerId: mat.samplerId,
      ...(mesh.skinned ? { skinned: true } : {}),
      ...(obj.skinInLocalSpace || obj.skinAffinePoint ? { skinInLocalSpace: true } : {}),
    });
  }
  return { hasTransparent, skinnedCount: 0, fallbackDraws };
}
