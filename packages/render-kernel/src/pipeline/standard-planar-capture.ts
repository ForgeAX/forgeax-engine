// Cohesive planar reflection capture recording helpers extracted from standard-renderer-passes.ts.

import {
  DRAW_FLAG_INSTANCING,
  type FrameRecorder,
  SORT_BACK_TO_FRONT,
  SORT_FRONT_TO_BACK,
} from '../command-stream.js';
import { TEXTURE_FORMAT_DEPTH32_FLOAT } from '../dynamic-texture.js';
import type {
  BindingSetId,
  CullId,
  SamplerId,
  ShaderProgramId,
  TextureOrTempId,
} from '../handles.js';
import { PASS_TAG_FORWARD_OPAQUE, PASS_TAG_FORWARD_TRANSPARENT } from '../pso-key.js';
import { kernelMat4Invert } from './math.js';
import { packBackgroundCubeUniform } from './standard-renderer-helpers.js';
import type { KernelStandardFrameInput, KernelStandardPlanarCaptureInput } from './types.js';

export interface PlanarCaptureBackgroundContext {
  readonly hdrFormat: GPUTextureFormat;
  readonly postSampler: SamplerId;
  readonly skyboxShader: ShaderProgramId;
  readonly envBgShader: ShaderProgramId;
  readonly envBgCubeShader: ShaderProgramId;
  readonly invViewProjScratch: Float32Array;
  readonly planarSkyboxUboF32: Float32Array;
  readonly planarSkyboxUboBytes: Uint8Array;
  readonly planarBackgroundCubeUboF32: Float32Array;
  readonly planarBackgroundCubeUboBytes: Uint8Array;
  readonly backgroundUboBytes: Uint8Array;
  readonly getFormatShader: (
    kind: 'envBg' | 'envBgCube' | 'skybox',
    formats: readonly GPUTextureFormat[],
  ) => ShaderProgramId;
}

export function recordPlanarCaptureBackground(
  rec: FrameRecorder,
  ctx: PlanarCaptureBackgroundContext,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  cap: KernelStandardPlanarCaptureInput,
  capW: number,
  capH: number,
): 'clear' | 'load' {
  if (input.backgroundCubeTextureId !== undefined) {
    kernelMat4Invert(cap.camera.viewProj, ctx.invViewProjScratch);
    packBackgroundCubeUniform(ctx.planarBackgroundCubeUboF32, ctx.invViewProjScratch, input);
    const bgShader =
      cap.outputFormat === ctx.hdrFormat
        ? ctx.envBgCubeShader
        : ctx.getFormatShader('envBgCube', [cap.outputFormat]);
    const bgU = rec.writeUniform(ctx.planarBackgroundCubeUboBytes);
    const bgSet = rec
      .beginBindingSet()
      .bindTextureView(0, input.backgroundCubeTextureId, { dimension: 'cube' })
      .bindSampler(1, ctx.postSampler)
      .bindUniformSlice(2, bgU.offset, bgU.length)
      .finish();
    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: cap.outputTextureId,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
    });
    rec.setViewport(0, 0, capW, capH, 0, 1);
    rec.setScissor(0, 0, capW, capH);
    rec.drawFullscreen(bgShader, bgSet);
    rec.endRenderPass();
    return 'load';
  }
  if (input.backgroundTextureId !== undefined) {
    const bgShader =
      cap.outputFormat === ctx.hdrFormat
        ? ctx.envBgShader
        : ctx.getFormatShader('envBg', [cap.outputFormat]);
    const bgU = rec.writeUniform(ctx.backgroundUboBytes);
    const bgSet = rec
      .beginBindingSet()
      .bindTexture(0, input.backgroundTextureId)
      .bindSampler(1, ctx.postSampler)
      .bindUniformSlice(2, bgU.offset, bgU.length)
      .finish();
    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: cap.outputTextureId,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
    });
    rec.setViewport(0, 0, capW, capH, 0, 1);
    rec.setScissor(0, 0, capW, capH);
    rec.drawFullscreen(bgShader, bgSet);
    rec.endRenderPass();
    return 'load';
  }
  if (input.skybox !== undefined) {
    kernelMat4Invert(cap.camera.viewProj, ctx.invViewProjScratch);
    ctx.planarSkyboxUboF32.set(ctx.invViewProjScratch, 0);
    ctx.planarSkyboxUboF32[16] = input.skybox.zenithColor[0];
    ctx.planarSkyboxUboF32[17] = input.skybox.zenithColor[1];
    ctx.planarSkyboxUboF32[18] = input.skybox.zenithColor[2];
    ctx.planarSkyboxUboF32[19] = input.skybox.intensity ?? 1.0;
    ctx.planarSkyboxUboF32[20] = input.skybox.horizonColor[0];
    ctx.planarSkyboxUboF32[21] = input.skybox.horizonColor[1];
    ctx.planarSkyboxUboF32[22] = input.skybox.horizonColor[2];
    ctx.planarSkyboxUboF32[23] = 0;
    const g = input.skybox.groundColor ?? input.skybox.horizonColor;
    ctx.planarSkyboxUboF32[24] = g[0];
    ctx.planarSkyboxUboF32[25] = g[1];
    ctx.planarSkyboxUboF32[26] = g[2];
    ctx.planarSkyboxUboF32[27] = 0;
    const skyShader =
      cap.outputFormat === ctx.hdrFormat
        ? ctx.skyboxShader
        : ctx.getFormatShader('skybox', [cap.outputFormat]);
    const skySlice = rec.writeUniform(ctx.planarSkyboxUboBytes);
    const skySet = rec
      .beginBindingSet()
      .bindUniformSlice(0, skySlice.offset, skySlice.length)
      .finish();
    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: cap.outputTextureId,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
    });
    rec.setViewport(0, 0, capW, capH, 0, 1);
    rec.setScissor(0, 0, capW, capH);
    rec.drawFullscreen(skyShader, skySet);
    rec.endRenderPass();
    return 'load';
  }
  return cap.clearColorOp ?? cap.camera.clearColorOp ?? 'clear';
}

