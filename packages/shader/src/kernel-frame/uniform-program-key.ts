import type { KernelDepthStencilDesc } from './kernel-interfaces.js';
import type { UniformPbrVariantKind, UniformShading } from './types.js';
import { admittedCoatMap } from './uniform-material-layers.js';

const uniformKindCode = (kind: UniformPbrVariantKind): number => {
  switch (kind) {
    case 'opaque':
      return 0;
    case 'transparent':
      return 1;
    case 'instanced':
      return 2;
    case 'opaque-skinned':
      return 3;
    case 'opaque-single-matrix':
      return 4;
    case 'transparent-skinned':
      return 5;
    case 'line-list':
      return 6;
    case 'line-strip':
      return 7;
    case 'points':
      return 8;
    case 'forward-screen':
      return 9;
    case 'forward-screen-skinned':
      return 10;
    case 'forward-screen-instanced':
      return 11;
  }
};
const formatUniformProgramStringKey = (
  kind: UniformPbrVariantKind,
  flags: number,
  textureMask: number | undefined,
  depth: KernelDepthStencilDesc | undefined,
  filter: number,
  standardOnly: boolean,
  flatShading: boolean | undefined,
  defaultOpaque: boolean | undefined,
  layers: UniformShading['uniformLayers'],
  singleWeight: boolean,
  nonMetal: boolean,
  noAa: boolean,
  mobileBrdf: boolean,
): string => {
  const material = layers ? `:l${layers.bits}:${admittedCoatMap(layers, textureMask, flags)}` : '';
  const variant = `${kind}:${flags}${singleWeight ? ':sw52' : ''}${material}:${filter}:${+standardOnly}${nonMetal ? ':nonmetal' : ''}${flatShading ? ':flat' : noAa ? ':no-aa' : ''}${defaultOpaque ? ':opaque' : ''}${mobileBrdf ? ':mobile-brdf' : ''}`;
  return depth === undefined
    ? variant
    : `${variant}:${depth.depthWriteEnabled}:${depth.depthCompare}:${depth.depthBias}:${depth.depthBiasSlopeScale}:${depth.depthBiasClamp}`;
};
export const buildUniformProgramKey = (
  kind: UniformPbrVariantKind,
  flags: number,
  textureMask: number | undefined,
  depth: KernelDepthStencilDesc | undefined,
  filter: number,
  standardOnly: boolean,
  flatShading: boolean | undefined,
  defaultOpaque: boolean | undefined,
  layers: UniformShading['uniformLayers'],
  singleWeight: boolean,
  nonMetal: boolean,
  noAa: boolean,
  mobileBrdf: boolean,
): string | number => {
  // Fast lossless integer key for the hot non-depth-biased, layer-free path (zero string alloc).
  // Layout: flags(0..15) | kind(16..19) | sw52(20) | stdOnly(21) | nonMetal(22) |
  //         flat/noAa(23..24) | opaque(25) | mobileBrdf(26) | filter(>=27, 0..127 -> <=34 bits < 2^53).
  if (
    depth === undefined &&
    layers === undefined &&
    filter >= 0 &&
    filter < 128 &&
    (filter | 0) === filter
  ) {
    const low =
      (flags |
        (uniformKindCode(kind) << 16) |
        (singleWeight ? 1 << 20 : 0) |
        (standardOnly ? 1 << 21 : 0) |
        (nonMetal ? 1 << 22 : 0) |
        ((flatShading ? 1 : noAa ? 2 : 0) << 23) |
        (defaultOpaque ? 1 << 25 : 0) |
        (mobileBrdf ? 1 << 26 : 0)) >>>
      0;
    return low + filter * 0x800_0000;
  }
  return formatUniformProgramStringKey(
    kind,
    flags,
    textureMask,
    depth,
    filter,
    standardOnly,
    flatShading,
    defaultOpaque,
    layers,
    singleWeight,
    nonMetal,
    noAa,
    mobileBrdf,
  );
};
