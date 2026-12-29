// Compile-time material & custom-surface eligibility classifier for Visibility Buffer compute shading,
// call-graph WGSL reachability + traceable affine vertex-UV analyzer, and full-equality ShadingBin table.

import { analyzeSurfaceV1Module } from '../../kernel/standard-material-lobes-wgsl.js';
import type { KernelShadingModel } from '../standard-material-contract.js';
import { DEFERRED_ELIGIBLE_MODELS, FORWARD_ONLY_LAYERS } from '../standard-material-features.js';
import {
  deriveStandardMaterialProgramKey,
  resolveMaterialGroup1Plan,
  type StandardMaterialShaderBuildInput,
} from '../standard-material-shader-layout.js';

export type VisibilityDerivativePolicy =
  | 'analytic-pixel'
  | 'analytic-traceable-uv'
  | 'explicit-grad-only';

export type VisibilityMaterialRejection =
  | {
      readonly code: 'alpha-masked-or-discard';
      readonly source:
        | 'alpha-mode'
        | 'alpha-hash'
        | 'alpha-to-coverage'
        | 'clipping-planes'
        | 'wgsl-discard';
      readonly detail: string;
      readonly symbol?: string | undefined;
    }
  | {
      readonly code: 'transparent-or-blended';
      readonly source:
        | 'alpha-blend'
        | 'additive'
        | 'multiplicative'
        | 'premultiplied'
        | 'forward-only-model';
      readonly detail: string;
    }
  | {
      readonly code: 'custom-depth-write';
      readonly builtin: 'frag_depth' | 'depth-state';
      readonly detail: string;
      readonly symbol?: string | undefined;
    }
  | {
      readonly code: 'implicit-derivative-or-untraceable-sample';
      readonly operation: string;
      readonly detail: string;
      readonly callChain?: readonly string[] | undefined;
    }
  | {
      readonly code: 'fragment-only-builtin';
      readonly builtin: string;
      readonly detail: string;
      readonly symbol?: string | undefined;
    }
  | {
      readonly code: 'vertex-deformation';
      readonly source:
        | 'skinned'
        | 'morph-targets'
        | 'vertex-displacement'
        | 'surface-deform-vertex';
      readonly detail: string;
    }
  | {
      readonly code: 'dithered-lod';
      readonly detail: string;
    }
  | {
      readonly code: 'extra-attachments-or-view-mode';
      readonly source:
        | 'non-compact-gbuffer'
        | 'compact-channels'
        | 'temporal-attachment'
        | 'msaa'
        | 'multi-view'
        | 'extra-attachment'
        | 'device-limits';
      readonly detail: string;
      readonly requiredLimit?: number | undefined;
      readonly actualLimit?: number | undefined;
    };

export type VisibilityRejectionCode = VisibilityMaterialRejection['code'];

export interface VisibilityShadeDeviceLimits {
  readonly maxStorageTexturesPerShaderStage?: number | undefined;
  readonly maxStorageBuffersPerShaderStage?: number | undefined;
  readonly maxSampledTexturesPerShaderStage?: number | undefined;
  readonly maxSamplersPerShaderStage?: number | undefined;
  readonly maxUniformBuffersPerShaderStage?: number | undefined;
}

export interface VisibilityViewEligibilityContext {
  readonly compactGbuffer?: boolean | undefined;
  readonly compactChannels?: boolean | undefined;
  readonly withTemporal?: boolean | undefined;
  readonly sampleCount?: number | undefined;
  readonly viewCount?: number | undefined;
  readonly extraAttachmentCount?: number | undefined;
  readonly deviceLimits?: VisibilityShadeDeviceLimits | undefined;
}

// Visibility compute reads the normal mode from the material table. The
// raster program's static choice does not create another visibility bin.
export interface VisibilityMaterialEligibilityInput
  extends Omit<StandardMaterialShaderBuildInput, 'flatShading' | 'specularAa' | 'mobileBrdf'> {
  readonly transparent?: boolean | undefined;
  readonly additive?: boolean | undefined;
  readonly multiplicativeBlend?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly blendMode?: string | undefined;
  readonly unlit?: boolean | undefined;
  readonly forwardOnlyInDeferred?: boolean | undefined;
  readonly hasMorphTargets?: boolean | undefined;
  readonly includeIndexBuffer?: boolean | undefined;
  readonly depthWrite?: boolean | undefined;
  readonly depthTest?: boolean | undefined;
  readonly depthCompare?: GPUCompareFunction | undefined;
  readonly stencilRef?: number | undefined;
  readonly customFragmentWgsl?: string | undefined;
  readonly customEntryPoint?: string | undefined;
  readonly view?: VisibilityViewEligibilityContext | undefined;
}

export interface VisibilityRequiredStageLimits {
  readonly storageTextures: number;
  readonly storageBuffers: number;
  readonly sampledTextures: number;
  readonly samplers: number;
  readonly uniformBuffers: number;
}

export type VisibilityMaterialEligibilityResult =
  | {
      readonly eligible: true;
      readonly tier: 0 | 1;
      readonly derivativePolicy: VisibilityDerivativePolicy;
      readonly loweredSurfaceModuleWgsl?: string | undefined;
      readonly requiredLimits: VisibilityRequiredStageLimits;
    }
  | {
      readonly eligible: false;
      readonly rejection: VisibilityMaterialRejection;
    };

const IMPLICIT_DERIVATIVE_BUILTINS = [
  'dpdx',
  'dpdxCoarse',
  'dpdxFine',
  'dpdy',
  'dpdyCoarse',
  'dpdyFine',
  'fwidth',
  'fwidthCoarse',
  'fwidthFine',
  'surfacePerturbNormal',
] as const;

const FRAGMENT_ONLY_BUILTINS = ['sample_index', 'sample_mask'] as const;

interface ParsedWgslFunction {
  readonly name: string;
  readonly paramsText: string;
  readonly returnHeaderText: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly bodyClean: string;
  readonly bodyRaw: string;
  readonly callees: readonly string[];
}

