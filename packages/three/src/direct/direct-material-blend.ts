// Three.js WebGPU blend-state, stencil-state mapping and built-in normal material WGSL for Direct-to-RenderKernel.

import type { KernelDepthStencilDesc } from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  ConstantAlphaFactor,
  ConstantColorFactor,
  CustomBlending,
  DecrementStencilOp,
  DecrementWrapStencilOp,
  DstAlphaFactor,
  DstColorFactor,
  EqualStencilFunc,
  GreaterEqualStencilFunc,
  GreaterStencilFunc,
  IncrementStencilOp,
  IncrementWrapStencilOp,
  InvertStencilOp,
  LessEqualStencilFunc,
  LessStencilFunc,
  type Material,
  MaxEquation,
  MinEquation,
  MultiplyBlending,
  NeverStencilFunc,
  NoBlending,
  NormalBlending,
  NotEqualStencilFunc,
  OneFactor,
  OneMinusConstantAlphaFactor,
  OneMinusConstantColorFactor,
  OneMinusDstAlphaFactor,
  OneMinusDstColorFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  ReplaceStencilOp,
  ReverseSubtractEquation,
  SrcAlphaFactor,
  SrcAlphaSaturateFactor,
  SrcColorFactor,
  SubtractEquation,
  SubtractiveBlending,
  ZeroFactor,
  ZeroStencilOp,
} from 'three/src/Three.Core.js';

export const NORMAL_MATERIAL_SURFACE_WGSL = `  let norm_vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz);
  let norm_srgb = clamp(norm_vn * 0.5 + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0));
  base = vec3<f32>(
    select(pow((norm_srgb.r + 0.055) / 1.055, 2.4), norm_srgb.r / 12.92, norm_srgb.r <= 0.04045),
    select(pow((norm_srgb.g + 0.055) / 1.055, 2.4), norm_srgb.g / 12.92, norm_srgb.g <= 0.04045),
    select(pow((norm_srgb.b + 0.055) / 1.055, 2.4), norm_srgb.b / 12.92, norm_srgb.b <= 0.04045),
  );
  alpha = clamp(u_mat.albedo.a * in.tint.a, 0.0, 1.0);`;

function mapBlendFactor(factor: number): GPUBlendFactor {
  switch (factor) {
    case ZeroFactor:
      return 'zero';
    case OneFactor:
      return 'one';
    case SrcColorFactor:
      return 'src';
    case OneMinusSrcColorFactor:
      return 'one-minus-src';
    case SrcAlphaFactor:
      return 'src-alpha';
    case OneMinusSrcAlphaFactor:
      return 'one-minus-src-alpha';
    case DstColorFactor:
      return 'dst';
    case OneMinusDstColorFactor:
      return 'one-minus-dst';
    case DstAlphaFactor:
      return 'dst-alpha';
    case OneMinusDstAlphaFactor:
      return 'one-minus-dst-alpha';
    case SrcAlphaSaturateFactor:
      return 'src-alpha-saturated';
    case ConstantColorFactor:
      return 'constant';
    case OneMinusConstantColorFactor:
      return 'one-minus-constant';
    case ConstantAlphaFactor:
      return 'constant';
    case OneMinusConstantAlphaFactor:
      return 'one-minus-constant';
    default:
      return 'one';
  }
}

function mapBlendOperation(equation: number): GPUBlendOperation {
  switch (equation) {
    case SubtractEquation:
      return 'subtract';
    case ReverseSubtractEquation:
      return 'reverse-subtract';
    case MinEquation:
      return 'min';
    case MaxEquation:
      return 'max';
    default:
      return 'add';
  }
}

export interface ResolvedMaterialBlend {
  readonly blendState?: GPUBlendState | undefined;
  readonly blendKey: string;
  readonly usesBlending: boolean;
}

const PRESERVE_OPAQUE_ALPHA_COMPONENT: GPUBlendComponent = {
  srcFactor: 'zero',
  dstFactor: 'one',
  operation: 'add',
};

/**
 * Returns true when `blendState.alpha` can reduce an already-opaque (`1.0`) destination alpha
 * below `1.0` (e.g. `CustomBlending` with `blendSrcAlpha = ZeroFactor, blendDstAlpha = OneMinusSrcAlphaFactor`).
 */
export function canBlendReduceOpaqueAlpha(blendState: GPUBlendState): boolean {
  const a = blendState.alpha;
  const op = a.operation ?? 'add';
  const src = a.srcFactor ?? 'one';
  const dst = a.dstFactor ?? 'zero';
  if ((op === 'add' || op === 'max') && dst === 'one') return false;
  if (op === 'add' && src === 'one' && dst === 'one-minus-src-alpha') return false;
  return true;
}

function withOpaqueAlphaPreservation(
  resolved: ResolvedMaterialBlend,
  preserveOpaqueAlpha: boolean,
): ResolvedMaterialBlend {
  if (
    !preserveOpaqueAlpha ||
    resolved.blendState === undefined ||
    !canBlendReduceOpaqueAlpha(resolved.blendState)
  ) {
    return resolved;
  }
  return {
    usesBlending: resolved.usesBlending,
    blendState: {
      color: resolved.blendState.color,
      alpha: PRESERVE_OPAQUE_ALPHA_COMPONENT,
    },
    blendKey: `${resolved.blendKey}:opaque-a`,
  };
}

