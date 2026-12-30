// Wave D Real ECS PBR Weighted Blended OIT Graph Passes (#5418, R3-P0-1):
//   - Allocates `[oit-accum, oit-weight]` via `allocateOitTargets` (with 4x MSAA resolve when MSAA active)
//   - Renders `standard-oit-accumulate` using real PBR/Unlit WBOIT shaders (`WGSL_KERNEL_4BGL_PBR_OIT*`,
//     `WGSL_KERNEL_4BGL_SKINNED_OIT*`, `WGSL_KERNEL_UNIFORM_PBR_OIT*`, `WGSL_KERNEL_UNIFORM_UNLIT_OIT`)
//   - Publishes `targets.extras['oit-accum']` and `targets.extras['oit-weight']`
//   - Emits `standard-oit-composite` via `addStandardOitCompositePass`.

import {
  addStandardOitCompositePass,
  allocateOitTargets,
  createOitAccumulateColorAttachments,
  OIT_ACCUMULATE_PASS_NAME,
  type OitGraphTargets,
  partitionOitTransparentDraws,
} from './features/oit-composite-feature.js';
import type {
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import { DRAW_FLAG_INSTANCING, SORT_MATERIAL_PSO } from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId } from './kernel-primitives.js';
import {
  type KernelError,
  ok,
  PASS_TAG_FORWARD_TRANSPARENT,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  type Result,
} from './kernel-primitives.js';
import { UNIFORM_PBR_FLAGS_OIT_ALL } from './shaders.js';
import {
  applyPassViewportScissor,
  type KernelStandardGraphTopology,
  prepareScene4BglBindings,
} from './standard-graph-passes.js';
import {
  type KernelStandardPipelineFrame,
  type KernelUniformFallbackDraw,
  shouldRenderStandardOitPass,
  type UniformPbrOitVariantKind,
} from './types.js';

export { resolveTransparentMaterialQueue } from './features/feature-contracts.js';

import { fallbackVertexLayoutId, usesSingleWeightVertices } from './uniform-vertex-layout.js';

export interface AddStandardOitPassesInput {
  readonly topology: KernelStandardGraphTopology;
  readonly targets: MutableKernelPipelineTargets;
  readonly targetColor: KernelGraphTextureHandle;
  readonly resolveColor?: KernelGraphTextureHandle | undefined;
  readonly depthHandle: KernelGraphTextureHandle;
  readonly depthHasStencil: boolean;
  readonly shadowDepth?: KernelGraphTextureHandle | undefined;
  readonly spotShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly contactMask?: KernelGraphTextureHandle | undefined;
  readonly forwardHzb?: KernelGraphTextureHandle | undefined;
  readonly forwardSsaoMask?: KernelGraphTextureHandle | undefined;
  readonly ssrHistoryRead?: KernelGraphTextureHandle | undefined;
  readonly dynamicGiHzb?: KernelGraphTextureHandle | undefined;
  readonly dynamicGiSsrBackdrop?: KernelGraphTextureHandle | undefined;
  readonly dynamicGiTranslucencyGi?: KernelGraphTextureHandle | undefined;
  readonly volumetricFog3d?: KernelGraphTextureHandle | undefined;
  readonly prepareFallbackOit?: (
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    draws: readonly KernelUniformFallbackDraw[],
  ) => readonly PreparedFallbackOitItem[];
}

export interface PreparedFallbackOitItem {
  readonly draw: KernelUniformFallbackDraw;
  readonly binding: BindingSetId;
  readonly variantFlags?: number | undefined;
}

function resolveFallbackOitVariantKind(draw: KernelUniformFallbackDraw): UniformPbrOitVariantKind {
  if (draw.skinned === true) return 'skinned-oit';
  if (
    draw.oitPremultiplied === true ||
    draw.premultipliedAlpha === true ||
    draw.blendMode === 'premultiplied'
  ) {
    return 'oit-premul';
  }
  if (draw.unlit === true) return 'unlit-oit';
  return 'oit';
}

function selectLegacyFallbackOitShader(
  frame: KernelStandardPipelineFrame,
  kind: UniformPbrOitVariantKind,
): ShaderProgramId {
  switch (kind) {
    case 'skinned-oit':
      return frame.shaders.uniformPbrSkinnedOit ?? (0 as ShaderProgramId);
    case 'oit-premul':
      return (
        frame.shaders.uniformPbrOitPremultiplied ??
        frame.shaders.uniformPbrOit ??
        (0 as ShaderProgramId)
      );
    case 'unlit-oit':
      return frame.shaders.uniformUnlitOit && frame.shaders.uniformUnlitOit !== 0
        ? frame.shaders.uniformUnlitOit
        : (frame.shaders.uniformPbrOit ?? (0 as ShaderProgramId));
    default:
      return frame.shaders.uniformPbrOit ?? (0 as ShaderProgramId);
  }
}

function selectFallbackOitShader(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  variantFlags: number,
): ShaderProgramId {
  const kind = resolveFallbackOitVariantKind(draw);
  if (frame.getUniformPbrOitShader !== undefined) {
    return frame.getUniformPbrOitShader(kind, variantFlags, usesSingleWeightVertices(draw));
  }
  return selectLegacyFallbackOitShader(frame, kind);
}