interface LoweredSpanReplacement {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface TraceableUvExpr {
  readonly dxWgsl: string;
  readonly dyWgsl: string;
  readonly isZeroGrad: boolean;
}

/**
 * Strips `//` line comments and nested `/* ... * /` block comments while preserving string length
 * and character indices 1-to-1 with the input WGSL source.
 */
export function stripWgslCommentsPreservingLength(source: string): string {
  const chars = Array.from(source);
  const len = chars.length;
  let i = 0;
  let blockDepth = 0;
  while (i < len) {
    const c = chars[i];
    const next = i + 1 < len ? chars[i + 1] : '';
    if (blockDepth > 0) {
      if (c === '/' && next === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (c === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        blockDepth -= 1;
        i += 2;
        continue;
      }
      if (c !== '\n') chars[i] = ' ';
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < len && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      blockDepth = 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return chars.join('');
}

function findMatchingDelimiter(
  text: string,
  openPos: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openPos; i < text.length; i++) {
    const ch = text[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectDirectCallees(bodyClean: string, selfName: string): readonly string[] {
  const found = new Set<string>();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let m = re.exec(bodyClean); m !== null; m = re.exec(bodyClean)) {
    const ident = m[1];
    if (ident !== undefined && ident !== selfName) {
      found.add(ident);
    }
  }
  return Array.from(found);
}

function parseWgslFunctions(
  rawSource: string,
  cleanSource: string,
): ReadonlyMap<string, ParsedWgslFunction> {
  const fns = new Map<string, ParsedWgslFunction>();
  const fnRe = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let match = fnRe.exec(cleanSource); match !== null; match = fnRe.exec(cleanSource)) {
    const name = match[1];
    if (name === undefined) continue;
    const openParen = cleanSource.indexOf('(', match.index);
    if (openParen < 0) continue;
    const closeParen = findMatchingDelimiter(cleanSource, openParen, '(', ')');
    if (closeParen < 0) continue;
    const openBrace = cleanSource.indexOf('{', closeParen + 1);
    if (openBrace < 0) continue;
    const closeBrace = findMatchingDelimiter(cleanSource, openBrace, '{', '}');
    if (closeBrace < 0) continue;
    const bodyStart = openBrace + 1;
    const bodyEnd = closeBrace;
    const bodyClean = cleanSource.slice(bodyStart, bodyEnd);
    const bodyRaw = rawSource.slice(bodyStart, bodyEnd);
    fns.set(name, {
      name,
      paramsText: cleanSource.slice(openParen + 1, closeParen),
      returnHeaderText: cleanSource.slice(closeParen + 1, openBrace),
      bodyStart,
      bodyEnd,
      bodyClean,
      bodyRaw,
      callees: collectDirectCallees(bodyClean, name),
    });
    fnRe.lastIndex = closeBrace + 1;
  }
  return fns;
}

function computeReachableCallChains(
  fns: ReadonlyMap<string, ParsedWgslFunction>,
  roots: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const chains = new Map<string, readonly string[]>();
  const queue: string[] = [];
  for (const root of roots) {
    if (fns.has(root) && !chains.has(root)) {
      chains.set(root, [root]);
      queue.push(root);
    }
  }
  while (queue.length > 0) {
    const curName = queue.shift();
    if (curName === undefined) break;
    const curFn = fns.get(curName);
    const curChain = chains.get(curName) ?? [curName];
    if (curFn === undefined) continue;
    for (const callee of curFn.callees) {
      if (fns.has(callee) && !chains.has(callee)) {
        chains.set(callee, [...curChain, callee]);
        queue.push(callee);
      }
    }
  }
  return chains;
}

function splitTopLevelArgs(argText: string): readonly string[] {
  const out: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < argText.length; i++) {
    const ch = argText[i];
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      out.push(argText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argText.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function stripOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const close = findMatchingDelimiter(s, 0, '(', ')');
    if (close !== s.length - 1) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isUnarySignOrExponentSign(expr: string, index: number, op: string): boolean {
  if (op !== '+' && op !== '-') return false;
  if (index === 0) return true;
  const prev = expr.slice(0, index).trimEnd();
  if (prev.length === 0) return true;
  const prevCh = prev[prev.length - 1] ?? '';
  if ('+-*/(,['.includes(prevCh)) return true;
  return /[0-9][eE]$/.test(prev);
}

function updateReverseDelimiterDepth(
  ch: string,
  depthParen: number,
  depthBracket: number,
): readonly [number, number, boolean] {
  if (ch === ')') return [depthParen + 1, depthBracket, true];
  if (ch === '(') return [depthParen - 1, depthBracket, true];
  if (ch === ']') return [depthParen, depthBracket + 1, true];
  if (ch === '[') return [depthParen, depthBracket - 1, true];
  return [depthParen, depthBracket, false];
}

function findLastTopLevelBinaryOp(
  expr: string,
  ops: readonly string[],
): { readonly index: number; readonly op: string } | undefined {
  let depthParen = 0;
  let depthBracket = 0;
  for (let i = expr.length - 1; i >= 0; i--) {
    const ch = expr[i] ?? '';
    const [nextParen, nextBracket, wasDelim] = updateReverseDelimiterDepth(
      ch,
      depthParen,
      depthBracket,
    );
    depthParen = nextParen;
    depthBracket = nextBracket;
    if (wasDelim || depthParen !== 0 || depthBracket !== 0 || !ops.includes(ch)) {
      continue;
    }
    if (!isUnarySignOrExponentSign(expr, i, ch)) {
      return { index: i, op: ch };
    }
  }
  return undefined;
}

const ZERO_UV_GRAD: TraceableUvExpr = {
  dxWgsl: 'vec2<f32>(0.0)',
  dyWgsl: 'vec2<f32>(0.0)',
  isZeroGrad: true,
};

function isUniformOrConstantScalarOrVecExpr(
  expr: string,
  surfaceParamName: string,
  symbols: ReadonlyMap<string, TraceableUvExpr>,
): boolean {
  const s = stripOuterParens(expr);
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fu]?$/.test(s)) return true;
  if (s === 'PI' || s === 'frame_time_fs' || s === 'surface_mip_bias') return true;
  if (s === `${surfaceParamName}.frameTime` || s === `${surfaceParamName}.materialTextureMipBias`) {
    return true;
  }
  if (/^u_(?:mat|view)\.[A-Za-z0-9_.[\]]+$/.test(s)) return true;
  const sym = symbols.get(s);
  if (sym !== undefined) return sym.isZeroGrad;
  const vecMatch = /^vec2(?:<\s*f32\s*>|f)\s*\(([\s\S]*)\)$/.exec(s);
  if (vecMatch !== null && vecMatch[1] !== undefined) {
    const args = splitTopLevelArgs(vecMatch[1]);
    return (
      args.length >= 1 &&
      args.length <= 2 &&
      args.every((a) => isUniformOrConstantScalarOrVecExpr(a, surfaceParamName, symbols))
    );
  }
  return false;
}

function combineAdditiveGrad(
  left: TraceableUvExpr,
  right: TraceableUvExpr,
  op: string,
): TraceableUvExpr {
  if (left.isZeroGrad && right.isZeroGrad) return ZERO_UV_GRAD;
  if (right.isZeroGrad) return left;
  if (left.isZeroGrad) {
    return op === '-'
      ? { dxWgsl: `(-(${right.dxWgsl}))`, dyWgsl: `(-(${right.dyWgsl}))`, isZeroGrad: false }
      : right;
  }
  return {
    dxWgsl: `((${left.dxWgsl}) ${op} (${right.dxWgsl}))`,
    dyWgsl: `((${left.dyWgsl}) ${op} (${right.dyWgsl}))`,
    isZeroGrad: false,
  };
}

function traceLinearUvTransformCall(
  fnName: string,
  args: readonly string[],
  surfaceParamName: string,
  symbols: ReadonlyMap<string, TraceableUvExpr>,
): TraceableUvExpr | undefined {
  const uvArg = args[0];
  if (uvArg === undefined) return undefined;
  if (fnName === 'eval_tier0_uv' && args.length === 2 && args[1] !== undefined) {
    const inner = traceAffineVertexUvExpr(uvArg, surfaceParamName, symbols);
    if (inner === undefined) return undefined;
    return inner.isZeroGrad
      ? ZERO_UV_GRAD
      : {
          dxWgsl: `eval_tier0_uv_grad(${inner.dxWgsl}, ${args[1]})`,
          dyWgsl: `eval_tier0_uv_grad(${inner.dyWgsl}, ${args[1]})`,
          isZeroGrad: false,
        };
  }
  if (
    fnName === 'materialUvLinear' &&
    args.length === 3 &&
    args[1] !== undefined &&
    args[2] !== undefined
  ) {
    const inner = traceAffineVertexUvExpr(uvArg, surfaceParamName, symbols);
    if (inner === undefined) return undefined;
    return inner.isZeroGrad
      ? ZERO_UV_GRAD
      : {
          dxWgsl: `materialUvLinear(${inner.dxWgsl}, ${args[1]}, ${args[2]})`,
          dyWgsl: `materialUvLinear(${inner.dyWgsl}, ${args[1]}, ${args[2]})`,
          isZeroGrad: false,
        };
  }
  return undefined;
}

function traceBuiltinUvHelperCall(
  expr: string,
  surfaceParamName: string,
  symbols: ReadonlyMap<string, TraceableUvExpr>,
): TraceableUvExpr | undefined {
  const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(expr);
  if (callMatch === null || callMatch[1] === undefined || callMatch[2] === undefined) {
    return undefined;
  }
  const fnName = callMatch[1];
  const args = splitTopLevelArgs(callMatch[2]);
  if (fnName === 'vec2' || fnName === 'vec2f') {
    return args.every((a) => isUniformOrConstantScalarOrVecExpr(a, surfaceParamName, symbols))
      ? ZERO_UV_GRAD
      : undefined;
  }
  if (fnName === 'materialUvOffset') return ZERO_UV_GRAD;
  return traceLinearUvTransformCall(fnName, args, surfaceParamName, symbols);
}

function traceMultiplicativeUvExpr(
  s: string,
  op: string,
  index: number,
  surfaceParamName: string,
  symbols: ReadonlyMap<string, TraceableUvExpr>,
): TraceableUvExpr | undefined {
  const lhsRaw = s.slice(0, index).trim();
  const rhsRaw = s.slice(index + 1).trim();
  const lhs = traceAffineVertexUvExpr(lhsRaw, surfaceParamName, symbols);
  const rhs = traceAffineVertexUvExpr(rhsRaw, surfaceParamName, symbols);
  if (lhs === undefined || rhs === undefined) return undefined;
  if (lhs.isZeroGrad && rhs.isZeroGrad) return ZERO_UV_GRAD;
  if (op === '*' && rhs.isZeroGrad) {
    return {
      dxWgsl: `((${lhs.dxWgsl}) * (${rhsRaw}))`,
      dyWgsl: `((${lhs.dyWgsl}) * (${rhsRaw}))`,
      isZeroGrad: false,
    };
  }
  if (op === '*' && lhs.isZeroGrad) {
    return {
      dxWgsl: `((${lhsRaw}) * (${rhs.dxWgsl}))`,
      dyWgsl: `((${lhsRaw}) * (${rhs.dyWgsl}))`,
      isZeroGrad: false,
    };
  }
  if (op === '/' && rhs.isZeroGrad) {
    return {
      dxWgsl: `((${lhs.dxWgsl}) / (${rhsRaw}))`,
      dyWgsl: `((${lhs.dyWgsl}) / (${rhsRaw}))`,
      isZeroGrad: false,
    };
  }
  return undefined;
}

/**
 * Symbolically differentiates an affine vertex-UV WGSL expression into `(dUVdx, dUVdy)`.
 * Returns `undefined` when the expression depends on non-linear functions, dependent texels,
 * or non-UV surface positions/normals.
 */
function traceAffineVertexUvExpr(
  rawExpr: string,
  surfaceParamName: string,
  symbols: ReadonlyMap<string, TraceableUvExpr>,
): TraceableUvExpr | undefined {
  const s = stripOuterParens(rawExpr);
  if (s.length === 0) return undefined;

  const existing = symbols.get(s);
  if (existing !== undefined) return existing;

  const uvProp = new RegExp(`^${surfaceParamName}\\.uv([0-7])$`).exec(s);
  if (uvProp !== null && uvProp[1] !== undefined) {
    const ch = Number(uvProp[1]);
    return {
      dxWgsl: `p_vis_duv_dx[${ch}]`,
      dyWgsl: `p_vis_duv_dy[${ch}]`,
      isZeroGrad: false,
    };
  }
  const uvArrMatch = /^uv_arr\[\s*([0-7])u?\s*\]$/.exec(s);
  if (uvArrMatch !== null && uvArrMatch[1] !== undefined) {
    const ch = Number(uvArrMatch[1]);
    return {
      dxWgsl: `p_vis_duv_dx[${ch}]`,
      dyWgsl: `p_vis_duv_dy[${ch}]`,
      isZeroGrad: false,
    };
  }
  if (isUniformOrConstantScalarOrVecExpr(s, surfaceParamName, symbols)) {
    return ZERO_UV_GRAD;
  }

  const addSplit = findLastTopLevelBinaryOp(s, ['+', '-']);
  if (addSplit !== undefined) {
    const lhs = traceAffineVertexUvExpr(s.slice(0, addSplit.index), surfaceParamName, symbols);
    const rhs = traceAffineVertexUvExpr(s.slice(addSplit.index + 1), surfaceParamName, symbols);
    if (lhs === undefined || rhs === undefined) return undefined;
    return combineAdditiveGrad(lhs, rhs, addSplit.op);
  }

  const mulSplit = findLastTopLevelBinaryOp(s, ['*', '/']);
  if (mulSplit !== undefined) {
    return traceMultiplicativeUvExpr(s, mulSplit.op, mulSplit.index, surfaceParamName, symbols);
  }

  if (s.startsWith('-')) {
    const inner = traceAffineVertexUvExpr(s.slice(1), surfaceParamName, symbols);
    if (inner === undefined) return undefined;
    return inner.isZeroGrad
      ? ZERO_UV_GRAD
      : { dxWgsl: `(-(${inner.dxWgsl}))`, dyWgsl: `(-(${inner.dyWgsl}))`, isZeroGrad: false };
  }

  const vec2Tor = /^vec2<\s*f32\s*>\s*\(([\s\S]*)\)$/.exec(s);
  if (vec2Tor !== null && vec2Tor[1] !== undefined) {
    const args = splitTopLevelArgs(vec2Tor[1]);
    return args.every((a) => isUniformOrConstantScalarOrVecExpr(a, surfaceParamName, symbols))
      ? ZERO_UV_GRAD
      : undefined;
  }

  return traceBuiltinUvHelperCall(s, surfaceParamName, symbols);
}

function extractFirstParamName(paramsText: string): string {
  const first = splitTopLevelArgs(paramsText)[0] ?? '';
  const colon = first.indexOf(':');
  return colon >= 0 ? first.slice(0, colon).trim() : 'input';
}

function collectLocalTraceableUvSymbols(
  fn: ParsedWgslFunction,
  surfaceParamName: string,
): ReadonlyMap<string, TraceableUvExpr> {
  const symbols = new Map<string, TraceableUvExpr>();
  const declRe = /\b(?:let|const)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:[^=]+)?\s*=\s*([^;]+);/g;
  for (let m = declRe.exec(fn.bodyClean); m !== null; m = declRe.exec(fn.bodyClean)) {
    const varName = m[1];
    const rhsClean = m[2];
    if (varName === undefined || rhsClean === undefined) continue;
    const traced = traceAffineVertexUvExpr(rhsClean, surfaceParamName, symbols);
    if (traced !== undefined) {
      symbols.set(varName, traced);
    } else {
      symbols.delete(varName);
    }
  }
  return symbols;
}

function inspectImplicitTextureCallsInFunction(
  fn: ParsedWgslFunction,
  callChain: readonly string[],
  allowTraceableLowering: boolean,
  replacements: LoweredSpanReplacement[],
): VisibilityMaterialRejection | undefined {
  const surfaceParam = extractFirstParamName(fn.paramsText);
  const symbols = allowTraceableLowering
    ? collectLocalTraceableUvSymbols(fn, surfaceParam)
    : new Map<string, TraceableUvExpr>();

  const texCallRe = /\b(textureSample|textureSampleBias|textureSampleCompare)\s*\(/g;
  for (let m = texCallRe.exec(fn.bodyClean); m !== null; m = texCallRe.exec(fn.bodyClean)) {
    const op = m[1] ?? 'textureSample';
    const openParen = fn.bodyClean.indexOf('(', m.index);
    const closeParen =
      openParen >= 0 ? findMatchingDelimiter(fn.bodyClean, openParen, '(', ')') : -1;
    if (openParen < 0 || closeParen < 0) {
      return {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: op,
        detail: `Malformed '${op}' call in '${fn.name}'.`,
        callChain,
      };
    }
    if (op === 'textureSampleCompare' || !allowTraceableLowering) {
      return {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: op,
        detail: `'${op}' in '${fn.name}' requires implicit screen-quad derivatives unavailable in compute shading.`,
        callChain,
      };
    }
    const rawArgs = splitTopLevelArgs(fn.bodyRaw.slice(openParen + 1, closeParen));
    const cleanArgs = splitTopLevelArgs(fn.bodyClean.slice(openParen + 1, closeParen));
    const expectedLen = op === 'textureSampleBias' ? 4 : 3;
    if (rawArgs.length !== expectedLen || cleanArgs[2] === undefined) {
      return {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: op,
        detail: `'${op}' in '${fn.name}' uses array/offset overload without traceable explicit gradients.`,
        callChain,
      };
    }
    const traced = traceAffineVertexUvExpr(cleanArgs[2], surfaceParam, symbols);
    if (traced === undefined) {
      return {
        code: 'implicit-derivative-or-untraceable-sample',
        operation: op,
        detail: `'${op}' coordinate '${cleanArgs[2].trim()}' in '${fn.name}' is not an affine vertex-UV expression.`,
        callChain,
      };
    }
    const biasExpr =
      op === 'textureSampleBias' && rawArgs[3] !== undefined
        ? `(p_vis_surface_mip_bias + (${rawArgs[3]}))`
        : 'p_vis_surface_mip_bias';
    replacements.push({
      start: fn.bodyStart + m.index,
      end: fn.bodyStart + closeParen + 1,
      replacement: `sample_material_tex_grad_biased(${rawArgs[0]}, ${rawArgs[1]}, ${rawArgs[2]}, ${traced.dxWgsl}, ${traced.dyWgsl}, ${biasExpr})`,
    });
  }
  return undefined;
}

function inspectWgslModuleBuiltins(cleanSource: string): VisibilityMaterialRejection | undefined {
  if (/@builtin\s*\(\s*frag_depth\s*\)/.test(cleanSource)) {
    return {
      code: 'custom-depth-write',
      builtin: 'frag_depth',
      detail: 'Shader writes @builtin(frag_depth), altering hardware visibility depth ownership.',
      symbol: 'frag_depth',
    };
  }
  for (const builtin of FRAGMENT_ONLY_BUILTINS) {
    const re = new RegExp(`@builtin\\s*\\(\\s*${builtin}\\s*\\)`);
    if (re.test(cleanSource)) {
      return {
        code: 'fragment-only-builtin',
        builtin,
        detail: `Shader declares fragment-only @builtin(${builtin}).`,
        symbol: builtin,
      };
    }
  }
  if (/@interpolate\s*\(\s*(?:perspective|linear)\s*,\s*sample\s*\)/.test(cleanSource)) {
    return {
      code: 'fragment-only-builtin',
      builtin: 'interpolate(sample)',
      detail: 'Sample-frequency interpolation cannot run in single-sample compute shading.',
      symbol: 'sample',
    };
  }
  return undefined;
}

function inspectReachableFunctionBodies(
  fns: ReadonlyMap<string, ParsedWgslFunction>,
  reachable: ReadonlyMap<string, readonly string[]>,
  primarySurfaceEntry: string | undefined,
  replacements: LoweredSpanReplacement[],
): VisibilityMaterialRejection | undefined {
  for (const [fnName, callChain] of reachable) {
    const fn = fns.get(fnName);
    if (fn === undefined) continue;
    if (/\bdiscard\b/.test(fn.bodyClean)) {
      return {
        code: 'alpha-masked-or-discard',
        source: 'wgsl-discard',
        detail: `Reachable function '${fnName}' executes 'discard'.`,
        symbol: fnName,
      };
    }
    for (const derivOp of IMPLICIT_DERIVATIVE_BUILTINS) {
      if (new RegExp(`\\b${derivOp}\\s*\\(`).test(fn.bodyClean)) {
        return {
          code: 'implicit-derivative-or-untraceable-sample',
          operation: derivOp,
          detail: `Reachable function '${fnName}' invokes fragment derivative builtin '${derivOp}'.`,
          callChain,
        };
      }
    }
    if (/@builtin\s*\(\s*position\s*\)/.test(fn.paramsText)) {
      return {
        code: 'fragment-only-builtin',
        builtin: 'position',
        detail: `Custom entry '${fnName}' depends directly on fragment @builtin(position).`,
        symbol: fnName,
      };
    }
    const allowLowering = primarySurfaceEntry !== undefined && fnName === primarySurfaceEntry;
    const texRej = inspectImplicitTextureCallsInFunction(
      fn,
      callChain,
      allowLowering,
      replacements,
    );
    if (texRej !== undefined) return texRej;
  }
  return undefined;
}

function applySpanReplacements(
  rawSource: string,
  replacements: readonly LoweredSpanReplacement[],
): string {
  if (replacements.length === 0) return rawSource;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = rawSource;
  for (const r of sorted) {
    out = `${out.slice(0, r.start)}${r.replacement}${out.slice(r.end)}`;
  }
  return out;
}

export interface AnalyzedCustomWgslEligibility {
  readonly eligible: boolean;
  readonly derivativePolicy: VisibilityDerivativePolicy;
  readonly loweredWgsl?: string | undefined;
  readonly rejection?: VisibilityMaterialRejection | undefined;
}

/**
 * Inspects custom surface or fragment WGSL by building its function call graph and verifying
 * reachable functions, stage builtins, `discard`, derivative ops, and traceable UV sampling.
 */
export function analyzeCustomWgslForVisibilityShading(
  rawWgsl: string,
  options?: {
    readonly entryPoint?: string | undefined;
    readonly allowTraceableSurfaceUvLowering?: boolean | undefined;
  },
): AnalyzedCustomWgslEligibility {
  const clean = stripWgslCommentsPreservingLength(rawWgsl);
  const builtinRej = inspectWgslModuleBuiltins(clean);
  if (builtinRej !== undefined) {
    return { eligible: false, derivativePolicy: 'explicit-grad-only', rejection: builtinRej };
  }

  const fns = parseWgslFunctions(rawWgsl, clean);
  if (fns.has('deform_vertex')) {
    return {
      eligible: false,
      derivativePolicy: 'explicit-grad-only',
      rejection: {
        code: 'vertex-deformation',
        source: 'surface-deform-vertex',
        detail: "Surface module defines 'deform_vertex', altering object-space vertex positions.",
      },
    };
  }
  if (fns.has('finish_surface')) {
    return {
      eligible: false,
      derivativePolicy: 'explicit-grad-only',
      rejection: {
        code: 'transparent-or-blended',
        source: 'forward-only-model',
        detail: "Surface module defines forward-only 'finish_surface' post-lighting hook.",
      },
    };
  }
  if (
    /\b(?:surfaceInstanceCustomData3?|instanceRandom|instanceCustomDataCount|instanceCustomDataOffset)\b/.test(
      clean,
    )
  ) {
    return {
      eligible: false,
      derivativePolicy: 'explicit-grad-only',
      rejection: {
        code: 'fragment-only-builtin',
        builtin: 'surfaceInstanceCustomData',
        detail:
          'Surface module reads per-instance RandomID or CustomData payload; routes to raster shading.',
      },
    };
  }

  const preferredEntry =
    options?.entryPoint ?? (fns.has('evaluate_surface') ? 'evaluate_surface' : undefined);
  const roots =
    preferredEntry !== undefined && fns.has(preferredEntry)
      ? [preferredEntry]
      : Array.from(fns.keys());
  const reachable = computeReachableCallChains(fns, roots);

  const replacements: LoweredSpanReplacement[] = [];
  const allowLowering =
    options?.allowTraceableSurfaceUvLowering !== false && preferredEntry === 'evaluate_surface';
  const bodyRej = inspectReachableFunctionBodies(
    fns,
    reachable,
    allowLowering ? 'evaluate_surface' : undefined,
    replacements,
  );
  if (bodyRej !== undefined) {
    return { eligible: false, derivativePolicy: 'explicit-grad-only', rejection: bodyRej };
  }

  if (replacements.length > 0) {
    return {
      eligible: true,
      derivativePolicy: 'analytic-traceable-uv',
      loweredWgsl: applySpanReplacements(rawWgsl, replacements),
    };
  }
  return { eligible: true, derivativePolicy: 'explicit-grad-only' };
}

/**
 * Validates view-wide preconditions for Visibility Buffer Compact Deferred production.
 */
export function classifyVisibilityViewEligibility(
  view: VisibilityViewEligibilityContext,
): VisibilityMaterialRejection | undefined {
  if (view.compactGbuffer === false) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'non-compact-gbuffer',
      detail: 'View uses Full GBuffer instead of Compact Deferred GBuffer.',
    };
  }
  if (view.compactChannels === true) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'compact-channels',
      detail: 'View enables extra receiver_channels MRT attachment.',
    };
  }
  if (view.withTemporal === true) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'temporal-attachment',
      detail: 'View attaches extra GBuffer scene-temporal target.',
    };
  }
  if ((view.sampleCount ?? 1) > 1) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'msaa',
      detail: `Multisampled view (sampleCount=${view.sampleCount}) is not admitted in v1.`,
    };
  }
  if ((view.viewCount ?? 1) > 1) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'multi-view',
      detail: `Multi-view target (viewCount=${view.viewCount}) is not admitted in v1.`,
    };
  }
  if ((view.extraAttachmentCount ?? 0) > 0) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'extra-attachment',
      detail: `View declares ${view.extraAttachmentCount} extra color attachment(s).`,
    };
  }
  const maxStorageTex = view.deviceLimits?.maxStorageTexturesPerShaderStage;
  if (maxStorageTex !== undefined && maxStorageTex < 5) {
    return {
      code: 'extra-attachments-or-view-mode',
      source: 'device-limits',
      detail: `Device supports ${maxStorageTex} storage textures per stage; 5 are required.`,
      requiredLimit: 5,
      actualLimit: maxStorageTex,
    };
  }
  return undefined;
}