export function buildPlanarExtraBindings(
  rec: FrameRecorder,
  capHasShadow: boolean,
  cachedShadowTextureId: TextureOrTempId | undefined,
  envCubeTextureId: TextureOrTempId | undefined,
): BindingSetId | 0 {
  if (!capHasShadow && envCubeTextureId === undefined) return 0;
  const b = rec.beginBindingSet();
  if (capHasShadow && cachedShadowTextureId !== undefined) {
    b.bindTexture(0, cachedShadowTextureId);
  }
  if (envCubeTextureId !== undefined) {
    b.bindTexture(1, envCubeTextureId);
  }
  return b.finish();
}

export interface PlanarCapturePassDrawArgs {
  readonly rec: FrameRecorder;
  readonly cap: KernelStandardPlanarCaptureInput;
  readonly capW: number;
  readonly capH: number;
  readonly colorLoadOp: 'clear' | 'load';
  readonly clearColor: readonly [number, number, number, number];
  readonly overrideShaderId: ShaderProgramId | 0;
  readonly cullId: CullId;
  readonly viewUniformOffset: number;
  readonly viewUniformLength: number;
  readonly extraBindings: BindingSetId | 0;
  readonly drawTransparent: boolean;
  readonly customBuckets: number;
}

export function encodePlanarCaptureGeometryPass(args: PlanarCapturePassDrawArgs): void {
  const { rec, cap, capW, capH } = args;
  const DRAW_FLAG_SORT_BY_QUEUE = 1 << 3;
  const capDepth = rec.acquireTempTexture(TEXTURE_FORMAT_DEPTH32_FLOAT, capW, capH, 1, 1, 1, 0x10);
  const depthLoadOp = cap.clearDepthOp ?? cap.camera.clearDepthOp ?? 'clear';
  const overrideField =
    args.overrideShaderId !== 0 ? { overrideShader: args.overrideShaderId } : {};
  const layerMask = cap.camera.cullMask ?? 0xffff_ffff;
  rec.beginRenderPass({
    colorAttachments: [
      {
        texture: cap.outputTextureId,
        loadOp: args.colorLoadOp,
        storeOp: 'store',
        clearColor: args.clearColor,
      },
    ],
    depthAttachment: {
      texture: capDepth,
      loadOp: depthLoadOp,
      storeOp: 'discard',
      clearDepth: 0.0,
    },
  });
  rec.setViewport(0, 0, capW, capH, 0, 1);
  rec.setScissor(0, 0, capW, capH);
  rec.drawRenderers({
    cullId: args.cullId,
    passTag: PASS_TAG_FORWARD_OPAQUE,
    sortMode: SORT_FRONT_TO_BACK,
    drawFlags: DRAW_FLAG_INSTANCING,
    queueMin: 0,
    queueMax: 2500,
    layerMask,
    viewUniformOffset: args.viewUniformOffset,
    viewUniformLength: args.viewUniformLength,
    extraBindings: args.extraBindings,
    ...overrideField,
    passAttachmentId: 2,
  });
  if (args.drawTransparent) {
    rec.drawRenderers({
      cullId: args.cullId,
      passTag: PASS_TAG_FORWARD_TRANSPARENT,
      sortMode: SORT_BACK_TO_FRONT,
      drawFlags:
        args.customBuckets > 0
          ? DRAW_FLAG_SORT_BY_QUEUE | DRAW_FLAG_INSTANCING
          : DRAW_FLAG_INSTANCING,
      queueMin: args.customBuckets > 0 ? 3000 : 2501,
      queueMax: args.customBuckets > 0 ? 3000 + args.customBuckets - 1 : 5000,
      layerMask,
      viewUniformOffset: args.viewUniformOffset,
      viewUniformLength: args.viewUniformLength,
      extraBindings: args.extraBindings,
      ...overrideField,
      passAttachmentId: 2,
    });
  }
  rec.endRenderPass();
  if (cap.generateMipmaps === true) {
    rec.generateMips(cap.outputTextureId);
  }
}
