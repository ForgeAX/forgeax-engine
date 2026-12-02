// Declarative Standard 3D PBR RenderPipeline built directly over KernelRenderGraph.
// Composes Shadow/CSM -> Skybox -> Opaque (4-BGL or WebGL2 uniform) -> Transparent ->
// HDR Bloom -> Multi-Curve Output Transform (ACES/AgX/Reinhard/Neutral/None + Vignette) ->
// FXAA -> DebugDraw + UI Overlay -> optional Readback, with all 16 user KernelRenderFeature
// injection stages and ping-pong `targets.currentColor` handoff.

import {
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_SHADOW_CASTER_ONLY,
  SORT_BACK_TO_FRONT,
  SORT_MATERIAL_PSO,
} from '../command-stream.js';
import { type KernelError, ok, type Result } from '../errors.js';
import { createPipelineTargets } from '../graph/builder.js';
import type {
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphRasterPassDesc,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  KernelRenderPipeline,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, CullId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import {
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  PASS_TAG_SHADOW_DEPTH,
} from '../pso-key.js';
import type {
  KernelStandardCustomDraw,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from './types.js';

export interface KernelStandardGraphTopology {
  readonly hdrFormat: GPUTextureFormat;
  readonly outputFormat: GPUTextureFormat;
  readonly headless: boolean;
  readonly hasExternalOutputTarget?: boolean | undefined;
  readonly directTargetOutput?: boolean | undefined;
  readonly outputColorFormats?: readonly GPUTextureFormat[] | undefined;
  readonly hasExternalDepthTarget?: boolean | undefined;
  readonly hasBackgroundTexture?: boolean | undefined;
  readonly supportsScene4Bgl: boolean;
  readonly hasShadowLight: boolean;
  readonly shadowAtlasDim: number;
  readonly shadowAtlasHeight?: number | undefined;
  readonly hasSkybox: boolean;
  readonly hasTransparent: boolean;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly aoEnabled?: boolean | undefined;
  readonly bloomEnabled: boolean;
  readonly fxaaEnabled: boolean;
  readonly hasDebugLines: boolean;
  readonly hasUiOverlay: boolean;
  readonly hasReadback: boolean;
}

function applyPassViewportScissor(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
): void {
  const vp = frame.camera.viewport;
  if (vp !== undefined) pass.setViewport(vp[0], vp[1], vp[2], vp[3], 0, 1);
  const sc = frame.camera.scissor;
  if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
}

function prepareCustomDraws(
  draws: readonly KernelStandardCustomDraw[],
  res: KernelGraphFrameResources,
  outBindings: BindingSetId[],
): void {
  outBindings.length = 0;
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as KernelStandardCustomDraw;
    const b = res.beginBindingSet();
    if (draw.uniformBytes !== undefined && draw.uniformBytes.byteLength > 0) {
      const slice = res.writeUniform(draw.uniformBytes);
      b.bindUniformSlice(draw.uniformSlot ?? 0, slice.offset, slice.length);
    }
    const textures = draw.textures;
    if (textures !== undefined) {
      for (let t = 0; t < textures.length; t++) {
        const tex = textures[t] as NonNullable<KernelStandardCustomDraw['textures']>[number];
        if (tex.cubeView === true) {
          b.bindTextureView(tex.slot, tex.textureId, { dimension: 'cube' });
        } else if (tex.depthAspect === true) {
          b.bindTextureView(tex.slot, tex.textureId, { aspect: 'depth-only' });
        } else {
          b.bindTexture(tex.slot, tex.textureId);
        }
        if (tex.samplerSlot !== undefined && tex.samplerId !== undefined) {
          b.bindSampler(tex.samplerSlot, tex.samplerId);
        }
      }
    }
    outBindings.push(b.finish());
  }
}

function encodeCustomDraws(
  pass: KernelGraphRasterEncoder,
  draws: readonly KernelStandardCustomDraw[],
  bindings: readonly BindingSetId[],
  negativeOnly: boolean,
): void {
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as KernelStandardCustomDraw;
    const isNeg = (draw.renderOrder ?? 0) < 0;
    if (isNeg !== negativeOnly) continue;
    pass.setShaderPipeline(draw.shader, draw.renderStateBits ?? 0, 2, draw.vertexLayoutId ?? 1);
    const bg = bindings[i];
    if (bg !== undefined) pass.setBindGroup(0, bg);
    pass.setVertexBuffer(0, draw.meshId);
    const instances = Math.max(1, draw.instanceCount ?? 1);
    const firstInstance = draw.firstInstance ?? 0;
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, instances, draw.firstIndex, draw.baseVertex, firstInstance);
    } else {
      pass.draw(draw.vertexCount, instances, draw.firstVertex, firstInstance);
    }
  }
}