function checkMaterialBlendAndCoverageFlags(
  input: VisibilityMaterialEligibilityInput,
  shadingModel: KernelShadingModel,
): VisibilityMaterialRejection | undefined {
  if (input.multiplicativeBlend === true || input.blendMode === 'multiply') {
    return {
      code: 'transparent-or-blended',
      source: 'multiplicative',
      detail: 'Multiplicative blend material requires forward blending.',
    };
  }
  if (input.additive === true || input.blendMode === 'additive') {
    return {
      code: 'transparent-or-blended',
      source: 'additive',
      detail: 'Additive blend material requires forward blending.',
    };
  }
  if (input.premultipliedAlpha === true || input.blendMode === 'premultiplied') {
    return {
      code: 'transparent-or-blended',
      source: 'premultiplied',
      detail: 'Premultiplied-alpha material requires forward blending.',
    };
  }
  if (input.transparent === true || input.alphaMode === 'blend' || input.blendMode === 'alpha') {
    return {
      code: 'transparent-or-blended',
      source: 'alpha-blend',
      detail: 'Transparent / alpha-blended material cannot write opaque Visibility Buffer.',
    };
  }
  if (
    input.unlit === true ||
    input.forwardOnlyInDeferred === true ||
    !DEFERRED_ELIGIBLE_MODELS.has(shadingModel)
  ) {
    return {
      code: 'transparent-or-blended',
      source: 'forward-only-model',
      detail: `Shading model '${input.unlit ? 'unlit' : shadingModel}' routes to forward shading.`,
    };
  }
  return undefined;
}

