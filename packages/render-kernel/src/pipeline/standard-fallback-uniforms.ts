import type { FrameSubmitReceipt } from '../contract.js';
import { fogModeToCode } from './shared-shaders.js';
import type { KernelStandardFrameInput, KernelStandardLightInput } from './types.js';

export const MAX_FALLBACK_LIGHTS = 32;
export const FALLBACK_SCENE_UBO_FLOATS = 16 + 7 * 4 + MAX_FALLBACK_LIGHTS * 16;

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

export function packFallbackSceneUniform(
  out: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  defaultAmbientColor: readonly [number, number, number] | undefined,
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

  for (let i = 0; i < lightCount; i++) {
    packFallbackLight(out, 44 + i * 16, input.lights[i] as KernelStandardLightInput);
  }
}