const FALLBACK_UBO_FLOATS = 64; // 256 bytes = 2 mat4 + 8 vec4

function packUniformDrawScratch(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
): void {
  out.set(frame.camera.viewProj, 0);
  out.set(draw.worldMatrix, 16);
  out[32] = draw.baseColor[0];
  out[33] = draw.baseColor[1];
  out[34] = draw.baseColor[2];
  out[35] = draw.baseColor[3];
  out[36] = draw.emissive[0];
  out[37] = draw.emissive[1];
  out[38] = draw.emissive[2];
  out[39] = draw.roughness;
  out[40] = frame.fallbackLightDir[0];
  out[41] = frame.fallbackLightDir[1];
  out[42] = frame.fallbackLightDir[2];
  out[43] = frame.camera.exposure ?? 1.0;
  out[44] = frame.fallbackLightColorIntensity[0];
  out[45] = frame.fallbackLightColorIntensity[1];
  out[46] = frame.fallbackLightColorIntensity[2];
  out[47] = frame.fallbackLightColorIntensity[3];
  out[48] = frame.fallbackAmbient[0];
  out[49] = frame.fallbackAmbient[1];
  out[50] = frame.fallbackAmbient[2];
  out[51] = frame.fallbackAmbient[3];
  out[52] = frame.camera.position[0];
  out[53] = frame.camera.position[1];
  out[54] = frame.camera.position[2];
  out[55] = draw.unlit === true ? -1.0 : draw.metallic;
  out[56] = frame.fallbackFog0[0];
  out[57] = frame.fallbackFog0[1];
  out[58] = frame.fallbackFog0[2];
  out[59] = frame.fallbackFog0[3];
  out[60] = frame.fallbackFog1[0];
  out[61] = frame.fallbackFog1[1];
  out[62] = frame.fallbackFog1[2];
  out[63] = frame.fallbackFog1[3];
}

function addShadowPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  shadowDepth: KernelGraphTextureHandle,
): Result<void, KernelError> {
  return builder.addRasterPass('standard-shadow-depth', {
    when: (frame) => frame.renderShadowPass,
    colorAttachments: [],
    depthAttachment: {
      target: shadowDepth,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 1.0,
    },
    encode(pass, frame, res) {
      const slotCount = Math.max(1, Math.min(10, frame.cascadeCount));
      const cols = Math.max(1, frame.shadowAtlasCols);
      const rows = Math.max(1, frame.shadowAtlasRows);
      const isTiled = cols > 1 || rows > 1;
      const tileDim = frame.shadowTileDim;
      for (let c = 0; c < slotCount; c++) {
        let uOff = frame.viewUniformOffset;
        let uLen = frame.viewUniformLength;
        if (c > 0) {
          const cascadeBytes = frame.cascadeViewUboBytes[c];
          if (cascadeBytes !== undefined) {
            const slice = res.writeUniform(cascadeBytes);
            uOff = slice.offset;
            uLen = slice.length;
          }
        }
        if (isTiled) {
          const tx = (c % cols) * tileDim;
          const ty = Math.floor(c / cols) * tileDim;
          pass.setViewport(tx, ty, tileDim, tileDim, 0, 1);
          pass.setScissor(tx, ty, tileDim, tileDim);
        }
        const cullId = (frame.shadowCullIds[c] ?? c + 1) as CullId;
        pass.drawRenderers({
          cullId,
          passTag: PASS_TAG_SHADOW_DEPTH,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY,
          queueMin: 0,
          queueMax: 2450,
          viewUniformOffset: uOff,
          viewUniformLength: uLen,
          overrideShader: frame.shaders.shadow,
          passAttachmentId: 1,
        });
        pass.drawRenderers({
          cullId,
          passTag: PASS_TAG_SHADOW_DEPTH,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY,
          queueMin: 5050,
          queueMax: 5050,
          viewUniformOffset: uOff,
          viewUniformLength: uLen,
          overrideShader: frame.shaders.shadow,
          passAttachmentId: 1,
        });
        if (frame.skinnedObjectCount > 0) {
          pass.drawRenderers({
            cullId,
            passTag: PASS_TAG_SHADOW_DEPTH,
            sortMode: SORT_MATERIAL_PSO,
            drawFlags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY,
            queueMin: 2451,
            queueMax: 2490,
            viewUniformOffset: uOff,
            viewUniformLength: uLen,
            overrideShader: frame.shaders.skinnedShadow,
            passAttachmentId: 1,
          });
        }
      }
    },
  });
}

function addSkyboxPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
): Result<void, KernelError> {
  let skyBg = 0;
  return builder.addRasterPass('standard-skybox', {
    colorAttachments: [
      {
        target: hdrColor,
        ...(directOutput
          ? { arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer }
          : {}),
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      const slice = res.writeUniform(frame.skyboxUboBytes);
      skyBg = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.skybox, skyBg as BindingSetId);
    },
  });
}

function addBackgroundTexturePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  hdrColor: KernelGraphTextureHandle,
  directOutput: boolean,
): Result<void, KernelError> {
  let bgSet = 0;
  return builder.addRasterPass('standard-bg-texture', {
    when: (frame) => frame.backgroundTextureId !== undefined,
    colorAttachments: [
      {
        target: hdrColor,
        ...(directOutput
          ? { arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer }
          : {}),
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      if (frame.backgroundTextureId === undefined) {
        bgSet = 0;
        return;
      }
      bgSet = res
        .beginBindingSet()
        .bindTexture(0, frame.backgroundTextureId)
        .bindSampler(1, frame.postSampler)
        .finish();
    },
    encode(pass, frame) {
      if (bgSet === 0) return;
      applyPassViewportScissor(pass, frame);
      pass.drawFullscreen(frame.shaders.envBackground, bgSet as BindingSetId);
    },
  });
}

function sceneDrawCommands(
  transparent: boolean,
  shadowDepth: KernelGraphTextureHandle | undefined,
): Pick<KernelGraphRasterPassDesc<KernelStandardPipelineFrame>, 'prepare' | 'encode'> {
  let fallbackBytes: Uint8Array | undefined;
  let fallbackScratch: Float32Array | undefined;
  const fallbackBindings: BindingSetId[] = [];
  const customBindings: BindingSetId[] = [];
  return {
    prepare(frame, res) {
      prepareCustomDraws(
        transparent ? frame.customTransparentDraws : frame.customOpaqueDraws,
        res,
        customBindings,
      );
      if (frame.supportsScene4Bgl) {
        if (transparent) return;
        if (shadowDepth !== undefined || frame.envCubeTextureId !== undefined) {
          const b = res.beginBindingSet();
          if (shadowDepth !== undefined) res.bindTexture(b, 0, shadowDepth);
          if (frame.envCubeTextureId !== undefined) b.bindTexture(1, frame.envCubeTextureId);
          frame.shadowBindSet = b.finish();
        } else {
          frame.shadowBindSet = 0;
        }
        return;
      }
      fallbackBindings.length = 0;
      fallbackScratch ??= new Float32Array(FALLBACK_UBO_FLOATS);
      fallbackBytes ??= new Uint8Array(fallbackScratch.buffer);
      for (const draw of frame.fallbackDraws) {
        if (draw.transparent !== transparent) continue;
        packUniformDrawScratch(fallbackScratch, frame, draw);
        const u = res.writeUniform(fallbackBytes);
        const bs = res
          .beginBindingSet()
          .bindUniformSlice(0, u.offset, u.length)
          .bindTexture(1, draw.baseColorTexId ?? frame.defaultWhiteTexture)
          .bindSampler(2, frame.postSampler)
          .finish();
        fallbackBindings.push(bs);
      }
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      const customDraws = transparent ? frame.customTransparentDraws : frame.customOpaqueDraws;
      encodeCustomDraws(pass, customDraws, customBindings, true);
      if (frame.supportsScene4Bgl) {
        if (!frame.skipScene4BglDraw) {
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: transparent ? PASS_TAG_FORWARD_TRANSPARENT : PASS_TAG_FORWARD_OPAQUE,
            sortMode: transparent ? SORT_BACK_TO_FRONT : SORT_MATERIAL_PSO,
            drawFlags: transparent ? 0 : DRAW_FLAG_INSTANCING,
            queueMin: transparent ? 2501 : 0,
            queueMax: transparent ? 5000 : 2500,
            layerMask: frame.camera.cullMask ?? 0xffff_ffff,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            extraBindings: frame.shadowBindSet,
            ...(frame.overrideShaderId !== 0 ? { overrideShader: frame.overrideShaderId } : {}),
            passAttachmentId: 2,
          });
        }
      } else {
        pass.setShaderPipeline(
          transparent ? frame.shaders.uniformPbrTransparent : frame.shaders.uniformPbrOpaque,
          0,
          2,
          1,
        );
        let bIdx = 0;
        for (const draw of frame.fallbackDraws) {
          if (draw.transparent !== transparent) continue;
          const bg = fallbackBindings[bIdx++];
          if (bg !== undefined) pass.setBindGroup(0, bg);
          pass.setVertexBuffer(0, draw.meshId);
          if (draw.indexCount > 0) {
            pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
            pass.drawIndexed(draw.indexCount, 1, draw.firstIndex, draw.baseVertex, 0);
          } else {
            pass.draw(draw.vertexCount, 1, draw.firstVertex, 0);
          }
        }
      }
      encodeCustomDraws(pass, customDraws, customBindings, false);
    },
  };
}

function addOpaqueScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTarget: KernelGraphTextureHandle | undefined,
  keepMsaaStore: boolean,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasBackgroundPass: boolean,
  hasImportedColor: boolean,
  hasImportedDepth: boolean,
): Result<void, KernelError> {
  return builder.addRasterPass('standard-forward-opaque', {
    reads: shadowDepth !== undefined ? [shadowDepth] : [],
    colorAttachments: colorTargets.map((target, idx) => ({
      target,
      ...(resolveTarget !== undefined && idx === 0 ? { resolveTarget } : {}),
      ...(hasImportedColor
        ? { arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer }
        : {}),
      loadOp:
        hasBackgroundPass && idx === 0
          ? 'load'
          : hasImportedColor
            ? (frame) => frame.clearColorOp
            : 'clear',
      storeOp: resolveTarget !== undefined && idx === 0 && !keepMsaaStore ? 'discard' : 'store',
      clearColor: (frame) => frame.clearColor,
    })),
    depthAttachment: {
      target: mainDepth,
      loadOp: hasImportedDepth ? (frame) => frame.clearDepthOp : 'clear',
      storeOp: 'store',
      clearDepth: 1.0,
    },
    ...sceneDrawCommands(false, shadowDepth),
  });
}

function addTransparentScenePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  colorTargets: readonly KernelGraphTextureHandle[],
  resolveTarget: KernelGraphTextureHandle | undefined,
  keepMsaaStore: boolean,
  mainDepth: KernelGraphTextureHandle,
  shadowDepth: KernelGraphTextureHandle | undefined,
  hasImportedColor: boolean,
): Result<void, KernelError> {
  return builder.addRasterPass('standard-forward-transparent', {
    reads: shadowDepth !== undefined ? [shadowDepth] : [],
    colorAttachments: colorTargets.map((target, idx) => ({
      target,
      ...(resolveTarget !== undefined && idx === 0 ? { resolveTarget } : {}),
      ...(hasImportedColor
        ? { arrayLayer: (frame: KernelStandardPipelineFrame) => frame.outputColorLayer }
        : {}),
      loadOp: 'load',
      storeOp: resolveTarget !== undefined && idx === 0 && !keepMsaaStore ? 'discard' : 'store',
    })),
    depthAttachment: { target: mainDepth, loadOp: 'load', storeOp: 'store' },
    ...sceneDrawCommands(true, shadowDepth),
  });
}

function addSsaoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  mainDepth: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  isMsaaDepth: boolean,
): Result<void, KernelError> {
  const aoOut = builder.createTexture('standard-hdr-ao', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!aoOut.ok) return aoOut;
  const hdrIn = targets.currentColor;
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  let aoBg = 0;
  const r = builder.addRasterPass('standard-ssao', {
    reads: [hdrIn, depthView],
    colorAttachments: [
      { target: aoOut.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.aoUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, hdrIn);
      b.bindSampler(1, frame.postSampler);
      res.bindTexture(b, 2, depthView);
      b.bindUniformSlice(3, u.offset, u.length);
      aoBg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(
        isMsaaDepth ? frame.shaders.ssaoMsaa : frame.shaders.ssao,
        aoBg as BindingSetId,
      );
    },
  });
  if (!r.ok) return r;
  targets.setCurrentColor(aoOut.value);
  return ok(undefined);
}

const BLOOM_MIP_SCALES = [0.5, 0.25, 0.125, 0.0625, 0.03125] as const;