function checkMaterialMaskDepthDeformFlags(
  input: VisibilityMaterialEligibilityInput,
  layerBits: number,
  featureBits: number,
  localClipPlaneCount: number,
): VisibilityMaterialRejection | undefined {
  const forwardOnlyLayers = layerBits & FORWARD_ONLY_LAYERS;
  if (forwardOnlyLayers !== 0) {
    return {
      code: 'transparent-or-blended',
      source: 'forward-only-model',
      detail: `Material enables forward-only physical lobes (layerBits=0x${forwardOnlyLayers.toString(16)}).`,
    };
  }
  if (input.alphaMode === 'mask') {
    return {
      code: 'alpha-masked-or-discard',
      source: 'alpha-mode',
      detail: 'Alpha-masked material requires fragment discard during visibility rasterization.',
    };
  }
  if ((input.alphaMode as string | undefined) === 'hash' || input.alphaHash === true) {
    return {
      code: 'alpha-masked-or-discard',
      source: 'alpha-hash',
      detail: 'Alpha-hashed material executes stochastic fragment discard.',
    };
  }
  if (input.alphaToCoverage === true) {
    return {
      code: 'alpha-masked-or-discard',
      source: 'alpha-to-coverage',
      detail: 'Alpha-to-coverage material requires MSAA coverage mask export.',
    };
  }
  if (localClipPlaneCount > 0 || input.hasLocalClippingPlanes === true) {
    return {
      code: 'alpha-masked-or-discard',
      source: 'clipping-planes',
      detail: 'Local clipping planes execute per-pixel fragment discard.',
    };
  }
  if (input.hasLodTransition === true) {
    return {
      code: 'dithered-lod',
      detail: 'Dithered LOD cross-fade requires per-pixel coverage discard.',
    };
  }
  if (input.skinned === true) {
    return {
      code: 'vertex-deformation',
      source: 'skinned',
      detail: 'Skinned skeletal deformation is deferred from Visibility Buffer v1.',
    };
  }
  if (input.hasMorphTargets === true) {
    return {
      code: 'vertex-deformation',
      source: 'morph-targets',
      detail: 'Morph-target vertex deformation is deferred from Visibility Buffer v1.',
    };
  }
  if ((featureBits & 8) !== 0) {
    return {
      code: 'vertex-deformation',
      source: 'vertex-displacement',
      detail: 'Vertex displacement map alters geometry positions at raster time.',
    };
  }
  if (
    input.depthWrite === false ||
    input.depthTest === false ||
    (input.depthCompare !== undefined && input.depthCompare !== 'greater-equal') ||
    input.stencilRef !== undefined
  ) {
    return {
      code: 'custom-depth-write',
      builtin: 'depth-state',
      detail:
        'Non-default depth/stencil state is incompatible with shared visibility rasterization.',
    };
  }
  return undefined;
}

