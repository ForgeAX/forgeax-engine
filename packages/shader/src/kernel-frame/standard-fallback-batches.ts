import type { KernelUniformFallbackDraw } from './types.js';
import { sameUniformLayers } from './uniform-material-layers.js';

function hasWaveEFallbackPhysicalExtras(draw: KernelUniformFallbackDraw): boolean {
  return (
    draw.alphaHash === true ||
    draw.hasBumpMap === true ||
    draw.clippingPlane !== undefined ||
    (draw.clippingPlanes?.length ?? 0) > 0 ||
    (draw.clearcoat ?? 0) > 0 ||
    (draw.sheen ?? 0) > 0 ||
    draw.sheenColor !== undefined ||
    (draw.iridescence ?? 0) > 0 ||
    Math.abs(draw.anisotropy ?? 0) > 0
  );
}

export function isFallbackDrawInstancingEligible(draw: KernelUniformFallbackDraw): boolean {
  return (
    draw.skinned !== true &&
    !hasWaveEFallbackPhysicalExtras(draw) &&
    draw.customSurface === undefined &&
    (draw.depthBiasShaderId === undefined || draw.depthBiasShaderId === 0) &&
    (draw.primitiveTopology === undefined || draw.primitiveTopology === 'triangle-list')
  );
}

function sameOptionalArray(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
  len: number,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameFallbackDrawGeometry(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.meshId === b.meshId &&
    a.indexCount === b.indexCount &&
    a.vertexCount === b.vertexCount &&
    a.isUint32Index === b.isUint32Index &&
    a.firstIndex === b.firstIndex &&
    a.baseVertex === b.baseVertex &&
    a.firstVertex === b.firstVertex
  );
}

function sameFallbackDrawRenderState(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.transparent === b.transparent &&
    a.additive === b.additive &&
    a.blendMode === b.blendMode &&
    a.premultipliedAlpha === b.premultipliedAlpha &&
    a.mirroredFrontFace === b.mirroredFrontFace &&
    a.masked === b.masked &&
    a.alphaHash === b.alphaHash &&
    a.alphaCutoff === b.alphaCutoff &&
    a.doubleSided === b.doubleSided &&
    a.cullMode === b.cullMode &&
    a.depthWrite === b.depthWrite &&
    a.depthTest === b.depthTest &&
    a.depthCompare === b.depthCompare
  );
}

function sameFallbackDrawCoreParams(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.unlit === b.unlit &&
    a.fog === b.fog &&
    a.toneMapped === b.toneMapped &&
    a.vertexColors === b.vertexColors &&
    a.flatShading === b.flatShading &&
    a.specularAa === b.specularAa &&
    a.mobileBrdf === b.mobileBrdf &&
    a.flipYBaseColor === b.flipYBaseColor &&
    a.hasAlphaTexture === b.hasAlphaTexture &&
    a.alphaTextureChannel === b.alphaTextureChannel &&
    a.roughness === b.roughness &&
    a.metallic === b.metallic &&
    a.normalScale === b.normalScale &&
    a.normalScaleY === b.normalScaleY &&
    a.specularIntensity === b.specularIntensity &&
    a.occlusionStrength === b.occlusionStrength &&
    a.envMapIntensity === b.envMapIntensity &&
    a.receiveShadow === b.receiveShadow &&
    a.lightingChannels === b.lightingChannels
  );
}

function sameFallbackDrawPhysicalParams(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.hasBumpMap === b.hasBumpMap &&
    a.bumpScale === b.bumpScale &&
    a.clearcoat === b.clearcoat &&
    a.clearcoatRoughness === b.clearcoatRoughness &&
    a.sheen === b.sheen &&
    a.sheenRoughness === b.sheenRoughness &&
    a.ior === b.ior &&
    a.iridescence === b.iridescence &&
    a.iridescenceIor === b.iridescenceIor &&
    a.iridescenceThicknessMin === b.iridescenceThicknessMin &&
    a.iridescenceThicknessMax === b.iridescenceThicknessMax &&
    a.anisotropy === b.anisotropy &&
    a.anisotropyRotation === b.anisotropyRotation &&
    sameOptionalArray(a.sheenColor, b.sheenColor, 3) &&
    sameOptionalArray(a.clippingPlane, b.clippingPlane, 4)
  );
}

