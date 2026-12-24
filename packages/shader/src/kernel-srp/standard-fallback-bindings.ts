import {
  StandardMaterialTextureSlot as Slot,
  STANDARD_MATERIAL_CORE_TIER0_MASK,
  standardBoundTextureMask,
  UNIFORM_COAT_BINDING,
  UNIFORM_COAT_ROUGHNESS_BINDING,
} from '../kernel/standard-material-slots.js';
import type { KernelGraphFrameResources } from './kernel-interfaces.js';
import type { UniformSliceRef } from './standard-fallback-depth-passes.js';
import { standardForwardTextureMask } from './standard-material-features.js';
import type { KernelStandardPipelineFrame, KernelUniformFallbackDraw } from './types.js';
import { admittedCoatMap } from './uniform-material-layers.js';

function fallbackMaterialTextureSlots(
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  oit: boolean,
): number {
  const shared =
    oit || (draw.customSurface === undefined && frame.getUniformPbrShader === undefined);
  return shared
    ? STANDARD_MATERIAL_CORE_TIER0_MASK
    : (draw.standardLayout?.boundTextureMask ??
        standardBoundTextureMask(standardForwardTextureMask(draw)));
}

export function bindFallbackMaterialSlots(
  builder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  frame: KernelStandardPipelineFrame,
  draw: KernelUniformFallbackDraw,
  sceneSlice: UniformSliceRef,
  variantFlags: number,
  oit: boolean,
): void {
  const slots = fallbackMaterialTextureSlots(frame, draw, oit);
  const whiteTex = frame.defaultWhiteTexture;
  if ((slots & (1 << Slot.baseColor)) !== 0)
    builder.bindTexture(1, draw.baseColorTexId ?? whiteTex);
  builder
    .bindSampler(2, draw.samplerId ?? frame.defaultMaterialSampler)
    .bindUniformSlice(3, sceneSlice.offset, sceneSlice.length);
  if ((slots & (1 << Slot.normal)) !== 0)
    builder.bindTexture(4, draw.normalTexId ?? frame.defaultFlatNormalTexture);
  if ((slots & (1 << Slot.metallicRoughness)) !== 0)
    builder.bindTexture(5, draw.metallicRoughnessTexId ?? whiteTex);
  if ((slots & (1 << Slot.emissive)) !== 0) builder.bindTexture(6, draw.emissiveTexId ?? whiteTex);
  if ((slots & (1 << Slot.occlusion)) !== 0)
    builder.bindTexture(7, draw.occlusionTexId ?? whiteTex);
  if (!oit && draw.uniformLayers && frame.getUniformPbrShader && !draw.customSurface)
    bindUniformCoat(
      builder,
      draw.uniformLayers,
      standardForwardTextureMask(draw),
      variantFlags,
      whiteTex,
    );
}

function bindUniformCoat(
  builder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  layers: NonNullable<KernelUniformFallbackDraw['uniformLayers']>,
  mask: number | undefined,
  variantFlags: number,
  whiteTex: KernelStandardPipelineFrame['defaultWhiteTexture'],
): void {
  const map = admittedCoatMap(layers, mask, variantFlags);
  if (map === 'none') return;
  builder.bindTexture(
    UNIFORM_COAT_BINDING,
    (map === 'roughness' ? layers.roughness : layers.strength) ?? whiteTex,
  );
  if (map === 'separate')
    builder.bindTexture(UNIFORM_COAT_ROUGHNESS_BINDING, layers.roughness ?? whiteTex);
}