export function checkStageResourceLimits(
  required: VisibilityRequiredStageLimits,
  limits: VisibilityShadeDeviceLimits | undefined,
): VisibilityMaterialRejection | undefined {
  if (limits === undefined) return undefined;
  const checks: readonly [number, number | undefined, string][] = [
    [required.storageTextures, limits.maxStorageTexturesPerShaderStage, 'storage textures'],
    [required.storageBuffers, limits.maxStorageBuffersPerShaderStage, 'storage buffers'],
    [required.sampledTextures, limits.maxSampledTexturesPerShaderStage, 'sampled textures'],
    [required.samplers, limits.maxSamplersPerShaderStage, 'samplers'],
    [required.uniformBuffers, limits.maxUniformBuffersPerShaderStage, 'uniform buffers'],
  ];
  for (const [need, have, label] of checks) {
    if (have !== undefined && need > have) {
      return {
        code: 'extra-attachments-or-view-mode',
        source: 'device-limits',
        detail: `Compute shade requires ${need} ${label} per stage, exceeding device limit ${have}.`,
        requiredLimit: need,
        actualLimit: have,
      };
    }
  }
  return undefined;
}

/**
 * Compile-time classifier determining whether a Standard or custom-surface material is eligible
 * for single-source Visibility Buffer compute shading.
 */