function oitFallbackStateBits(draw: KernelUniformFallbackDraw): number {
  const cull =
    draw.cullMode === 'none' || draw.doubleSided === true
      ? RENDER_STATE_CULL_NONE
      : draw.cullMode === 'front'
        ? RENDER_STATE_CULL_FRONT
        : RENDER_STATE_CULL_BACK;
  return RENDER_STATE_DEPTH_GREATER_EQUAL | cull;
}

function encode4BglOitAccumulate(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  minTransparentQueue: number,
  extraBindings: BindingSetId | 0,
): void {
  if (frame.skipScene4BglDraw) return;
  const oitShader = frame.shaders.pbrOit;
  if (oitShader === undefined || oitShader === 0) return;
  const layerMask = frame.camera.cullMask ?? 0xffff_ffff;
  const emit = (minQ: number, maxQ: number, overrideShader: ShaderProgramId) => {
    if (overrideShader === 0 || minQ > maxQ) return;
    pass.drawRenderers({
      cullId: frame.mainCullId,
      passTag: PASS_TAG_FORWARD_TRANSPARENT,
      sortMode: SORT_MATERIAL_PSO,
      drawFlags: DRAW_FLAG_INSTANCING,
      queueMin: minQ,
      queueMax: maxQ,
      layerMask,
      viewUniformOffset: frame.viewUniformOffset,
      viewUniformLength: frame.viewUniformLength,
      extraBindings,
      overrideShader,
      passAttachmentId: 2,
    });
  };
  // 4 non-overlapping OIT sub-bands (leaving 3900..3999 custom-shadow & 4000..5000 sorted non-OIT):
  //   - [minTransparentQueue..3199]: rigid straight OIT (`pbrOit`)
  //   - [3200..3499]:                rigid premultiplied OIT (`pbrOitPremultiplied`)
  //   - [3500..3699]:                skinned straight OIT (`skinnedPbrOit`)
  //   - [3700..3899]:                skinned premultiplied OIT (`skinnedPbrOitPremultiplied`)
  const premulOit = frame.shaders.pbrOitPremultiplied || oitShader;
  emit(minTransparentQueue, 3199, oitShader);
  emit(3200, 3499, premulOit);
  if (frame.skinnedObjectCount > 0) {
    const skinnedOit = frame.shaders.skinnedPbrOit ?? (0 as ShaderProgramId);
    const skinnedPremulOit = frame.shaders.skinnedPbrOitPremultiplied || skinnedOit;
    emit(3500, 3699, skinnedOit);
    emit(3700, 3899, skinnedPremulOit);
  }
}

function encodeFallbackOitAccumulate(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  prepared: readonly PreparedFallbackOitItem[],
): void {
  let activeShader: ShaderProgramId | undefined;
  let activeBits = -1;
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    if (item === undefined) continue;
    const draw = item.draw;
    const shader = selectFallbackOitShader(
      frame,
      draw,
      item.variantFlags ?? UNIFORM_PBR_FLAGS_OIT_ALL,
    );
    if (shader === 0) continue;
    const bits = oitFallbackStateBits(draw);
    if (activeShader !== shader || activeBits !== bits) {
      pass.setShaderPipeline(shader, bits, 2, fallbackVertexLayoutId(draw));
      activeShader = shader;
      activeBits = bits;
    }
    pass.setBindGroup(0, item.binding);
    pass.setVertexBuffer(0, draw.meshId);
    if (draw.indexCount > 0) {
      pass.setIndexBuffer(draw.meshId, draw.isUint32Index);
      pass.drawIndexed(draw.indexCount, 1, draw.firstIndex, draw.baseVertex, 0);
    } else if (draw.vertexCount > 0) {
      pass.draw(draw.vertexCount, 1, draw.firstVertex, 0);
    }
  }
}

/** Partitions WebGL2 fallback transparent draws using authoritative `classifyOitMaterial` rules. */
export function partitionFallbackTransparentOitDraws(
  fallbackDraws: readonly KernelUniformFallbackDraw[],
): {
  readonly oitDraws: readonly KernelUniformFallbackDraw[];
  readonly sortedTransparentDraws: readonly KernelUniformFallbackDraw[];
} {
  const transparentOnly: KernelUniformFallbackDraw[] = [];
  for (let i = 0; i < fallbackDraws.length; i++) {
    const d = fallbackDraws[i] as KernelUniformFallbackDraw;
    if (d.transparent) transparentOnly.push(d);
  }
  return partitionOitTransparentDraws(transparentOnly, (d) => ({
    transparent: d.transparent,
    blendMode: d.blendMode,
    additive: d.additive,
    premultipliedAlpha: d.premultipliedAlpha,
    depthWrite: d.depthWrite,
    transmission: d.transmission,
    decal: d.decal === true || d.customSurface !== undefined,
    alphaToCoverage: d.alphaToCoverage,
    skinned: d.skinned,
    supportsSkinnedOit: true,
    unlit: d.unlit,
    primitiveTopology: d.primitiveTopology,
  }));
}