export function resolveThreeMaterialBlend(
  material: Material,
  preserveOpaqueAlpha = false,
): ResolvedMaterialBlend {
  const blending = material.blending;
  if (blending === NoBlending) {
    return { blendKey: 'none', usesBlending: false };
  }
  const active = blending !== NormalBlending || material.transparent === true;
  if (!active) {
    return { blendKey: 'none', usesBlending: false };
  }
  if (blending === CustomBlending) {
    const srcColor = mapBlendFactor(material.blendSrc);
    const dstColor = mapBlendFactor(material.blendDst);
    const opColor = mapBlendOperation(material.blendEquation);
    const srcAlpha = mapBlendFactor(material.blendSrcAlpha ?? material.blendSrc);
    const dstAlpha = mapBlendFactor(material.blendDstAlpha ?? material.blendDst);
    const opAlpha = mapBlendOperation(material.blendEquationAlpha ?? material.blendEquation);
    return withOpaqueAlphaPreservation(
      {
        usesBlending: true,
        blendState: {
          color: { srcFactor: srcColor, dstFactor: dstColor, operation: opColor },
          alpha: { srcFactor: srcAlpha, dstFactor: dstAlpha, operation: opAlpha },
        },
        blendKey: `custom:${srcColor}:${dstColor}:${opColor}:${srcAlpha}:${dstAlpha}:${opAlpha}`,
      },
      preserveOpaqueAlpha,
    );
  }
  const premul = material.premultipliedAlpha === true;
  if (blending === NormalBlending && !premul) {
    return { blendKey: 'normal', usesBlending: true };
  }
  if (blending === AdditiveBlending && !premul) {
    return { blendKey: 'additive', usesBlending: true };
  }
  return withOpaqueAlphaPreservation(
    resolveNonDefaultPresetBlend(blending, premul),
    preserveOpaqueAlpha,
  );
}

function resolveNonDefaultPresetBlend(blending: number, premul: boolean): ResolvedMaterialBlend {
  if (blending === NormalBlending && premul) {
    return {
      usesBlending: true,
      blendKey: 'normal-premul',
      blendState: {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      },
    };
  }
  if (blending === AdditiveBlending && premul) {
    return {
      usesBlending: true,
      blendKey: 'additive-premul',
      blendState: {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      },
    };
  }
  if (blending === SubtractiveBlending) {
    return {
      usesBlending: true,
      blendKey: 'subtractive',
      blendState: {
        color: { srcFactor: 'zero', dstFactor: 'one-minus-src', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      },
    };
  }
  if (blending === MultiplyBlending) {
    return {
      usesBlending: true,
      blendKey: 'multiply',
      blendState: {
        color: { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      },
    };
  }
  return { blendKey: 'normal', usesBlending: true };
}

function mapStencilCompare(func: number): GPUCompareFunction {
  switch (func) {
    case NeverStencilFunc:
      return 'never';
    case LessStencilFunc:
      return 'less';
    case EqualStencilFunc:
      return 'equal';
    case LessEqualStencilFunc:
      return 'less-equal';
    case GreaterStencilFunc:
      return 'greater';
    case NotEqualStencilFunc:
      return 'not-equal';
    case GreaterEqualStencilFunc:
      return 'greater-equal';
    default:
      return 'always';
  }
}

function mapStencilOp(op: number): GPUStencilOperation {
  switch (op) {
    case ZeroStencilOp:
      return 'zero';
    case ReplaceStencilOp:
      return 'replace';
    case IncrementStencilOp:
      return 'increment-clamp';
    case DecrementStencilOp:
      return 'decrement-clamp';
    case InvertStencilOp:
      return 'invert';
    case IncrementWrapStencilOp:
      return 'increment-wrap';
    case DecrementWrapStencilOp:
      return 'decrement-wrap';
    default:
      return 'keep';
  }
}

export interface ResolvedMaterialStencil {
  readonly stencilWrite: boolean;
  readonly stencilRef: number;
  readonly stencilKey: string;
  readonly depthStencil?: KernelDepthStencilDesc | undefined;
}

export function resolveThreeMaterialStencil(material: Material): ResolvedMaterialStencil {
  if (material.stencilWrite !== true) {
    return { stencilWrite: false, stencilRef: 0, stencilKey: 'none' };
  }
  const compare = mapStencilCompare(material.stencilFunc);
  const failOp = mapStencilOp(material.stencilFail);
  const depthFailOp = mapStencilOp(material.stencilZFail);
  const passOp = mapStencilOp(material.stencilZPass);
  const readMask = (material.stencilFuncMask ?? 0xff) & 0xff;
  const writeMask = (material.stencilWriteMask ?? 0xff) & 0xff;
  const ref = (material.stencilRef ?? 0) & 0xff;
  const face: GPUStencilFaceState = { compare, failOp, depthFailOp, passOp };
  return {
    stencilWrite: true,
    stencilRef: ref,
    stencilKey: `${compare}:${failOp}:${depthFailOp}:${passOp}:${readMask}:${writeMask}`,
    depthStencil: {
      format: 'depth24plus-stencil8',
      stencilFront: face,
      stencilBack: face,
      stencilReadMask: readMask,
      stencilWriteMask: writeMask,
    },
  };
}