function checkPreKeyVisibilityInputs(
  input: VisibilityMaterialEligibilityInput,
): VisibilityMaterialRejection | undefined {
  if (input.view !== undefined) {
    const viewRej = classifyVisibilityViewEligibility(input.view);
    if (viewRej !== undefined) return viewRej;
  }
  if (input.compactChannels === true || input.withTemporal === true) {
    const viewRej = classifyVisibilityViewEligibility({
      compactChannels: input.compactChannels,
      withTemporal: input.withTemporal,
    });
    if (viewRej !== undefined) return viewRej;
  }
  if (input.customFragmentWgsl !== undefined && input.customFragmentWgsl.trim().length > 0) {
    const customCheck = analyzeCustomWgslForVisibilityShading(input.customFragmentWgsl, {
      entryPoint: input.customEntryPoint,
      allowTraceableSurfaceUvLowering: false,
    });
    if (!customCheck.eligible && customCheck.rejection !== undefined) {
      return customCheck.rejection;
    }
  }
  return undefined;
}

function classifySurfaceV1ForVisibility(
  input: VisibilityMaterialEligibilityInput,
  shadingModel: KernelShadingModel,
):
  | {
      readonly ok: true;
      readonly derivativePolicy: VisibilityDerivativePolicy;
      readonly loweredSurfaceModuleWgsl?: string;
    }
  | { readonly ok: false; readonly rejection: VisibilityMaterialRejection } {
  const surface = analyzeSurfaceV1Module(
    input.surfaceModuleWgsl,
    shadingModel,
    input.surfaceSwitches,
  );
  if (surface.hasDeformVertex) {
    return {
      ok: false,
      rejection: {
        code: 'vertex-deformation',
        source: 'surface-deform-vertex',
        detail: "Surface module defines 'deform_vertex', moving vertices before visibility raster.",
      },
    };
  }
  if (surface.hasFinishSurface) {
    return {
      ok: false,
      rejection: {
        code: 'transparent-or-blended',
        source: 'forward-only-model',
        detail: "Surface module defines forward-only 'finish_surface'.",
      },
    };
  }
  if (!surface.hasModule) {
    return { ok: true, derivativePolicy: 'analytic-pixel' };
  }
  const surfAnalysis = analyzeCustomWgslForVisibilityShading(surface.cleanedWgsl, {
    entryPoint: surface.hasEvaluateSurface ? 'evaluate_surface' : undefined,
    allowTraceableSurfaceUvLowering: true,
  });
  if (!surfAnalysis.eligible && surfAnalysis.rejection !== undefined) {
    return { ok: false, rejection: surfAnalysis.rejection };
  }
  const derivativePolicy: VisibilityDerivativePolicy =
    surfAnalysis.derivativePolicy === 'analytic-traceable-uv'
      ? 'analytic-traceable-uv'
      : 'explicit-grad-only';
  return {
    ok: true,
    derivativePolicy,
    ...(surfAnalysis.loweredWgsl !== undefined
      ? { loweredSurfaceModuleWgsl: surfAnalysis.loweredWgsl }
      : {}),
  };
}