function collectOitReads(
  handles: readonly (KernelGraphTextureHandle | undefined)[],
): KernelGraphTextureHandle[] {
  const out: KernelGraphTextureHandle[] = [];
  for (const h of handles) {
    if (h !== undefined) out.push(h);
  }
  return out;
}

/**
 * Emits `standard-oit-accumulate` + `standard-oit-composite` for real ECS PBR WBOIT (#5418).
 * Does not publish `oit-accum`/`oit-weight` to `targets.extras` because `standard-oit-composite`
 * already owns the single 1x composite pass (preventing duplicate `kernel.oit.composite`).
 */
export function addStandardOitPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: AddStandardOitPassesInput,
): Result<OitGraphTargets, KernelError> {
  const { topology, targetColor, resolveColor, depthHandle, depthHasStencil } = input;
  const sampleCount: 1 | 4 = topology.sampleCount === 4 ? 4 : 1;
  const oitRes = allocateOitTargets(builder, {
    r16floatRenderable: topology.r16floatRenderable !== false,
    sampleCount,
    ...(topology.renderScale !== undefined && topology.renderScale < 0.999
      ? { scale: topology.renderScale }
      : {}),
  });
  if (!oitRes.ok) return oitRes;
  const oit = oitRes.value;

  const oitHzb = input.dynamicGiHzb ?? input.forwardHzb;
  const oitSsr = input.dynamicGiSsrBackdrop ?? input.ssrHistoryRead;
  const oitSsao = input.dynamicGiTranslucencyGi ?? input.forwardSsaoMask;
  const hasDynamicGiOitExtras =
    input.dynamicGiTranslucencyGi !== undefined ||
    input.dynamicGiHzb !== undefined ||
    input.dynamicGiSsrBackdrop !== undefined ||
    input.volumetricFog3d !== undefined;
  const reads = collectOitReads([
    input.shadowDepth,
    input.spotShadowDepth,
    input.pointShadowDepth,
    input.contactMask,
    oitHzb,
    oitSsao,
    oitSsr,
    input.volumetricFog3d,
  ]);

  let preparedFallback: readonly PreparedFallbackOitItem[] = [];
  let oitExtraBindSet: BindingSetId | 0 = 0;

  const accumPass = builder.addRasterPass(OIT_ACCUMULATE_PASS_NAME, {
    when: (frame) =>
      !frame.compositeOnly && frame.oitEnabled === true && shouldRenderStandardOitPass(frame),
    reads,
    colorAttachments: createOitAccumulateColorAttachments(oit),
    depthAttachment: {
      target: depthHandle,
      readOnly: true,
      ...(depthHasStencil ? { stencilReadOnly: true } : {}),
    },
    prepare(frame, res) {
      if (frame.supportsScene4Bgl) {
        if (hasDynamicGiOitExtras) {
          oitExtraBindSet = prepareScene4BglBindings(
            frame,
            res,
            true,
            input.shadowDepth,
            undefined,
            undefined,
            oitHzb,
            oitSsr,
            oitSsao,
            input.volumetricFog3d,
          );
        } else {
          oitExtraBindSet = 0;
          if (frame.shadowBindSet === 0) {
            prepareScene4BglBindings(
              frame,
              res,
              false,
              input.shadowDepth,
              undefined,
              input.contactMask,
              input.forwardHzb,
              input.ssrHistoryRead,
              input.forwardSsaoMask,
            );
          }
        }
        preparedFallback = [];
        return;
      }
      if (input.prepareFallbackOit === undefined) {
        preparedFallback = [];
        return;
      }
      const oitDraws = frame.oitFallbackDraws ?? [];
      preparedFallback = oitDraws.length > 0 ? input.prepareFallbackOit(frame, res, oitDraws) : [];
    },
    encode(pass, frame) {
      applyPassViewportScissor(pass, frame);
      if (frame.supportsScene4Bgl) {
        encode4BglOitAccumulate(
          pass,
          frame,
          topology.hasWaterSlw === true ? 2551 : 2501,
          oitExtraBindSet !== 0 ? oitExtraBindSet : frame.shadowBindSet,
        );
      } else {
        encodeFallbackOitAccumulate(pass, frame, preparedFallback);
      }
    },
  });
  if (!accumPass.ok) return accumPass;

  // Authoritative `9f09ae2490~1:standard-transparency.ts:346`: the weighted OIT targets
  // are already resolved to 1x before compositing, so composite runs at sampleCount=1 onto
  // the resolved single-sample HDR scene color (`resolveColor ?? targetColor`).
  const compositeTarget = resolveColor ?? targetColor;
  const compPass = addStandardOitCompositePass(builder, {
    accum: oit.accum,
    weight: oit.weight,
    targetColor: compositeTarget,
    compositeShader: (frame) => frame.shaders.oitComposite,
    when: (frame) =>
      !frame.compositeOnly && frame.oitEnabled === true && shouldRenderStandardOitPass(frame),
  });
  if (!compPass.ok) return compPass;

  return ok(oit);
}