function addBloomBlurStep(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  src: KernelGraphTextureHandle,
  dst: KernelGraphTextureHandle,
  uboIndex: number,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass(name, {
    reads: [src],
    colorAttachments: [
      { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const bytes = frame.bloomBlurUboBytes[uboIndex] as Uint8Array;
      const u = res.writeUniform(bytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.bloomBlurV, bg as BindingSetId);
    },
  });
}

function addBloomPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  hdrFormat: GPUTextureFormat,
): Result<void, KernelError> {
  const bright = builder.createTexture('standard-bloom-bright', { format: hdrFormat, scale: 0.5 });
  if (!bright.ok) return bright;

  const hdrIn = targets.currentColor;
  let bgExtract = 0;
  const rBright = builder.addRasterPass('standard-bloom-extract', {
    reads: [hdrIn],
    colorAttachments: [
      { target: bright.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, hdrIn);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bgExtract = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.bloomExtractH, bgExtract as BindingSetId);
    },
  });
  if (!rBright.ok) return rBright;

  const mipV: KernelGraphTextureHandle[] = [];
  let prev = bright.value;
  for (let i = 0; i < BLOOM_MIP_SCALES.length; i++) {
    const scale = BLOOM_MIP_SCALES[i] as number;
    const texH = builder.createTexture(`standard-bloom-h${i}`, { format: hdrFormat, scale });
    if (!texH.ok) return texH;
    const texV = builder.createTexture(`standard-bloom-v${i}`, { format: hdrFormat, scale });
    if (!texV.ok) return texV;

    const rH = addBloomBlurStep(builder, `standard-bloom-blur-h${i}`, prev, texH.value, i * 2);
    if (!rH.ok) return rH;
    const rV = addBloomBlurStep(
      builder,
      `standard-bloom-blur-v${i}`,
      texH.value,
      texV.value,
      i * 2 + 1,
    );
    if (!rV.ok) return rV;
    mipV.push(texV.value);
    prev = texV.value;
  }

  let bgComp = 0;
  return builder.addRasterPass('standard-bloom-composite', {
    reads: mipV,
    colorAttachments: [{ target: hdrIn, loadOp: 'load', storeOp: 'store' }],
    prepare(frame, res) {
      const u = res.writeUniform(frame.bloomUboBytes);
      const b = res.beginBindingSet();
      for (let i = 0; i < mipV.length; i++) {
        res.bindTexture(b, i, mipV[i] as KernelGraphTextureHandle);
      }
      b.bindSampler(5, frame.postSampler).bindUniformSlice(6, u.offset, u.length);
      bgComp = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.bloomComposite, bgComp as BindingSetId);
    },
  });
}

function addTonemapPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  dstLdr: KernelGraphTextureHandle,
  useOutputShader: boolean,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass('standard-tonemap', {
    reads: [srcHdr],
    colorAttachments: [
      { target: dstLdr, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.tonemapUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      const shader: ShaderProgramId = useOutputShader
        ? frame.shaders.tonemapOutput
        : frame.shaders.tonemapLdr;
      pass.drawFullscreen(shader, bg as BindingSetId);
    },
  });
}

function addFxaaPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let bg = 0;
  return builder.addRasterPass('standard-fxaa', {
    reads: [srcLdr],
    colorAttachments: [
      { target: dstOutput, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.fxaaUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg = b.finish();
    },
    encode(pass, frame) {
      pass.drawFullscreen(frame.shaders.fxaaOutput, bg as BindingSetId);
    },
  });
}

function addDebugAndUiOverlayPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  hdrTarget: KernelGraphTextureHandle,
  mainDepth: KernelGraphTextureHandle,
  finalTarget: KernelGraphTextureHandle,
): Result<void, KernelError> {
  if (topology.hasDebugLines) {
    const dbgScratch = new Float32Array(20);
    let dbgBg = 0;
    const dbgRes = builder.addRasterPass('standard-debug-lines', {
      colorAttachments: [{ target: hdrTarget, loadOp: 'load', storeOp: 'store' }],
      depthAttachment: { target: mainDepth, loadOp: 'load', storeOp: 'store' },
      prepare(frame, res) {
        dbgScratch.set(frame.camera.viewProj, 0);
        dbgScratch[16] = frame.camera.exposure ?? 1.0;
        const u = res.writeUniform(new Uint8Array(dbgScratch.buffer));
        dbgBg = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
      },
      encode(pass, frame) {
        if (frame.debugLineBuffer === undefined || frame.debugLineVertexCount <= 0) return;
        pass.setShaderPipeline(frame.shaders.debugLines, 0, 2, 1);
        pass.setBindGroup(0, dbgBg as BindingSetId);
        pass.setVertexBuffer(0, frame.debugLineBuffer);
        pass.draw(frame.debugLineVertexCount, 1, 0, 0);
      },
    });
    if (!dbgRes.ok) return dbgRes;
  }
  if (topology.hasUiOverlay) {
    let uiBg = 0;
    const uiRes = builder.addRasterPass('standard-ui-overlay', {
      colorAttachments: [{ target: finalTarget, loadOp: 'load', storeOp: 'store' }],
      prepare(frame, res) {
        if (!frame.uiOverlayActive || frame.uiOverlayTexId === undefined) {
          uiBg = 0;
          return;
        }
        uiBg = res
          .beginBindingSet()
          .bindDynamicTexture(0, frame.uiOverlayTexId)
          .bindSampler(1, frame.postSampler)
          .finish();
      },
      encode(pass, frame) {
        if (uiBg === 0) return;
        pass.drawFullscreen(frame.shaders.uiOverlayOutput, uiBg as BindingSetId);
      },
    });
    if (!uiRes.ok) return uiRes;
  }
  return ok(undefined);
}

function hasActiveStageFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  stages: readonly string[],
): boolean {
  for (const f of features) {
    if (f.enabled !== false && stages.includes(f.stage)) return true;
  }
  return false;
}

interface StandardGraphTargets {
  readonly hdrColor: KernelGraphTextureHandle;
  readonly msaaColor: KernelGraphTextureHandle | undefined;
  readonly sceneColorTargets: readonly KernelGraphTextureHandle[];
  readonly mainDepth: KernelGraphTextureHandle;
  readonly shadowDepth: KernelGraphTextureHandle | undefined;
  readonly ldrColor: KernelGraphTextureHandle | undefined;
  readonly outputTarget: KernelGraphTextureHandle;
  readonly targets: ReturnType<typeof createPipelineTargets>;
}

function runFeatureStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: ReturnType<typeof createPipelineTargets>,
  stages: readonly KernelRenderFeature<KernelStandardPipelineFrame>['stage'][],
): Result<void, KernelError> {
  for (const stage of stages) {
    const res = builder.installFeatures(stage, features, targets);
    if (!res.ok) return res;
  }
  return ok(undefined);
}

function importDirectSceneTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<readonly KernelGraphTextureHandle[], KernelError> {
  if (!topology.hasExternalOutputTarget && !topology.headless) {
    const surf = builder.importSurface('standard-swapchain', { format: topology.outputFormat });
    if (!surf.ok) return surf;
    return ok([surf.value]);
  }
  const formats =
    topology.outputColorFormats !== undefined && topology.outputColorFormats.length > 0
      ? topology.outputColorFormats
      : [topology.outputFormat];
  const handles: KernelGraphTextureHandle[] = [];
  for (let i = 0; i < formats.length; i++) {
    const idx = i;
    const fmt = formats[idx] as GPUTextureFormat;
    const imp = builder.importTexture(
      `standard-direct-color-${idx}`,
      { format: fmt },
      (frame) =>
        frame.outputTextureIds[idx] ??
        (idx === 0 ? (frame.outputTextureId ?? (0 as TextureOrTempId)) : (0 as TextureOrTempId)),
    );
    if (!imp.ok) return imp;
    handles.push(imp.value);
  }
  return ok(handles);
}

function allocateHdrAndOutputTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  sampleCount: 1 | 4,
): Result<
  {
    readonly hdrColor: KernelGraphTextureHandle;
    readonly msaaColor: KernelGraphTextureHandle | undefined;
    readonly sceneColorTargets: readonly KernelGraphTextureHandle[];
    readonly outputTarget: KernelGraphTextureHandle;
  },
  KernelError