export function classifyVisibilityMaterialEligibility(
  input: VisibilityMaterialEligibilityInput,
): VisibilityMaterialEligibilityResult {
  const preRej = checkPreKeyVisibilityInputs(input);
  if (preRej !== undefined) return { eligible: false, rejection: preRej };

  const key = deriveStandardMaterialProgramKey(input);
  const blendRej = checkMaterialBlendAndCoverageFlags(input, key.shadingModel);
  if (blendRej !== undefined) return { eligible: false, rejection: blendRej };

  const flagRej = checkMaterialMaskDepthDeformFlags(
    input,
    key.layerBits,
    key.featureBits ?? 0,
    key.localClipPlaneCount,
  );
  if (flagRej !== undefined) return { eligible: false, rejection: flagRej };

  const surfaceRes = classifySurfaceV1ForVisibility(input, key.shadingModel);
  if (!surfaceRes.ok) return { eligible: false, rejection: surfaceRes.rejection };

  const plan = resolveMaterialGroup1Plan(input, key);
  const requiredLimits: VisibilityRequiredStageLimits = {
    storageTextures: 5,
    storageBuffers: input.includeIndexBuffer === false ? 6 : 7,
    sampledTextures: 1 + plan.fragmentTextureCount,
    samplers: plan.fragmentSamplerCount,
    uniformBuffers: 3,
  };
  const limitRej = checkStageResourceLimits(requiredLimits, input.view?.deviceLimits);
  if (limitRej !== undefined) return { eligible: false, rejection: limitRej };

  return {
    eligible: true,
    tier: plan.tierIndex,
    derivativePolicy: surfaceRes.derivativePolicy,
    ...(surfaceRes.loweredSurfaceModuleWgsl !== undefined
      ? { loweredSurfaceModuleWgsl: surfaceRes.loweredSurfaceModuleWgsl }
      : {}),
    requiredLimits,
  };
}

// ---------------------------------------------------------------------------
// Dense Per-View ShadingBin Assignment & Exact Full-Field Equality
// ---------------------------------------------------------------------------

export interface VisibilityBinTextureBinding {
  readonly binding: number;
  readonly textureViewId: string | number;
  readonly aspect?: string | undefined;
}

export interface VisibilityBinSamplerBinding {
  readonly binding: number;
  readonly samplerId: string | number;
}

export interface VisibilityBinUniformBinding {
  readonly bufferId: string | number;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface VisibilityBinGeometryPageSet {
  readonly vertexPageId: string | number;
  readonly indexPageId: string | number | null;
}

export interface VisibilityShadingBinKey {
  readonly computeProgramId: string | number;
  readonly computeProgramVersion: number;
  readonly compileConstants: readonly (readonly [string, number | boolean])[];
  readonly bindGroupLayoutKey: string | number;
  readonly textureBindings: readonly VisibilityBinTextureBinding[];
  readonly samplerBindings: readonly VisibilityBinSamplerBinding[];
  readonly uniformBinding: VisibilityBinUniformBinding;
  readonly materialParamVersion: number;
  readonly geometryPages: VisibilityBinGeometryPageSet;
  readonly outputLayoutKey: string;
  readonly derivativePolicy: VisibilityDerivativePolicy;
}

export interface VisibilityShadingBinRecord {
  readonly binIndex: number;
  readonly hash: number;
  readonly key: VisibilityShadingBinKey;
  drawCount: number;
}

export interface VisibilityShadingBinSummary {
  readonly shaderProgramCount: number;
  readonly bindingComboCount: number;
  readonly pageComboCount: number;
  readonly finalBinCount: number;
}

function compileConstantsEqual(
  a: readonly (readonly [string, number | boolean])[],
  b: readonly (readonly [string, number | boolean])[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i];
    const cb = b[i];
    if (ca === undefined || cb === undefined) return false;
    if (ca[0] !== cb[0] || !Object.is(ca[1], cb[1])) return false;
  }
  return true;
}

function textureBindingsEqual(
  a: readonly VisibilityBinTextureBinding[],
  b: readonly VisibilityBinTextureBinding[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ta = a[i];
    const tb = b[i];
    if (ta === undefined || tb === undefined) return false;
    if (
      ta.binding !== tb.binding ||
      ta.textureViewId !== tb.textureViewId ||
      (ta.aspect ?? 'all') !== (tb.aspect ?? 'all')
    ) {
      return false;
    }
  }
  return true;
}

function samplerBindingsEqual(
  a: readonly VisibilityBinSamplerBinding[],
  b: readonly VisibilityBinSamplerBinding[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (sa === undefined || sb === undefined) return false;
    if (sa.binding !== sb.binding || sa.samplerId !== sb.samplerId) return false;
  }
  return true;
}

function programPortionEqual(a: VisibilityShadingBinKey, b: VisibilityShadingBinKey): boolean {
  return (
    a.computeProgramId === b.computeProgramId &&
    Object.is(a.computeProgramVersion, b.computeProgramVersion) &&
    a.outputLayoutKey === b.outputLayoutKey &&
    a.derivativePolicy === b.derivativePolicy &&
    compileConstantsEqual(a.compileConstants, b.compileConstants)
  );
}

function bindingPortionEqual(a: VisibilityShadingBinKey, b: VisibilityShadingBinKey): boolean {
  return (
    programPortionEqual(a, b) &&
    a.bindGroupLayoutKey === b.bindGroupLayoutKey &&
    Object.is(a.materialParamVersion, b.materialParamVersion) &&
    a.uniformBinding.bufferId === b.uniformBinding.bufferId &&
    a.uniformBinding.byteOffset === b.uniformBinding.byteOffset &&
    a.uniformBinding.byteLength === b.uniformBinding.byteLength &&
    textureBindingsEqual(a.textureBindings, b.textureBindings) &&
    samplerBindingsEqual(a.samplerBindings, b.samplerBindings)
  );
}

/**
 * Exact field-by-field `ShadingBinKey` comparator used after hash bucket lookup so hash collisions
 * never alias incompatible programs, bindings, uniform ranges, parameter versions, or geometry pages.
 */
export function areVisibilityShadingBinKeysEqual(
  a: VisibilityShadingBinKey,
  b: VisibilityShadingBinKey,
): boolean {
  return (
    bindingPortionEqual(a, b) &&
    a.geometryPages.vertexPageId === b.geometryPages.vertexPageId &&
    a.geometryPages.indexPageId === b.geometryPages.indexPageId
  );
}

