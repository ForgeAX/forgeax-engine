import type {
  ForwardScreenShadowConfig,
  KernelStandardFrameInput,
  KernelStandardLightInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  invertKernelProjectionMat4,
  kernelMat4Invert,
  kernelMat4Multiply,
} from '@forgeax/engine-shader/kernel-frame';

export interface ForwardShadowUniformPackScratch {
  readonly out: Float32Array;
  readonly invViewProjScratch: Float32Array;
  readonly invProjScratch: Float32Array;
  readonly spotVols: readonly Float32Array[];
  readonly tmpMat: Float32Array;
  readonly cascadeVps: readonly Float32Array[];
}

function writeIdentityMat4(dst: Float32Array, offset: number): void {
  dst.fill(0, offset, offset + 16);
  dst[offset] = 1;
  dst[offset + 5] = 1;
  dst[offset + 10] = 1;
  dst[offset + 15] = 1;
}

function packForwardShadowMatrices(
  scratch: ForwardShadowUniformPackScratch,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[],
): void {
  const { out, invViewProjScratch, invProjScratch, spotVols, tmpMat, cascadeVps } = scratch;
  if (!kernelMat4Invert(input.camera.viewProj, invViewProjScratch)) {
    writeIdentityMat4(invViewProjScratch, 0);
  }
  out.set(invViewProjScratch, 0);
  if (input.camera.view !== undefined && input.camera.view.length >= 16) {
    const v = input.camera.view;
    for (let i = 0; i < 16; i++) out[16 + i] = v[i] as number;
  } else {
    writeIdentityMat4(out, 16);
  }
  invertKernelProjectionMat4(input.camera.proj, invProjScratch);
  out.set(invProjScratch, 32);
  for (let s = 0; s < 4; s++) {
    const vol = spotVols[s];
    if (vol !== undefined) writeIdentityMat4(vol, 0);
  }
  for (const entry of spotShadowSlots) {
    if (entry.slot < 0 || entry.slot >= 4) continue;
    const svp = cascadeVps[entry.slot];
    const vol = spotVols[entry.slot];
    if (svp === undefined || vol === undefined) continue;
    if (kernelMat4Invert(svp, tmpMat)) {
      kernelMat4Multiply(input.camera.viewProj, tmpMat, vol);
    }
    out.set(vol, 48 + entry.slot * 16);
  }
}

function packForwardShadowLightAndSpotFades(
  out: Float32Array,
  cfg: ForwardScreenShadowConfig,
  dirLight: KernelStandardLightInput | undefined,
  contactLight: KernelStandardLightInput | undefined,
): void {
  if (dirLight?.direction !== undefined) {
    const dx = -dirLight.direction[0];
    const dy = -dirLight.direction[1];
    const dz = -dirLight.direction[2];
    const len = Math.max(Math.hypot(dx, dy, dz), 1e-6);
    out[120] = dx / len;
    out[121] = dy / len;
    out[122] = dz / len;
  } else {
    out[121] = 1;
  }
  out[123] = contactLight?.contactShadowLength ?? 0;
  out[127] = dirLight?.shadowIntensity ?? 1;
  out.fill(1, 128, 136);
  for (const item of cfg.plan.lights) {
    if (item.kind === 'spot' && item.spotSlot >= 0 && item.spotSlot < 4) {
      out[128 + item.spotSlot] = item.fade;
    }
  }
}

export function packForwardScreenShadowUniformBuffer(
  scratch: ForwardShadowUniformPackScratch,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  sh: {
    readonly shadowLightIdx: number;
    readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
  },
  cfg: ForwardScreenShadowConfig,
  width: number,
  height: number,
  contactLight: KernelStandardLightInput | undefined,
): void {
  const { out } = scratch;
  out.fill(0);
  packForwardShadowMatrices(scratch, input, sh.spotShadowSlots);
  out[112] = cfg.directional ? 1 : 0;
  out[113] = cfg.contact ? 1 : 0;
  out[114] = Math.max(4, Math.min(16, input.camera.ao?.samples ?? 8));
  out[115] = cfg.ambientOcclusion ? 1 : 0;
  out[116] = cfg.aoRadius;
  out[117] = input.camera.ao?.thickness ?? 1.5;
  out[118] = cfg.aoIntensity;
  out[119] = cfg.aoBias;
  const dirLight =
    contactLight ?? (sh.shadowLightIdx >= 0 ? input.lights[sh.shadowLightIdx] : undefined);
  packForwardShadowLightAndSpotFades(out, cfg, dirLight, contactLight);
  const proj = input.camera.proj;
  const isOrtho =
    proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
  out[124] = input.camera.near ?? 0.1;
  out[125] = input.camera.far ?? 100;
  out[126] = isOrtho ? 1 : 0;
  out[136] = width;
  out[137] = height;
  out[138] = 1 / Math.max(width, 1);
  out[139] = 1 / Math.max(height, 1);
}