> {
  const hdrRes = builder.createTexture('standard-hdr-color', {
    format: topology.hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!hdrRes.ok) return hdrRes;
  const hdrColor = hdrRes.value;
  let msaaColor: KernelGraphTextureHandle | undefined;
  let sceneColorTargets: readonly KernelGraphTextureHandle[] = [hdrColor];
  if (sampleCount === 4) {
    const msaaRes = builder.createTexture('standard-hdr-msaa', {
      format: topology.hdrFormat,
      sampleCount: 4,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    });
    if (!msaaRes.ok) return msaaRes;
    msaaColor = msaaRes.value;
    sceneColorTargets = [msaaColor];
  }
  const outRes = topology.hasExternalOutputTarget
    ? builder.importTexture(
        'standard-external-output',
        { format: topology.outputFormat },
        (frame) => frame.outputTextureId ?? (0 as TextureOrTempId),
      )
    : topology.headless
      ? builder.createTexture('standard-output', {
          format: topology.outputFormat,
          colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
        })
      : builder.importSurface('standard-swapchain', { format: topology.outputFormat });
  if (!outRes.ok) return outRes;
  return ok({ hdrColor, msaaColor, sceneColorTargets, outputTarget: outRes.value });
}

function allocateStandardTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): Result<StandardGraphTargets, KernelError> {
  const directOutput = topology.directTargetOutput === true;
  const sampleCount: 1 | 4 = !directOutput && topology.sampleCount === 4 ? 4 : 1;
  let hdrColor: KernelGraphTextureHandle;
  let msaaColor: KernelGraphTextureHandle | undefined;
  let sceneColorTargets: readonly KernelGraphTextureHandle[];
  let outputTarget: KernelGraphTextureHandle;

  if (directOutput) {
    const directRes = importDirectSceneTargets(builder, topology);
    if (!directRes.ok) return directRes;
    sceneColorTargets = directRes.value;
    hdrColor = sceneColorTargets[0] as KernelGraphTextureHandle;
    outputTarget = hdrColor;
  } else {
    const allocRes = allocateHdrAndOutputTargets(builder, topology, sampleCount);
    if (!allocRes.ok) return allocRes;
    hdrColor = allocRes.value.hdrColor;
    msaaColor = allocRes.value.msaaColor;
    sceneColorTargets = allocRes.value.sceneColorTargets;
    outputTarget = allocRes.value.outputTarget;
  }

  const mainDepth = topology.hasExternalDepthTarget
    ? builder.importTexture(
        'standard-external-depth',
        { format: 'depth32float' },
        (frame) => frame.outputDepthTextureId ?? (0 as TextureOrTempId),
      )
    : builder.createTexture('standard-scene-depth', { format: 'depth32float', sampleCount });
  if (!mainDepth.ok) return mainDepth;

  let shadowDepth: KernelGraphTextureHandle | undefined;
  if (topology.hasShadowLight && topology.supportsScene4Bgl) {
    const sh = builder.importTexture(
      'standard-shadow-depth',
      {
        format: 'depth32float',
        width: topology.shadowAtlasDim,
        height: topology.shadowAtlasHeight ?? topology.shadowAtlasDim,
      },
      (frame) => frame.cachedShadowTextureId ?? (0 as TextureOrTempId),
    );
    if (!sh.ok) return sh;
    shadowDepth = sh.value;
  }

  const needsLdrBuffer =
    !directOutput &&
    (topology.fxaaEnabled || hasActiveStageFeature(features, ['after-tonemap', 'post']));
  let ldrColor: KernelGraphTextureHandle | undefined;
  if (needsLdrBuffer) {
    const ldr = builder.createTexture('standard-ldr-color', {
      format: 'rgba8unorm',
      colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    });
    if (!ldr.ok) return ldr;
    ldrColor = ldr.value;
  }

  const targets = createPipelineTargets({
    sceneColor: hdrColor,
    sceneDepth: mainDepth.value,
    ...(shadowDepth === undefined ? {} : { shadowMap: shadowDepth }),
    ...(ldrColor === undefined ? {} : { ldrColor }),
    outputTarget,
  });
  return ok({
    hdrColor,
    msaaColor,
    sceneColorTargets,
    mainDepth: mainDepth.value,
    shadowDepth,
    ldrColor,
    outputTarget,
    targets,
  });
}

function buildStandardShadowAndSkyPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const preShadow = runFeatureStages(builder, features, allocated.targets, ['before-shadow']);
  if (!preShadow.ok) return preShadow;
  if (allocated.shadowDepth !== undefined) {
    const sh = addShadowPass(builder, allocated.shadowDepth);
    if (!sh.ok) return sh;
  }
  const mid = runFeatureStages(builder, features, allocated.targets, [
    'after-shadow',
    'environment',
  ]);
  if (!mid.ok) return mid;
  const skyTarget = allocated.msaaColor ?? allocated.hdrColor;
  const directOutput = topology.directTargetOutput === true;
  if (topology.hasBackgroundTexture) {
    const bg = addBackgroundTexturePass(builder, skyTarget, directOutput);
    if (!bg.ok) return bg;
  } else if (topology.hasSkybox) {
    const sky = addSkyboxPass(builder, skyTarget, directOutput);
    if (!sky.ok) return sky;
  }
  return runFeatureStages(builder, features, allocated.targets, ['before-scene', 'before-opaque']);
}

function buildStandardGeometryPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  const isMsaa = allocated.msaaColor !== undefined;
  const opaqueResolve = isMsaa && !topology.hasTransparent ? allocated.hdrColor : undefined;
  const opaque = addOpaqueScenePass(
    builder,
    allocated.sceneColorTargets,
    opaqueResolve,
    topology.hasTransparent || topology.hasDebugLines,
    allocated.mainDepth,
    allocated.shadowDepth,
    topology.hasSkybox || topology.hasBackgroundTexture === true,
    topology.directTargetOutput === true,
    topology.hasExternalDepthTarget === true,
  );
  if (!opaque.ok) return opaque;

  const mid = runFeatureStages(builder, features, allocated.targets, [
    'after-depth',
    'after-opaque',
    'before-medium',
    'before-transparent',
  ]);
  if (!mid.ok) return mid;

  if (topology.hasTransparent) {
    const transpTargets =
      allocated.sceneColorTargets.length > 1 || isMsaa
        ? allocated.sceneColorTargets
        : [allocated.targets.currentColor];
    const transpResolve = isMsaa ? allocated.hdrColor : undefined;
    const transp = addTransparentScenePass(
      builder,
      transpTargets,
      transpResolve,
      topology.hasDebugLines,
      allocated.mainDepth,
      allocated.shadowDepth,
      topology.directTargetOutput === true,
    );
    if (!transp.ok) return transp;
  }

  if (topology.hasDebugLines) {
    const dbg = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasUiOverlay: false },
      isMsaa ? allocated.hdrColor : allocated.targets.currentColor,
      allocated.mainDepth,
      allocated.outputTarget,
    );
    if (!dbg.ok) return dbg;
  }

  if (topology.aoEnabled === true && topology.directTargetOutput !== true) {
    const aoRes = addSsaoPass(
      builder,
      allocated.targets,
      allocated.mainDepth,
      topology.hdrFormat,
      isMsaa,
    );
    if (!aoRes.ok) return aoRes;
  }

  return runFeatureStages(builder, features, allocated.targets, [
    'after-transparent',
    'scene',
    'before-post',
  ]);
}