function fnvMixU32(hash: number, word: number): number {
  let h = hash >>> 0;
  let w = word >>> 0;
  for (let b = 0; b < 4; b++) {
    h ^= w & 0xff;
    h = Math.imul(h, 0x0100_0193) >>> 0;
    w >>>= 8;
  }
  return h;
}

function fnvMixString(hash: number, text: string): number {
  let h = fnvMixU32(hash, text.length);
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xffff;
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return h;
}

function fnvMixId(hash: number, id: string | number | null): number {
  if (id === null) return fnvMixU32(hash, 0x7f7f_7f7f);
  if (typeof id === 'number') return fnvMixU32(fnvMixU32(hash, 1), id | 0);
  return fnvMixString(fnvMixU32(hash, 2), id);
}

export function hashVisibilityShadingBinKey(key: VisibilityShadingBinKey): number {
  let h = 0x811c_9dc5;
  h = fnvMixId(h, key.computeProgramId);
  h = fnvMixU32(h, key.computeProgramVersion | 0);
  h = fnvMixU32(h, key.compileConstants.length);
  for (const [k, v] of key.compileConstants) {
    h = fnvMixString(h, k);
    h = fnvMixString(h, String(v));
  }
  h = fnvMixId(h, key.bindGroupLayoutKey);
  h = fnvMixU32(h, key.textureBindings.length);
  for (const tb of key.textureBindings) {
    h = fnvMixU32(h, tb.binding);
    h = fnvMixId(h, tb.textureViewId);
    h = fnvMixString(h, tb.aspect ?? 'all');
  }
  h = fnvMixU32(h, key.samplerBindings.length);
  for (const sb of key.samplerBindings) {
    h = fnvMixU32(h, sb.binding);
    h = fnvMixId(h, sb.samplerId);
  }
  h = fnvMixId(h, key.uniformBinding.bufferId);
  h = fnvMixU32(h, key.uniformBinding.byteOffset);
  h = fnvMixU32(h, key.uniformBinding.byteLength);
  h = fnvMixU32(h, key.materialParamVersion | 0);
  h = fnvMixId(h, key.geometryPages.vertexPageId);
  h = fnvMixId(h, key.geometryPages.indexPageId);
  h = fnvMixString(h, key.outputLayoutKey);
  h = fnvMixString(h, key.derivativePolicy);
  return h >>> 0;
}

function cloneShadingBinKey(key: VisibilityShadingBinKey): VisibilityShadingBinKey {
  return {
    computeProgramId: key.computeProgramId,
    computeProgramVersion: key.computeProgramVersion,
    compileConstants: key.compileConstants.map(([k, v]) => [k, v] as const),
    bindGroupLayoutKey: key.bindGroupLayoutKey,
    textureBindings: key.textureBindings.map((t) => ({ ...t })),
    samplerBindings: key.samplerBindings.map((s) => ({ ...s })),
    uniformBinding: { ...key.uniformBinding },
    materialParamVersion: key.materialParamVersion,
    geometryPages: { ...key.geometryPages },
    outputLayoutKey: key.outputLayoutKey,
    derivativePolicy: key.derivativePolicy,
  };
}

/**
 * Per-view dense `ShadingBin` registry (`0..B-1`). Hash buckets narrow lookup only; collisions are
 * resolved via `areVisibilityShadingBinKeysEqual`.
 */
export class VisibilityShadingBinTable {
  private readonly buckets = new Map<number, VisibilityShadingBinRecord[]>();
  private readonly orderedBins: VisibilityShadingBinRecord[] = [];
  private readonly programSetScratch = new Set<string>();
  private readonly bindingSetScratch = new Set<string>();
  private readonly pageSetScratch = new Set<string>();
  private readonly hashFn: (key: VisibilityShadingBinKey) => number;

  constructor(hashFn: (key: VisibilityShadingBinKey) => number = hashVisibilityShadingBinKey) {
    this.hashFn = hashFn;
  }

  get size(): number {
    return this.orderedBins.length;
  }

  get bins(): readonly VisibilityShadingBinRecord[] {
    return this.orderedBins;
  }

  clear(): void {
    this.buckets.clear();
    this.orderedBins.length = 0;
  }

  find(key: VisibilityShadingBinKey): VisibilityShadingBinRecord | undefined {
    const hash = this.hashFn(key) >>> 0;
    const bucket = this.buckets.get(hash);
    if (bucket === undefined) return undefined;
    for (const entry of bucket) {
      if (areVisibilityShadingBinKeysEqual(entry.key, key)) {
        return entry;
      }
    }
    return undefined;
  }

  getOrAssign(key: VisibilityShadingBinKey): number {
    const hash = this.hashFn(key) >>> 0;
    let bucket = this.buckets.get(hash);
    if (bucket !== undefined) {
      for (const entry of bucket) {
        if (areVisibilityShadingBinKeysEqual(entry.key, key)) {
          entry.drawCount += 1;
          return entry.binIndex;
        }
      }
    } else {
      bucket = [];
      this.buckets.set(hash, bucket);
    }
    const binIndex = this.orderedBins.length;
    const record: VisibilityShadingBinRecord = {
      binIndex,
      hash,
      key: cloneShadingBinKey(key),
      drawCount: 1,
    };
    bucket.push(record);
    this.orderedBins.push(record);
    return binIndex;
  }

  incrementDrawCount(binIndex: number): void {
    const rec = this.orderedBins[binIndex];
    if (rec !== undefined) {
      rec.drawCount += 1;
    }
  }

  summarize(): VisibilityShadingBinSummary {
    const programSet = this.programSetScratch;
    const bindingSet = this.bindingSetScratch;
    const pageSet = this.pageSetScratch;
    programSet.clear();
    bindingSet.clear();
    pageSet.clear();

    for (const rec of this.orderedBins) {
      const k = rec.key;
      const constSig = k.compileConstants.map(([ck, cv]) => `${ck}=${String(cv)}`).join(',');
      const progSig = `${String(k.computeProgramId)}|${k.computeProgramVersion}|${constSig}|${k.outputLayoutKey}|${k.derivativePolicy}`;
      programSet.add(progSig);

      const texSig = k.textureBindings
        .map((t) => `${t.binding}:${String(t.textureViewId)}:${t.aspect ?? 'all'}`)
        .join(',');
      const smpSig = k.samplerBindings.map((s) => `${s.binding}:${String(s.samplerId)}`).join(',');
      const uboSig = `${String(k.uniformBinding.bufferId)}:${k.uniformBinding.byteOffset}:${k.uniformBinding.byteLength}:${k.materialParamVersion}`;
      bindingSet.add(`${progSig}|${String(k.bindGroupLayoutKey)}|${texSig}|${smpSig}|${uboSig}`);

      pageSet.add(`${String(k.geometryPages.vertexPageId)}|${String(k.geometryPages.indexPageId)}`);
    }

    return {
      shaderProgramCount: programSet.size,
      bindingComboCount: bindingSet.size,
      pageComboCount: pageSet.size,
      finalBinCount: this.orderedBins.length,
    };
  }
}