function sameFallbackDrawMaterialParams(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return sameFallbackDrawCoreParams(a, b) && sameFallbackDrawPhysicalParams(a, b);
}

function sameFallbackDrawMaterialBindings(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    a.uniformStandardOnly === b.uniformStandardOnly &&
    sameUniformLayers(a.uniformLayers, b.uniformLayers) &&
    a.standardLayout?.textureMask === b.standardLayout?.textureMask &&
    a.baseColorTexId === b.baseColorTexId &&
    a.normalTexId === b.normalTexId &&
    a.metallicRoughnessTexId === b.metallicRoughnessTexId &&
    a.emissiveTexId === b.emissiveTexId &&
    a.occlusionTexId === b.occlusionTexId &&
    a.samplerId === b.samplerId &&
    sameOptionalArray(a.baseColor, b.baseColor, 4) &&
    sameOptionalArray(a.tint, b.tint, 4) &&
    sameOptionalArray(a.emissive, b.emissive, 3) &&
    sameOptionalArray(a.uvTransform, b.uvTransform, 6)
  );
}

export function canBatchFallbackDraws(
  a: KernelUniformFallbackDraw,
  b: KernelUniformFallbackDraw,
): boolean {
  return (
    sameFallbackDrawGeometry(a, b) &&
    sameFallbackDrawRenderState(a, b) &&
    sameFallbackDrawMaterialParams(a, b) &&
    sameFallbackDrawMaterialBindings(a, b)
  );
}

export function groupBatchableFallbackDraws(
  slice: readonly KernelUniformFallbackDraw[],
): KernelUniformFallbackDraw[][] {
  const groups: KernelUniformFallbackDraw[][] = [];
  for (let si = 0; si < slice.length; si++) {
    const item = slice[si] as KernelUniformFallbackDraw;
    let placed = false;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi] as KernelUniformFallbackDraw[];
      if (canBatchFallbackDraws(g[0] as KernelUniformFallbackDraw, item)) {
        g.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([item]);
  }
  return groups;
}

// A skin or other non-batchable draw can split an opaque run as the camera
// moves. Keep the singleton on the instanced layout when its adjacent siblings
// still need that program. Never move work across the intervening draws.
function bordersInstanceRun(
  draw: KernelUniformFallbackDraw,
  draws: readonly KernelUniformFallbackDraw[],
  boundary: number,
  step: 1 | -1,
): boolean {
  let i = boundary;
  for (;;) {
    const next = draws[i];
    if (!next || next.transparent) return false;
    if (isFallbackDrawInstancingEligible(next)) {
      if (!canBatchFallbackDraws(draw, next)) return false;
      const peer = draws[i + step];
      return !!peer && isFallbackDrawInstancingEligible(peer) && canBatchFallbackDraws(draw, peer);
    }
    i += step;
  }
}

export function usesOpaqueInstancePage(
  group: readonly KernelUniformFallbackDraw[],
  draws: readonly KernelUniformFallbackDraw[],
  start: number,
  end: number,
): boolean {
  if (group.length > 1) return true;
  const draw = group[0];
  if (!draw || draw.transparent || !isFallbackDrawInstancingEligible(draw)) return false;
  // Only the edge groups look outside their slice. Each gap is visited at
  // most once per direction. No per-mesh history or extra program lookup.
  return (
    (draw === draws[start] && bordersInstanceRun(draw, draws, start - 1, -1)) ||
    (draw === draws[end - 1] && bordersInstanceRun(draw, draws, end, 1))
  );
}