function buildStandardPostAndPresentPhase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
): Result<void, KernelError> {
  if (topology.directTargetOutput === true) {
    const afterPost = runFeatureStages(builder, features, allocated.targets, [
      'after-post',
      'before-present',
    ]);
    if (!afterPost.ok) return afterPost;
    if (topology.hasReadback) {
      return builder.addReadbackPass('standard-readback', {
        source: allocated.outputTarget,
        ticketId: (frame) => frame.readbackTicketId ?? 0,
      });
    }
    return ok(undefined);
  }
  if (topology.bloomEnabled) {
    const bloom = addBloomPasses(builder, allocated.targets, topology.hdrFormat);
    if (!bloom.ok) return bloom;
  }

  const tonemapDest = allocated.ldrColor ?? allocated.outputTarget;
  const tm = addTonemapPass(
    builder,
    allocated.targets.currentColor,
    tonemapDest,
    allocated.ldrColor === undefined,
  );
  if (!tm.ok) return tm;
  allocated.targets.setCurrentColor(tonemapDest);

  const postStages = runFeatureStages(builder, features, allocated.targets, [
    'after-tonemap',
    'post',
  ]);
  if (!postStages.ok) return postStages;

  if (topology.fxaaEnabled) {
    const fxaa = addFxaaPass(builder, allocated.targets.currentColor, allocated.outputTarget);
    if (!fxaa.ok) return fxaa;
    allocated.targets.setCurrentColor(allocated.outputTarget);
  } else if (allocated.targets.currentColor.id !== allocated.outputTarget.id) {
    const copy = builder.addCopyTexturePass('standard-present-copy', {
      source: allocated.targets.currentColor,
      destination: allocated.outputTarget,
    });
    if (!copy.ok) return copy;
    allocated.targets.setCurrentColor(allocated.outputTarget);
  }

  const afterPost = runFeatureStages(builder, features, allocated.targets, ['after-post']);
  if (!afterPost.ok) return afterPost;

  if (topology.hasUiOverlay) {
    const ui = addDebugAndUiOverlayPasses(
      builder,
      { ...topology, hasDebugLines: false },
      allocated.hdrColor,
      allocated.mainDepth,
      allocated.outputTarget,
    );
    if (!ui.ok) return ui;
  }

  const prePresent = runFeatureStages(builder, features, allocated.targets, ['before-present']);
  if (!prePresent.ok) return prePresent;

  if (topology.hasReadback) {
    return builder.addReadbackPass('standard-readback', {
      source: allocated.outputTarget,
      ticketId: (frame) => frame.readbackTicketId ?? 0,
    });
  }
  return ok(undefined);
}

/**
 * Constructs a declarative Standard 3D PBR `KernelRenderPipeline` for the given immutable topology.
 * Compiles once per `(width, height, topology)` via `KernelGraphCache` and executes identically on
 * Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and Browser WebGL2 WASM closure.
 */
export function createKernelStandardPipeline(
  topology: KernelStandardGraphTopology,
): KernelRenderPipeline<KernelStandardPipelineFrame> {
  return {
    name: 'forgeax::kernel-standard',
    build(builder, features) {
      const allocRes = allocateStandardTargets(builder, topology, features);
      if (!allocRes.ok) return allocRes;
      const p1 = buildStandardShadowAndSkyPhase(builder, topology, features, allocRes.value);
      if (!p1.ok) return p1;
      const p2 = buildStandardGeometryPhase(builder, topology, features, allocRes.value);
      if (!p2.ok) return p2;
      return buildStandardPostAndPresentPhase(builder, topology, features, allocRes.value);
    },
  };
}
