// Compiles Three.js r187 RenderPipeline TSL post-processing DAGs (pass(), rtt(), Fn()(),
// If/Else, Loop/Break, uniformArray, mat3/mat4, GTAONode/DenoiseNode, SMAANode/FXAANode, etc.)
// into topological fullscreen WGSL passes for RenderKernel's KernelRenderGraph by delegating
// TSL -> WGSL compilation directly to Three.js's official WGSLNodeBuilder (single authority).

import StackNode from 'three/src/nodes/core/StackNode.js';
import { getCurrentStack, setCurrentStack } from 'three/src/nodes/tsl/TSLCore.js';
import {
  type Camera,
  type Mesh,
  NoToneMapping,
  type Object3D,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
  UnsignedByteType,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import { renderOutput, vec4 } from 'three/src/Three.TSL.js';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import type { TslBloomNodeLike } from './direct-tsl-bloom';
import {
  type CompiledWgslSceneDraw,
  compileSceneMeshWithWgslBuilder,
} from './direct-tsl-scene-pass';
import {
  type CompiledWgslFullscreenPass,
  compileFullscreenFragmentWithWgslBuilder,
  foldConstantScreenDerivativesInWgsl,
  resolveFlattenedDepthVarNames,
  restoreStandardZInWgsl,
  type WgslFlatBinding,
} from './direct-tsl-wgsl-host';

export type TslPostTextureSource =
  | { readonly kind: 'scene-color' }
  | { readonly kind: 'scene-depth' }
  | { readonly kind: 'gbuf-normal' }
  | { readonly kind: 'gbuf-diffuse' }
  | { readonly kind: 'gbuf-metalrough' }
  | { readonly kind: 'gbuf-roughness' }
  | { readonly kind: 'rtt'; readonly passIndex: number }
  | {
      readonly kind: 'external-texture';
      readonly texture: Texture;
      readonly textureNode?: { readonly value?: Texture } | undefined;
    }
  | { readonly kind: 'zero' };

export interface TslPostTextureBinding {
  readonly flatBinding: number;
  readonly source: TslPostTextureSource;
}

export interface TslPostSceneDrawPlan {
  readonly compiled: CompiledWgslSceneDraw;
  readonly compiledMsaa?: CompiledWgslSceneDraw | undefined;
  readonly textureBindings: readonly TslPostTextureBinding[];
  readonly textureBindingsMsaa?: readonly TslPostTextureBinding[] | undefined;
  readonly usesDepth: boolean;
}

export type TslPostPassPlan =
  | {
      readonly kind: 'wgsl-builder';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr' | 'ldr' | 'output';
      readonly wgsl: string;
      readonly wgslMsaa?: string | undefined;
      readonly compiled: CompiledWgslFullscreenPass;
      readonly compiledMsaa?: CompiledWgslFullscreenPass | undefined;
      readonly textureBindings: readonly TslPostTextureBinding[];
      readonly textureBindingsMsaa?: readonly TslPostTextureBinding[] | undefined;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: boolean;
    }
  | {
      readonly kind: 'scene-pass';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr';
      readonly scene: Object3D;
      readonly camera: Camera;
      readonly draws: readonly TslPostSceneDrawPlan[];
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: boolean;
    }
  | {
      readonly kind: 'builtin-fxaa';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr' | 'ldr' | 'output';
      readonly wgsl: string;
      readonly input: TslPostTextureSource;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: false;
    }
  | {
      readonly kind: 'builtin-smaa';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr' | 'ldr' | 'output';
      readonly input: TslPostTextureSource;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: false;
    }
  | {
      readonly kind: 'builtin-mrt-remap';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'ldr';
      readonly channelKey: string;
      readonly wgsl: string;
      readonly wgslMsaa?: string | undefined;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: boolean;
    }
  | {
      readonly kind: 'builtin-gtao';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr';
      readonly radius?: number | undefined;
      readonly thickness?: number | undefined;
      readonly intensity?: number | undefined;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: true;
    }
  | {
      readonly kind: 'builtin-bloom';
      readonly name: string;
      readonly debugLabel?: string | undefined;
      readonly scale: number;
      readonly format: 'hdr' | 'output';
      readonly input: TslPostTextureSource;
      readonly bloomNode: TslBloomNodeLike;
      readonly inputs: readonly TslPostTextureSource[];
      readonly usesDepth: false;
    };

export interface DirectTslPostGraphPlan {
  readonly key: string;
  readonly primaryScene: Object3D;
  readonly primaryCamera: Camera;
  /** Explicit MSAA sample count from `primaryPass.options.samples` (Three.js PassNode parity). */
  readonly primarySampleCount?: 1 | 4 | undefined;
  /** Live reference to `primaryPass.options` so runtime `scenePass.options.samples` toggles apply immediately. */
  readonly primaryPassOptions?: { readonly samples?: number | undefined } | undefined;
  readonly outputColorTransform: boolean;
  readonly usesGBuffer?: boolean | undefined;
  readonly gbufferNormalMode?: 'view' | 'view-packed' | 'world' | undefined;
  readonly passes: readonly TslPostPassPlan[];
}

interface PostNodeLike {
  readonly isNode?: boolean;
  readonly isPassNode?: boolean;
  readonly isPassTextureNode?: boolean;
  readonly isRTTNode?: boolean;
  readonly isGTAONode?: boolean;
  readonly isSMAANode?: boolean;
  readonly isFXAANode?: boolean;
  readonly isBloomNode?: boolean;
  readonly isShaderCallNodeInternal?: boolean;
  readonly name?: string;
  readonly constructor?: { readonly type?: string; readonly name?: string };
  readonly textureName?: string;
  readonly scene?: Object3D;
  readonly camera?: Camera;
  readonly options?: { readonly samples?: number | undefined } | undefined;
  readonly layers?: unknown;
  readonly passNode?: unknown;
  readonly textureNode?: unknown;
  readonly referenceNode?: unknown;
  readonly depthNode?: unknown;
  readonly renderTarget?: {
    readonly texture?: Texture;
    readonly textures?: readonly Texture[];
    readonly depthTexture?: Texture;
  };
  /** @internal */
  readonly _aoRenderTarget?: { readonly texture?: Texture };
  /** @internal */
  readonly _denoiseRenderTarget?: { readonly texture?: Texture };
  /** @internal */
  readonly _renderTarget?: { readonly texture?: Texture };
  /** @internal */
  readonly _renderTargetsHorizontal?: readonly { readonly texture?: Texture }[];
  readonly value?: unknown;
  readonly node?: unknown;
  readonly colorNode?: unknown;
  readonly exposureNode?: unknown;
  readonly inputNode?: unknown;
  readonly aNode?: unknown;
  readonly bNode?: unknown;
  readonly cNode?: unknown;
  readonly condNode?: unknown;
  readonly ifNode?: unknown;
  readonly elseNode?: unknown;
  readonly targetNode?: unknown;
  readonly sourceNode?: unknown;
  readonly uvNode?: unknown;
  readonly levelNode?: unknown;
  readonly nodes?: readonly unknown[];
  readonly params?: unknown;
  readonly rawInputs?: unknown;
  readonly shaderNode?: {
    readonly jsFunc?: (...args: unknown[]) => unknown;
    readonly layout?: { readonly name?: string } | null;
  };
  readonly jsFunc?: (...args: unknown[]) => unknown;
  readonly resolutionScale?: number;
  /** @internal */
  readonly _resolutionScale?: number;
  readonly getResolutionScale?: () => number;
}

const TSL_POST_FULLSCREEN_TRIANGLE = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
`;

const WGSL_POST_FXAA_PASS = /* wgsl */ `
@group(0) @binding(0) var s_post: sampler;
@group(0) @binding(2) var t_0: texture_2d<f32>;
${TSL_POST_FULLSCREEN_TRIANGLE}
fn fxaa_luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.299, 0.587, 0.114));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = max(vec2<f32>(textureDimensions(t_0, 0)), vec2<f32>(1.0));
  let rcp = vec2<f32>(1.0) / dims;
  let rgb_m = textureSampleLevel(t_0, s_post, in.uv, 0.0).rgb;
  let l_m = fxaa_luma(rgb_m);
  let l_nw = fxaa_luma(textureSampleLevel(t_0, s_post, clamp(in.uv + vec2<f32>(-rcp.x, -rcp.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb);
  let l_ne = fxaa_luma(textureSampleLevel(t_0, s_post, clamp(in.uv + vec2<f32>( rcp.x, -rcp.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb);
  let l_sw = fxaa_luma(textureSampleLevel(t_0, s_post, clamp(in.uv + vec2<f32>(-rcp.x,  rcp.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb);
  let l_se = fxaa_luma(textureSampleLevel(t_0, s_post, clamp(in.uv + vec2<f32>( rcp.x,  rcp.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb);
  let l_min = min(l_m, min(min(l_nw, l_ne), min(l_sw, l_se)));
  let l_max = max(l_m, max(max(l_nw, l_ne), max(l_sw, l_se)));
  if (l_max - l_min < max(0.0312, l_max * 0.125)) {
    return vec4<f32>(rgb_m, 1.0);
  }
  let dir_raw = vec2<f32>(-((l_nw + l_ne) - (l_sw + l_se)), (l_nw + l_sw) - (l_ne + l_se));
  let dir_reduce = max((l_nw + l_ne + l_sw + l_se) * 0.03125, 0.0078125);
  let rcp_dir = 1.0 / (min(abs(dir_raw.x), abs(dir_raw.y)) + dir_reduce);
  let dir = clamp(dir_raw * rcp_dir, vec2<f32>(-8.0), vec2<f32>(8.0)) * rcp;
  let rgb_a = 0.5 * (
    textureSampleLevel(t_0, s_post, clamp(in.uv + dir * (1.0 / 3.0 - 0.5), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb +
    textureSampleLevel(t_0, s_post, clamp(in.uv + dir * (2.0 / 3.0 - 0.5), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb
  );
  let rgb_b = rgb_a * 0.5 + 0.25 * (
    textureSampleLevel(t_0, s_post, clamp(in.uv + dir * -0.5, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb +
    textureSampleLevel(t_0, s_post, clamp(in.uv + dir *  0.5, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb
  );
  let l_b = fxaa_luma(rgb_b);
  let out_rgb = select(rgb_b, rgb_a, l_b < l_min || l_b > l_max);
  return vec4<f32>(out_rgb, 1.0);
}
`;

function nodeTypeName(node: PostNodeLike): string {
  return node.constructor?.type ?? node.constructor?.name ?? '';
}

function readNodeScale(node: PostNodeLike): number {
  if (typeof node.getResolutionScale === 'function') {
    const s = node.getResolutionScale();
    if (typeof s === 'number' && Number.isFinite(s) && s > 0) return s;
  }
  if (typeof node._resolutionScale === 'number' && Number.isFinite(node._resolutionScale)) {
    return node._resolutionScale;
  }
  if (typeof node.resolutionScale === 'number' && Number.isFinite(node.resolutionScale)) {
    return node.resolutionScale;
  }
  return 1;
}

function isSmaaOrFxaaNode(node: PostNodeLike): boolean {
  if (node.isSMAANode === true || node.isFXAANode === true) return true;
  const t = nodeTypeName(node);
  return t === 'SMAANode' || t === 'FXAANode';
}

function isAoNode(node: PostNodeLike): boolean {
  return node.isGTAONode === true || nodeTypeName(node) === 'GTAONode';
}

function isDenoiseNode(node: PostNodeLike): boolean {
  return nodeTypeName(node) === 'DenoiseNode';
}

function isBloomNode(node: PostNodeLike): boolean {
  return node.isBloomNode === true || nodeTypeName(node) === 'BloomNode';
}

interface PassCompilerState {
  primaryPass: PostNodeLike | undefined;
  primaryScale: number;
  usesGBuffer: boolean;
  gbufferNormalMode: 'view' | 'view-packed' | 'world';
  readonly passes: TslPostPassPlan[];
  readonly compiledPassIndex: Map<object, number>;
  readonly mrtRemapPassIndex: Map<string, number>;
  readonly rttByTexture: Map<Texture, PostNodeLike>;
  readonly aoByTexture: Map<Texture, PostNodeLike>;
  readonly smaaByTexture: Map<Texture, PostNodeLike>;
  readonly bloomByTexture: Map<Texture, PostNodeLike>;
  readonly passByTexture: Map<
    Texture,
    {
      readonly pass: PostNodeLike;
      readonly isDepth: boolean;
      readonly isColor: boolean;
      readonly name?: string | undefined;
    }
  >;
  readonly toneMapping?: ToneMapping | undefined;
  readonly ledger?: DirectCompatibilityLedger | undefined;
}

function registerPrimaryPassTargetTextures(state: PassCompilerState, node: PostNodeLike): void {
  if (node.scene != null && node.camera != null && node.layers == null) {
    const scale = readNodeScale(node);
    if (state.primaryPass === undefined || scale > state.primaryScale) {
      state.primaryPass = node;
      state.primaryScale = scale;
    }
  }
  const rt = node.renderTarget;
  if (rt?.texture != null) {
    state.passByTexture.set(rt.texture, {
      pass: node,
      isDepth: false,
      isColor: true,
      name: rt.texture.name || 'output',
    });
  }
  if (Array.isArray(rt?.textures)) {
    for (let i = 0; i < rt.textures.length; i++) {
      const tex = rt.textures[i];
      if (tex != null) {
        state.passByTexture.set(tex, {
          pass: node,
          isDepth: false,
          isColor: i === 0,
          name: tex.name || (i === 0 ? 'output' : undefined),
        });
      }
    }
  }
  if (rt?.depthTexture != null) {
    state.passByTexture.set(rt.depthTexture, {
      pass: node,
      isDepth: true,
      isColor: false,
      name: 'depth',
    });
  }
}

function registerPassNodeTextures(state: PassCompilerState, node: PostNodeLike): void {
  if (node.isPassNode === true) {
    registerPrimaryPassTargetTextures(state, node);
    return;
  }
  if (node.isRTTNode === true && node.renderTarget?.texture != null) {
    state.rttByTexture.set(node.renderTarget.texture, node);
    return;
  }
  if (isAoNode(node)) {
    const tex = node._aoRenderTarget?.texture ?? node.renderTarget?.texture;
    if (tex != null) state.aoByTexture.set(tex, node);
    return;
  }
  if (isDenoiseNode(node)) {
    const tex = node._denoiseRenderTarget?.texture ?? node.renderTarget?.texture;
    if (tex != null) state.aoByTexture.set(tex, node);
    return;
  }
  if (isSmaaOrFxaaNode(node)) {
    const tex = node._renderTarget?.texture ?? node.renderTarget?.texture;
    if (tex != null) state.smaaByTexture.set(tex, node);
    return;
  }
  if (isBloomNode(node)) {
    const tex =
      node._renderTargetsHorizontal?.[0]?.texture ??
      node._renderTarget?.texture ??
      node.renderTarget?.texture;
    if (tex != null) state.bloomByTexture.set(tex, node);
  }
}

function collectLightweightChildren(node: PostNodeLike, queue: unknown[]): void {
  const fields = [
    node.passNode,
    node.textureNode,
    node.referenceNode,
    node.depthNode,
    node.node,
    node.colorNode,
    node.exposureNode,
    node.inputNode,
    node.aNode,
    node.bNode,
    node.cNode,
    node.condNode,
    node.ifNode,
    node.elseNode,
    node.targetNode,
    node.sourceNode,
    node.uvNode,
    node.levelNode,
  ];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] !== undefined) queue.push(fields[i]);
  }
  if (Array.isArray(node.nodes)) queue.push(...node.nodes);
  if (Array.isArray(node.params)) queue.push(...node.params);
  else if (node.params !== undefined && typeof node.params === 'object' && node.params !== null) {
    queue.push(...Object.values(node.params as Record<string, unknown>));
  }
  if (Array.isArray(node.rawInputs)) queue.push(...node.rawInputs);
  else if (
    node.rawInputs !== undefined &&
    typeof node.rawInputs === 'object' &&
    node.rawInputs !== null
  ) {
    queue.push(node.rawInputs);
  }
}

const DISCOVERY_SHIM_BUILDER = Object.freeze({
  renderer: Object.freeze({
    reversedDepthBuffer: false,
    coordinateSystem: WebGPUCoordinateSystem,
  }),
});

function expandClosureForDiscovery(node: PostNodeLike, queue: unknown[]): void {
  const jsFunc = node.shaderNode?.jsFunc ?? node.jsFunc;
  if (typeof jsFunc !== 'function') return;
  const raw = node.rawInputs;
  const args = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const prevStack = getCurrentStack();
  const tempStack = new StackNode();
  setCurrentStack(tempStack);
  try {
    const out = jsFunc(
      args.length === 1 && !Array.isArray(raw) ? args[0] : args,
      DISCOVERY_SHIM_BUILDER,
    );
    if (out !== undefined) queue.push(out);
    if (tempStack.nodes.length > 0) queue.push(...tempStack.nodes);
  } catch {
    // Ignore closures that require a full NodeBuilder; WGSLNodeBuilder handles them during compile.
  } finally {
    setCurrentStack(prevStack);
  }
}

function seedPrimaryPassDiscovery(root: unknown, state: PassCompilerState): void {
  const seen = new Set<object>();
  const queue: unknown[] = [root];
  let steps = 0;
  let expansions = 0;
  while (queue.length > 0 && steps < 8192) {
    const cur = queue.shift();
    if (cur === null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    steps += 1;
    const n = cur as PostNodeLike;
    registerPassNodeTextures(state, n);
    if (
      (n.isShaderCallNodeInternal === true || typeof n.jsFunc === 'function') &&
      expansions < 256
    ) {
      expansions += 1;
      expandClosureForDiscovery(n, queue);
    }
    collectLightweightChildren(n, queue);
  }
}

function readOptionalNumericNode(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val !== null && typeof val === 'object' && 'value' in val) {
    const inner = (val as { readonly value?: unknown }).value;
    if (typeof inner === 'number' && Number.isFinite(inner)) return inner;
  }
  return undefined;
}

function ensureAoPass(aoNode: PostNodeLike, state: PassCompilerState): TslPostTextureSource {
  const keyNode =
    isDenoiseNode(aoNode) && aoNode.textureNode !== null && typeof aoNode.textureNode === 'object'
      ? (aoNode.textureNode as PostNodeLike)
      : aoNode;
  const existing = state.compiledPassIndex.get(keyNode);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };
  const aoRec = keyNode as PostNodeLike & {
    readonly radius?: unknown;
    readonly thickness?: unknown;
    readonly scale?: unknown;
  };
  const radius = readOptionalNumericNode(aoRec.radius);
  const thickness = readOptionalNumericNode(aoRec.thickness);
  const intensity = readOptionalNumericNode(aoRec.scale);
  const idx = state.passes.length;
  state.passes.push({
    kind: 'builtin-gtao',
    name: `tsl-post-gtao-${idx}`,
    scale: readNodeScale(keyNode),
    format: 'hdr',
    ...(radius === undefined ? {} : { radius }),
    ...(thickness === undefined ? {} : { thickness }),
    ...(intensity === undefined ? {} : { intensity }),
    inputs: [{ kind: 'scene-depth' }],
    usesDepth: true,
  });
  state.compiledPassIndex.set(keyNode, idx);
  return { kind: 'rtt', passIndex: idx };
}

function sanitizeDebugTag(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

const GENERIC_POST_NODE_TYPES = new Set([
  'Node',
  'TempNode',
  'VarNode',
  'ConvertNode',
  'OperatorNode',
  'MathNode',
  'SplitNode',
  'JoinNode',
  'RTTNode',
  'ShaderCallNodeInternal',
  'ShaderNode',
  'TextureNode',
  'Object',
]);

function explicitPostTag(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  return sanitizeDebugTag(value) || undefined;
}

function extractNodeSemanticTag(root: unknown, depth = 0): string | undefined {
  if (depth > 4 || root === null || typeof root !== 'object') return undefined;
  const n = root as PostNodeLike;
  const namedTag =
    explicitPostTag(n.name) ??
    explicitPostTag(n.renderTarget?.texture?.name) ??
    explicitPostTag(n.shaderNode?.layout?.name);
  if (namedTag !== undefined) return namedTag;
  const fnName = n.shaderNode?.jsFunc?.name ?? n.jsFunc?.name;
  if (fnName !== 'anonymous' && fnName !== 'jsFunc') {
    const tag = explicitPostTag(fnName);
    if (tag !== undefined) return tag;
  }
  const ctorName = n.constructor?.type ?? n.constructor?.name ?? '';
  if (!GENERIC_POST_NODE_TYPES.has(ctorName)) {
    const tag = explicitPostTag(ctorName);
    if (tag !== undefined) return tag;
  }
  for (const child of [n.node, n.colorNode, n.inputNode, n.textureNode, n.aNode]) {
    if (child !== undefined && child !== root) {
      const found = extractNodeSemanticTag(child, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function formatScaleSuffix(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0 || Math.abs(scale - 1) < 1e-3) return '';
  return `@${Number(scale.toFixed(2))}x`;
}

function resolveTslPostDebugLabel(
  node: unknown,
  fallback: string,
  scale: number,
  prefix?: string,
): string {
  const semantic = extractNodeSemanticTag(node);
  const base =
    prefix !== undefined
      ? semantic !== undefined && semantic !== prefix
        ? `${prefix}:${semantic}`
        : prefix
      : (semantic ?? fallback);
  return `${base}${formatScaleSuffix(scale)}`;
}

function ensureRttPass(rttNode: PostNodeLike, state: PassCompilerState): TslPostTextureSource {
  const existing = state.compiledPassIndex.get(rttNode);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };
  const scale = readNodeScale(rttNode);
  const debugLabel = resolveTslPostDebugLabel(rttNode, 'rtt', scale);
  const passIndex = compilePassNode(
    rttNode.node,
    `tsl-post-rtt-${state.passes.length}`,
    scale,
    rttNode.renderTarget?.texture?.type === UnsignedByteType ? 'ldr' : 'hdr',
    false,
    state,
    debugLabel,
  );
  state.compiledPassIndex.set(rttNode, passIndex);
  return { kind: 'rtt', passIndex };
}

function recordSecondaryPassDrop(
  state: PassCompilerState,
  passNode: PostNodeLike,
  texLabel: string,
): TslPostTextureSource {
  state.ledger?.record({
    severity: 'dropped',
    subsystem: 'tsl-post',
    code: 'secondary-pass-node-dropped',
    detail: `secondary PassNode (${nodeTypeName(passNode)}, tex=${texLabel}, scene=${describeThreeOwner(passNode.scene)}) replaced with transparent zero texture`,
    owner: 'RenderPipeline',
  });
  return { kind: 'zero' };
}

function collectScenePassMeshes(root: Object3D): Mesh[] {
  const out: Mesh[] = [];
  const stack: Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (obj === undefined || !obj.visible) continue;
    const asMesh = obj as Mesh & { readonly isMesh?: boolean };
    if (
      asMesh.isMesh === true &&
      asMesh.geometry !== undefined &&
      asMesh.material !== undefined &&
      !Array.isArray(asMesh.material)
    ) {
      out.push(asMesh);
    }
    for (let i = obj.children.length - 1; i >= 0; i--) {
      const child = obj.children[i];
      if (child !== undefined) stack.push(child);
    }
  }
  return out;
}

function ensureSecondaryScenePass(
  passNode: PostNodeLike,
  state: PassCompilerState,
): TslPostTextureSource {
  const existing = state.compiledPassIndex.get(passNode);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };
  const scene = passNode.scene;
  const camera = passNode.camera;
  if (scene === undefined || camera === undefined) {
    return recordSecondaryPassDrop(state, passNode, 'output');
  }
  const meshes = collectScenePassMeshes(scene);
  if (meshes.length === 0) {
    return { kind: 'zero' };
  }
  const draws: TslPostSceneDrawPlan[] = [];
  const allInputs: TslPostTextureSource[] = [];
  let anyUsesDepth = false;
  for (let i = 0; i < meshes.length; i++) {
    const mesh = meshes[i] as Mesh;
    try {
      const compiled = compileSceneMeshWithWgslBuilder(mesh, {
        scene,
        camera,
        msaaDepth: false,
      });
      const resolved = resolveTextureBindingsForCompiled(compiled, state);
      const wgslFixed = restoreMainSceneDepthWgsl(compiled.wgsl, resolved.textureBindings);
      const compiledOut: CompiledWgslSceneDraw =
        wgslFixed === compiled.wgsl ? compiled : { ...compiled, wgsl: wgslFixed };
      let compiledMsaa: CompiledWgslSceneDraw | undefined;
      let textureBindingsMsaa: readonly TslPostTextureBinding[] | undefined;
      if (resolved.usesDepth) {
        anyUsesDepth = true;
        const rawMsaa = compileSceneMeshWithWgslBuilder(mesh, {
          scene,
          camera,
          msaaDepth: true,
        });
        textureBindingsMsaa = resolveTextureBindingsForCompiled(rawMsaa, state).textureBindings;
        const msaaWgslFixed = restoreMainSceneDepthWgsl(rawMsaa.wgsl, textureBindingsMsaa);
        compiledMsaa =
          msaaWgslFixed === rawMsaa.wgsl ? rawMsaa : { ...rawMsaa, wgsl: msaaWgslFixed };
      }
      for (let k = 0; k < resolved.textureBindings.length; k++) {
        allInputs.push((resolved.textureBindings[k] as TslPostTextureBinding).source);
      }
      draws.push({
        compiled: compiledOut,
        ...(compiledMsaa === undefined ? {} : { compiledMsaa }),
        textureBindings: resolved.textureBindings,
        ...(textureBindingsMsaa === undefined ? {} : { textureBindingsMsaa }),
        usesDepth: resolved.usesDepth,
      });
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      state.ledger?.record({
        severity: 'dropped',
        subsystem: 'tsl-post',
        code: 'secondary-pass-mesh-compile-failed',
        detail: `${describeThreeOwner(mesh)}: ${reason}`,
        owner: 'RenderPipeline',
      });
    }
  }
  if (draws.length === 0) {
    return recordSecondaryPassDrop(state, passNode, 'output');
  }
  const idx = state.passes.length;
  const scale = readNodeScale(passNode);
  const sceneName =
    typeof scene.name === 'string' && scene.name.trim() ? sanitizeDebugTag(scene.name) : '';
  const debugLabel = `${sceneName ? `scene-pass:${sceneName}` : 'scene-pass'}${formatScaleSuffix(scale)}`;
  state.passes.push({
    kind: 'scene-pass',
    name: `tsl-post-scene-${idx}`,
    debugLabel,
    scale,
    format: 'hdr',
    scene,
    camera,
    draws,
    inputs: allInputs,
    usesDepth: anyUsesDepth,
  });
  state.compiledPassIndex.set(passNode, idx);
  return { kind: 'rtt', passIndex: idx };
}

function isDirectionToColorNode(
  n: PostNodeLike & { readonly name?: string; readonly op?: string },
): boolean {
  if (n.name === 'directionToColor' || n.name === 'packNormalToRGB') return true;
  if (
    nodeTypeName(n) === 'OperatorNode' &&
    n.op === '+' &&
    (n.bNode as { readonly value?: unknown } | undefined)?.value === 0.5
  ) {
    return true;
  }
  return (
    typeof n.shaderNode?.jsFunc === 'function' && n.shaderNode.jsFunc.toString().includes('0.5')
  );
}

function detectPrimaryNormalMrtMode(ownerPass: PostNodeLike): 'view' | 'view-packed' | 'world' {
  const passWithMrt = ownerPass as PostNodeLike & {
    readonly getMRT?: () => { readonly outputNodes?: Record<string, unknown> } | null | undefined;
    readonly _mrt?: { readonly outputNodes?: Record<string, unknown> } | null | undefined;
  };
  const mrtObj = typeof passWithMrt.getMRT === 'function' ? passWithMrt.getMRT() : passWithMrt._mrt;
  const normNode = mrtObj?.outputNodes?.normal;
  if (normNode === null || normNode === undefined || typeof normNode !== 'object') return 'view';
  const stack: unknown[] = [normNode];
  const seen = new Set<object>();
  let sawWorld = false;
  while (stack.length > 0 && seen.size < 64) {
    const cur = stack.pop();
    if (cur === null || cur === undefined || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    const n = cur as PostNodeLike & { readonly scope?: string; readonly name?: string };
    if (isDirectionToColorNode(n)) return 'view-packed';
    if (nodeTypeName(n) === 'NormalNode' && n.scope === 'world') sawWorld = true;
    collectLightweightChildren(n, stack);
  }
  return sawWorld ? 'world' : 'view';
}

type MrtChannelSource =
  | { readonly kind: 'gbuf-r' }
  | { readonly kind: 'gbuf-g' }
  | { readonly kind: 'gbuf-b' }
  | { readonly kind: 'opaque-mask' }
  | { readonly kind: 'const'; readonly value: number };

const SYNTHETIC_OPAQUE_MATERIAL = {
  isMeshStandardMaterial: true,
  transparent: false,
  userData: {},
};

const SYNTHETIC_TRANSPARENT_MATERIAL = {
  isMeshStandardMaterial: true,
  transparent: true,
  userData: {},
};

function readMrtOutputNode(ownerPass: PostNodeLike, slotName: string): unknown {
  const passWithMrt = ownerPass as PostNodeLike & {
    readonly getMRT?: () => { readonly outputNodes?: Record<string, unknown> } | null | undefined;
    readonly _mrt?: { readonly outputNodes?: Record<string, unknown> } | null | undefined;
  };
  const mrtObj = typeof passWithMrt.getMRT === 'function' ? passWithMrt.getMRT() : passWithMrt._mrt;
  return mrtObj?.outputNodes?.[slotName];
}

function invokeMaterialFn(node: PostNodeLike, material: Record<string, unknown>): unknown {
  const jsFunc = node.shaderNode?.jsFunc;
  if (typeof jsFunc !== 'function') return undefined;
  const prevStack = getCurrentStack();
  const tempStack = new StackNode();
  setCurrentStack(tempStack);
  try {
    return jsFunc({ material });
  } catch {
    return undefined;
  } finally {
    setCurrentStack(prevStack);
  }
}

function readConstScalar(node: unknown): number | undefined {
  if (typeof node === 'number' && Number.isFinite(node)) return node;
  if (node === null || node === undefined || typeof node !== 'object') return undefined;
  const n = node as PostNodeLike & { readonly value?: unknown; readonly node?: unknown };
  if (typeof n.value === 'number' && Number.isFinite(n.value)) return n.value;
  if (nodeTypeName(n) === 'ConvertNode' && n.node !== undefined) return readConstScalar(n.node);
  return undefined;
}

function classifyOpaqueMaskFn(node: PostNodeLike): boolean {
  if (node.isShaderCallNodeInternal !== true) return false;
  const opaqueVal = readConstScalar(invokeMaterialFn(node, SYNTHETIC_OPAQUE_MATERIAL));
  const transparentVal = readConstScalar(invokeMaterialFn(node, SYNTHETIC_TRANSPARENT_MATERIAL));
  return opaqueVal === 1 && transparentVal === 0;
}

function classifySinglePbrProperty(node: PostNodeLike): MrtChannelSource | undefined {
  const rec = node as PostNodeLike & { readonly name?: string; readonly scope?: string };
  const t = nodeTypeName(node);
  if (t === 'PropertyNode') {
    if (rec.name === 'Roughness' || rec.name === 'ClearcoatRoughness') return { kind: 'gbuf-g' };
    if (rec.name === 'Metalness') return { kind: 'gbuf-r' };
    if (rec.name === 'AO' || rec.name === 'AmbientOcclusion') return { kind: 'gbuf-b' };
  }
  if (t === 'MaterialNode') {
    if (rec.scope === 'roughness' || rec.scope === 'clearcoatRoughness') return { kind: 'gbuf-g' };
    if (rec.scope === 'metalness') return { kind: 'gbuf-r' };
    if (rec.scope === 'ao') return { kind: 'gbuf-b' };
  }
  return undefined;
}

function scanPbrPropertiesInGraph(root: PostNodeLike): {
  readonly sawRoughness: boolean;
  readonly sawMetalness: boolean;
  readonly sawAo: boolean;
} {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  let sawRoughness = false;
  let sawMetalness = false;
  let sawAo = false;
  while (stack.length > 0 && seen.size < 48) {
    const cur = stack.pop();
    if (cur === null || cur === undefined || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    const n = cur as PostNodeLike;
    const hit = classifySinglePbrProperty(n);
    if (hit?.kind === 'gbuf-g') sawRoughness = true;
    if (hit?.kind === 'gbuf-r') sawMetalness = true;
    if (hit?.kind === 'gbuf-b') sawAo = true;
    collectLightweightChildren(n, stack);
  }
  return { sawRoughness, sawMetalness, sawAo };
}

function classifyScalarMrtExpr(expr: unknown): MrtChannelSource {
  const num = readConstScalar(expr);
  if (num !== undefined) return { kind: 'const', value: num };
  if (expr === null || expr === undefined || typeof expr !== 'object') {
    return { kind: 'const', value: 0 };
  }
  const root = expr as PostNodeLike;
  if (classifyOpaqueMaskFn(root)) return { kind: 'opaque-mask' };
  const { sawRoughness, sawMetalness, sawAo } = scanPbrPropertiesInGraph(root);
  if (sawRoughness && !sawMetalness) return { kind: 'gbuf-g' };
  if (sawMetalness && !sawRoughness) return { kind: 'gbuf-r' };
  if (sawAo && !sawRoughness && !sawMetalness) return { kind: 'gbuf-b' };
  return { kind: 'const', value: 0 };
}

function flattenMrtChannelNodes(expr: unknown, out: MrtChannelSource[], depth = 0): void {
  if (out.length >= 4 || depth > 8) return;
  if (expr === null || expr === undefined || typeof expr !== 'object') {
    out.push({ kind: 'const', value: readConstScalar(expr) ?? 0 });
    return;
  }
  const n = expr as PostNodeLike;
  if (n.isShaderCallNodeInternal === true) {
    if (classifyOpaqueMaskFn(n)) {
      out.push({ kind: 'opaque-mask' });
      return;
    }
    const expanded = invokeMaterialFn(n, SYNTHETIC_OPAQUE_MATERIAL);
    if (expanded !== undefined) {
      flattenMrtChannelNodes(expanded, out, depth + 1);
      return;
    }
  }
  if (nodeTypeName(n) === 'JoinNode' && Array.isArray(n.nodes) && n.nodes.length > 0) {
    for (let i = 0; i < n.nodes.length && out.length < 4; i++) {
      flattenMrtChannelNodes(n.nodes[i], out, depth + 1);
    }
    return;
  }
  if (nodeTypeName(n) === 'ConvertNode' && n.node !== undefined) {
    flattenMrtChannelNodes(n.node, out, depth + 1);
    return;
  }
  out.push(classifyScalarMrtExpr(n));
}

function isNativeUeMetalRoughLayout(channels: readonly MrtChannelSource[]): boolean {
  return (
    channels[0]?.kind === 'gbuf-r' &&
    channels[1]?.kind === 'gbuf-g' &&
    channels[2]?.kind === 'gbuf-b' &&
    channels[3]?.kind === 'const' &&
    channels[3].value === 1
  );
}

function formatMrtChannelWgsl(ch: MrtChannelSource): string {
  if (ch.kind === 'gbuf-r') return 'gbuf.r';
  if (ch.kind === 'gbuf-g') return 'gbuf.g';
  if (ch.kind === 'gbuf-b') return 'gbuf.b';
  if (ch.kind === 'opaque-mask') return 'select(1.0, 0.0, depth >= 0.99999)';
  const v = Number.isFinite(ch.value) ? ch.value : 0;
  return Number.isInteger(v) ? `${v}.0` : `${v}`;
}

function formatMrtChannelKey(ch: MrtChannelSource): string {
  return ch.kind === 'const' ? `c${ch.value}` : ch.kind;
}

function buildMrtRemapWgsl(
  channels: readonly [MrtChannelSource, MrtChannelSource, MrtChannelSource, MrtChannelSource],
  usesDepth: boolean,
  msaaDepth: boolean,
): string {
  const depthDecl = usesDepth
    ? msaaDepth
      ? '@group(0) @binding(1) var t_depth: texture_depth_multisampled_2d;'
      : '@group(0) @binding(1) var t_depth: texture_depth_2d;'
    : '';
  const depthRead = usesDepth
    ? msaaDepth
      ? `  let d_dims = max(vec2<i32>(textureDimensions(t_depth)), vec2<i32>(1));
  let d_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = 1.0 - textureLoad(t_depth, d_px, 0);`
      : `  let d_dims = max(vec2<i32>(textureDimensions(t_depth, 0)), vec2<i32>(1));
  let d_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = 1.0 - textureLoad(t_depth, d_px, 0);`
    : '';
  const c0 = formatMrtChannelWgsl(channels[0]);
  const c1 = formatMrtChannelWgsl(channels[1]);
  const c2 = formatMrtChannelWgsl(channels[2]);
  const c3 = formatMrtChannelWgsl(channels[3]);
  return /* wgsl */ `@group(0) @binding(0) var t_gbuf: texture_2d<f32>;
${depthDecl}
${TSL_POST_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let g_dims = max(vec2<i32>(textureDimensions(t_gbuf, 0)), vec2<i32>(1));
  let g_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), g_dims - vec2<i32>(1));
  let gbuf = textureLoad(t_gbuf, g_px, 0);
${depthRead}
  return vec4<f32>(${c0}, ${c1}, ${c2}, ${c3});
}
`;
}

const BUILTIN_PBR_MRT_SLOTS = new Set(['metalness', 'metalrough', 'mr', 'roughness']);

function ensureCustomMrtRemapPass(
  slotName: string,
  slotExpr: unknown,
  state: PassCompilerState,
): TslPostTextureSource | undefined {
  const existing = state.mrtRemapPassIndex.get(slotName);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };

  const collected: MrtChannelSource[] = [];
  flattenMrtChannelNodes(slotExpr, collected);
  while (collected.length < 4) {
    collected.push({ kind: 'const', value: collected.length === 3 ? 1 : 0 });
  }
  const channels: readonly [
    MrtChannelSource,
    MrtChannelSource,
    MrtChannelSource,
    MrtChannelSource,
  ] = [
    collected[0] as MrtChannelSource,
    collected[1] as MrtChannelSource,
    collected[2] as MrtChannelSource,
    collected[3] as MrtChannelSource,
  ];
  if (!channels.some((c) => c.kind !== 'const') && BUILTIN_PBR_MRT_SLOTS.has(slotName)) {
    return undefined;
  }
  state.usesGBuffer = true;
  if (isNativeUeMetalRoughLayout(channels)) {
    return { kind: 'gbuf-metalrough' };
  }

  const usesDepth = channels.some((c) => c.kind === 'opaque-mask');
  const channelKey = channels.map(formatMrtChannelKey).join(',');
  const wgsl = buildMrtRemapWgsl(channels, usesDepth, false);
  const wgslMsaa = usesDepth ? buildMrtRemapWgsl(channels, true, true) : undefined;
  const inputs: TslPostTextureSource[] = usesDepth
    ? [{ kind: 'gbuf-metalrough' }, { kind: 'scene-depth' }]
    : [{ kind: 'gbuf-metalrough' }];
  const idx = state.passes.length;
  state.passes.push({
    kind: 'builtin-mrt-remap',
    name: `tsl-post-mrt-remap-${slotName}`,
    debugLabel: sanitizeDebugTag(slotName) || 'mrt-remap',
    scale: 1,
    format: 'ldr',
    channelKey,
    wgsl,
    ...(wgslMsaa === undefined ? {} : { wgslMsaa }),
    inputs,
    usesDepth,
  });
  state.mrtRemapPassIndex.set(slotName, idx);
  return { kind: 'rtt', passIndex: idx };
}

function resolvePrimaryMrtSlotSource(
  slotName: string | undefined,
  ownerPass: PostNodeLike,
  state: PassCompilerState,
): TslPostTextureSource | undefined {
  if (slotName === 'normal') {
    state.usesGBuffer = true;
    state.gbufferNormalMode = detectPrimaryNormalMrtMode(ownerPass);
    return { kind: 'gbuf-normal' };
  }
  if (slotName === 'diffuseColor' || slotName === 'diffuse' || slotName === 'albedo') {
    state.usesGBuffer = true;
    return { kind: 'gbuf-diffuse' };
  }
  if (slotName !== undefined) {
    const customExpr = readMrtOutputNode(ownerPass, slotName);
    if (customExpr !== undefined && customExpr !== null) {
      const remapped = ensureCustomMrtRemapPass(slotName, customExpr, state);
      if (remapped !== undefined) return remapped;
    }
  }
  if (slotName === 'metalness' || slotName === 'metalrough' || slotName === 'mr') {
    state.usesGBuffer = true;
    return { kind: 'gbuf-metalrough' };
  }
  if (slotName === 'roughness') {
    state.usesGBuffer = true;
    return { kind: 'gbuf-roughness' };
  }
  return undefined;
}

function resolveOwnerPassSource(
  ownerPass: PostNodeLike,
  texNode: PostNodeLike | null | undefined,
  tex: Texture | undefined,
  state: PassCompilerState,
): TslPostTextureSource | undefined {
  registerPassNodeTextures(state, ownerPass);
  const isDepthTex =
    (tex as (Texture & { readonly isDepthTexture?: boolean }) | undefined)?.isDepthTexture === true;
  if (ownerPass.isPassNode === true) {
    if (ownerPass === state.primaryPass) {
      if (texNode?.textureName === 'depth' || isDepthTex) {
        return { kind: 'scene-depth' };
      }
      if (texNode?.textureName === undefined || texNode.textureName === 'output') {
        return { kind: 'scene-color' };
      }
      const mrtSource = resolvePrimaryMrtSlotSource(texNode.textureName, ownerPass, state);
      if (mrtSource !== undefined) return mrtSource;
    } else if (
      (texNode?.textureName === undefined || texNode.textureName === 'output') &&
      !isDepthTex
    ) {
      return ensureSecondaryScenePass(ownerPass, state);
    }
    return recordSecondaryPassDrop(state, ownerPass, texNode?.textureName ?? 'output');
  }
  if (ownerPass.isRTTNode === true) return ensureRttPass(ownerPass, state);
  if (isAoNode(ownerPass) || isDenoiseNode(ownerPass)) return ensureAoPass(ownerPass, state);
  if (isSmaaOrFxaaNode(ownerPass)) return ensureSmaaUpstream(ownerPass, state);
  if (isBloomNode(ownerPass)) return ensureBloomPass(ownerPass, state);
  return undefined;
}

function resolveTextureRefSource(
  tex: Texture,
  state: PassCompilerState,
  texNode?: PostNodeLike | null,
): TslPostTextureSource {
  const passHit = state.passByTexture.get(tex);
  if (passHit !== undefined) {
    if (passHit.pass === state.primaryPass) {
      if (passHit.isDepth) return { kind: 'scene-depth' };
      if (passHit.isColor) return { kind: 'scene-color' };
      const mrtSource = resolvePrimaryMrtSlotSource(passHit.name ?? tex.name, passHit.pass, state);
      if (mrtSource !== undefined) return mrtSource;
    } else if (passHit.isColor && !passHit.isDepth) {
      return ensureSecondaryScenePass(passHit.pass, state);
    }
    return recordSecondaryPassDrop(state, passHit.pass, passHit.isDepth ? 'depth' : 'mrt');
  }
  const rttHit = state.rttByTexture.get(tex);
  if (rttHit !== undefined) return ensureRttPass(rttHit, state);
  const aoHit = state.aoByTexture.get(tex);
  if (aoHit !== undefined) return ensureAoPass(aoHit, state);
  const smaaHit = state.smaaByTexture.get(tex);
  if (smaaHit !== undefined) return ensureSmaaUpstream(smaaHit, state);
  const bloomHit = state.bloomByTexture.get(tex);
  if (bloomHit !== undefined) return ensureBloomPass(bloomHit, state);
  return {
    kind: 'external-texture',
    texture: tex,
    ...(texNode != null ? { textureNode: texNode as { readonly value?: Texture } } : {}),
  };
}

function resolveBindingTextureSource(
  binding: WgslFlatBinding,
  state: PassCompilerState,
): TslPostTextureSource {
  const tex = binding.raw.texture;
  const texNode = binding.raw.textureNode as PostNodeLike | null | undefined;
  const ownerPass = texNode?.passNode as PostNodeLike | null | undefined;

  if (ownerPass !== null && ownerPass !== undefined && typeof ownerPass === 'object') {
    const owned = resolveOwnerPassSource(ownerPass, texNode, tex, state);
    if (owned !== undefined) return owned;
  }
  if (texNode?.isRTTNode === true) return ensureRttPass(texNode, state);
  if (texNode != null && (isAoNode(texNode) || isDenoiseNode(texNode))) {
    return ensureAoPass(texNode, state);
  }
  if (texNode != null && isBloomNode(texNode)) return ensureBloomPass(texNode, state);
  if (tex !== undefined) return resolveTextureRefSource(tex, state, texNode);
  return { kind: 'zero' };
}

function resolveBloomInputSource(
  bloomNode: PostNodeLike,
  state: PassCompilerState,
): TslPostTextureSource {
  const rawInput = bloomNode.inputNode as PostNodeLike | null | undefined;
  if (rawInput == null || typeof rawInput !== 'object') return { kind: 'scene-color' };
  if (rawInput.isRTTNode === true) return ensureRttPass(rawInput, state);
  if (rawInput.isPassTextureNode === true) {
    const owner = rawInput.passNode as PostNodeLike | null | undefined;
    if (owner != null && typeof owner === 'object') {
      const owned = resolveOwnerPassSource(owner, rawInput, undefined, state);
      if (owned !== undefined) return owned;
    }
  }
  if (rawInput.isPassNode === true && rawInput === state.primaryPass) {
    return { kind: 'scene-color' };
  }
  const srcIdx = compilePassNode(
    rawInput,
    `tsl-post-bloom-src-${state.passes.length}`,
    1,
    'hdr',
    false,
    state,
  );
  return { kind: 'rtt', passIndex: srcIdx };
}

function ensureBloomPass(bloomNode: PostNodeLike, state: PassCompilerState): TslPostTextureSource {
  const existing = state.compiledPassIndex.get(bloomNode);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };
  const input = resolveBloomInputSource(bloomNode, state);
  const scale = readNodeScale(bloomNode);
  const idx = state.passes.length;
  state.passes.push({
    kind: 'builtin-bloom',
    name: `tsl-post-bloom-${idx}`,
    scale,
    format: 'hdr',
    input,
    bloomNode: bloomNode as unknown as TslBloomNodeLike,
    inputs: [input],
    usesDepth: false,
  });
  state.compiledPassIndex.set(bloomNode, idx);
  return { kind: 'rtt', passIndex: idx };
}

function ensureSmaaUpstream(
  smaaNode: PostNodeLike,
  state: PassCompilerState,
): TslPostTextureSource {
  const existing = state.compiledPassIndex.get(smaaNode);
  if (existing !== undefined) return { kind: 'rtt', passIndex: existing };
  const passIndex = compilePassNode(
    smaaNode,
    `tsl-post-fxaa-${state.passes.length}`,
    readNodeScale(smaaNode),
    'ldr',
    false,
    state,
  );
  state.compiledPassIndex.set(smaaNode, passIndex);
  return { kind: 'rtt', passIndex };
}

function restoreMainSceneDepthWgsl(
  wgsl: string,
  textureBindings: readonly TslPostTextureBinding[],
): string {
  const sanitized = foldConstantScreenDerivativesInWgsl(wgsl);
  const depthBindings = new Set<number>();
  for (let i = 0; i < textureBindings.length; i++) {
    const tb = textureBindings[i] as TslPostTextureBinding;
    if (tb.source.kind === 'scene-depth') depthBindings.add(tb.flatBinding);
  }
  if (depthBindings.size === 0) return sanitized;
  const depthVars = resolveFlattenedDepthVarNames(sanitized, depthBindings);
  return restoreStandardZInWgsl(sanitized, { depthValueVars: depthVars });
}

function resolveTextureBindingsForCompiled(
  compiled: {
    readonly updateBeforeNodes: readonly unknown[];
    readonly bindings: readonly WgslFlatBinding[];
  },
  state: PassCompilerState,
): { readonly textureBindings: readonly TslPostTextureBinding[]; readonly usesDepth: boolean } {
  for (let i = 0; i < compiled.updateBeforeNodes.length; i++) {
    const n = compiled.updateBeforeNodes[i];
    if (n !== null && typeof n === 'object') {
      registerPassNodeTextures(state, n as PostNodeLike);
    }
  }
  const textureBindings: TslPostTextureBinding[] = [];
  let usesDepth = false;
  for (let i = 0; i < compiled.bindings.length; i++) {
    const b = compiled.bindings[i] as WgslFlatBinding;
    if (b.kind !== 'texture') continue;
    const source = resolveBindingTextureSource(b, state);
    if (source.kind === 'scene-depth') usesDepth = true;
    textureBindings.push({ flatBinding: b.flatBinding, source });
  }
  return { textureBindings, usesDepth };
}

function compileSmaaOrFxaaPass(
  node: PostNodeLike,
  name: string,
  scale: number,
  format: 'hdr' | 'ldr' | 'output',
  applyOutputTransform: boolean,
  state: PassCompilerState,
): number {
  const isSmaa = node.isSMAANode === true || nodeTypeName(node) === 'SMAANode';
  const inner = node.textureNode as PostNodeLike | null | undefined;
  let input: TslPostTextureSource = { kind: 'scene-color' };
  if (inner != null) {
    if (inner.isRTTNode === true && !applyOutputTransform) {
      input = ensureRttPass(inner, state);
    } else if (
      inner.isPassTextureNode === true &&
      inner.passNode === state.primaryPass &&
      !applyOutputTransform
    ) {
      input = { kind: 'scene-color' };
    } else {
      const innerScale = readNodeScale(inner);
      const innerIdx = compilePassNode(
        inner.isRTTNode === true ? inner.node : inner,
        `tsl-post-pre-aa-${state.passes.length}`,
        innerScale,
        applyOutputTransform ? 'ldr' : 'hdr',
        applyOutputTransform,
        state,
        resolveTslPostDebugLabel(inner, 'pre-aa', innerScale, 'pre-aa'),
      );
      input = { kind: 'rtt', passIndex: innerIdx };
    }
  }
  const idx = state.passes.length;
  if (isSmaa) {
    state.passes.push({
      kind: 'builtin-smaa',
      name,
      scale,
      format,
      input,
      inputs: [input],
      usesDepth: false,
    });
    return idx;
  }
  state.passes.push({
    kind: 'builtin-fxaa',
    name,
    scale,
    format,
    wgsl: WGSL_POST_FXAA_PASS,
    input,
    inputs: [input],
    usesDepth: false,
  });
  return idx;
}

function compilePassNode(
  rootNode: unknown,
  name: string,
  scale: number,
  format: 'hdr' | 'ldr' | 'output',
  applyOutputTransform: boolean,
  state: PassCompilerState,
  debugLabel?: string,
): number {
  if (rootNode !== null && typeof rootNode === 'object') {
    const asNode = rootNode as PostNodeLike;
    if (isSmaaOrFxaaNode(asNode)) {
      return compileSmaaOrFxaaPass(asNode, name, scale, format, applyOutputTransform, state);
    }
    if (isAoNode(asNode) || isDenoiseNode(asNode)) {
      const src = ensureAoPass(asNode, state);
      if (src.kind === 'rtt') return src.passIndex;
    }
  }

  const scene = state.primaryPass?.scene;
  const camera = state.primaryPass?.camera;
  if (scene === undefined || camera === undefined) {
    throw new Error('Missing primary PassNode scene/camera in RenderPipeline');
  }

  // Mirror Three.js RenderPipeline._updateContext(): outputColorTransform=false only skips the
  // outer automatic renderOutput() wrap; context outputColorSpace stays SRGBColorSpace so any
  // explicit .renderOutput() node inside the graph still performs Linear->sRGB encoding.
  const targetColorSpace = SRGBColorSpace;
  const wrappedRoot = applyOutputTransform
    ? renderOutput(rootNode as never, state.toneMapping ?? NoToneMapping, SRGBColorSpace)
    : vec4(rootNode as never);

  const compiled = compileFullscreenFragmentWithWgslBuilder(wrappedRoot, {
    scene,
    camera,
    msaaDepth: false,
    outputColorSpace: targetColorSpace,
    ...(state.toneMapping === undefined ? {} : { toneMapping: state.toneMapping }),
  });
  const resolved = resolveTextureBindingsForCompiled(compiled, state);

  let compiledMsaa: CompiledWgslFullscreenPass | undefined;
  let textureBindingsMsaa: readonly TslPostTextureBinding[] | undefined;
  if (resolved.usesDepth) {
    compiledMsaa = compileFullscreenFragmentWithWgslBuilder(wrappedRoot, {
      scene,
      camera,
      msaaDepth: true,
      outputColorSpace: targetColorSpace,
      ...(state.toneMapping === undefined ? {} : { toneMapping: state.toneMapping }),
    });
    textureBindingsMsaa = resolveTextureBindingsForCompiled(compiledMsaa, state).textureBindings;
  }

  const wgsl = restoreMainSceneDepthWgsl(compiled.wgsl, resolved.textureBindings);
  const wgslMsaa =
    compiledMsaa !== undefined && textureBindingsMsaa !== undefined
      ? restoreMainSceneDepthWgsl(compiledMsaa.wgsl, textureBindingsMsaa)
      : undefined;

  const inputs = resolved.textureBindings.map((tb) => tb.source);
  const idx = state.passes.length;
  const resolvedDebugLabel = debugLabel ?? resolveTslPostDebugLabel(rootNode, name, scale);
  state.passes.push({
    kind: 'wgsl-builder',
    name,
    debugLabel: resolvedDebugLabel,
    scale,
    format,
    wgsl,
    ...(wgslMsaa === undefined ? {} : { wgslMsaa }),
    compiled,
    ...(compiledMsaa === undefined ? {} : { compiledMsaa }),
    textureBindings: resolved.textureBindings,
    ...(textureBindingsMsaa === undefined ? {} : { textureBindingsMsaa }),
    inputs,
    usesDepth: resolved.usesDepth,
  });
  return idx;
}

/**
 * Compiles a Three.js r187 `RenderPipeline.outputNode` TSL post-processing DAG into an ordered
 * list of fullscreen WGSL passes executable directly on RenderKernel's `KernelRenderGraph`,
 * using Three.js's official `WGSLNodeBuilder` as the single TSL -> WGSL authority.
 */
export function compileDirectTslPostGraph(
  outputNode: unknown,
  outputColorTransform: boolean,
  ledger?: DirectCompatibilityLedger,
  toneMapping?: ToneMapping,
): DirectTslPostGraphPlan | undefined {
  if (outputNode === null || outputNode === undefined || typeof outputNode !== 'object') {
    return undefined;
  }
  const rootLike = outputNode as PostNodeLike;
  if (
    rootLike.isPassNode === true ||
    (rootLike.isPassTextureNode === true &&
      (rootLike.textureName === undefined || rootLike.textureName === 'output'))
  ) {
    return undefined;
  }

  const state: PassCompilerState = {
    primaryPass: undefined,
    primaryScale: -1,
    usesGBuffer: false,
    gbufferNormalMode: 'view',
    passes: [],
    compiledPassIndex: new Map(),
    mrtRemapPassIndex: new Map(),
    rttByTexture: new Map(),
    aoByTexture: new Map(),
    smaaByTexture: new Map(),
    bloomByTexture: new Map(),
    passByTexture: new Map(),
    toneMapping,
    ledger,
  };

  seedPrimaryPassDiscovery(outputNode, state);
  const primaryPass = state.primaryPass;
  if (primaryPass?.scene === undefined || primaryPass.camera === undefined) {
    return undefined;
  }

  try {
    compilePassNode(
      outputNode,
      'tsl-post-output',
      1,
      'output',
      outputColorTransform,
      state,
      resolveTslPostDebugLabel(outputNode, 'final-output', 1, 'final-output'),
    );
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    ledger?.record({
      severity: 'degraded',
      subsystem: 'tsl-post',
      code: 'tsl-post-graph-fallback',
      detail: reason,
      owner: 'RenderPipeline',
    });
    return undefined;
  }

  const inputKey = (inputs: readonly TslPostTextureSource[]): string =>
    inputs
      .map((src) =>
        src.kind === 'rtt'
          ? `rtt:${src.passIndex}`
          : src.kind === 'external-texture'
            ? `ext:${src.texture.id}`
            : src.kind,
      )
      .join(',');
  const rawPrimarySamples = primaryPass.options?.samples;
  const primarySampleCount: 1 | 4 | undefined =
    typeof rawPrimarySamples === 'number' ? (rawPrimarySamples > 1 ? 4 : 1) : undefined;
  const key = `oct:${outputColorTransform ? 1 : 0}|tm:${state.toneMapping ?? 'auto'}|${state.usesGBuffer ? `gbuf:${state.gbufferNormalMode}|` : ''}${state.passes
    .map((p) =>
      p.kind === 'scene-pass'
        ? `${p.name}:${p.kind}:${p.scale}:${p.format}:${p.draws.length}:${inputKey(p.inputs)}`
        : p.kind === 'builtin-mrt-remap'
          ? `${p.name}:${p.kind}:${p.channelKey}:${inputKey(p.inputs)}`
          : p.kind === 'builtin-smaa' || p.kind === 'builtin-gtao' || p.kind === 'builtin-bloom'
            ? `${p.name}:${p.kind}:${p.scale}:${p.format}:${inputKey(p.inputs)}`
            : `${p.name}:${p.kind}:${p.scale}:${p.format}:${p.wgsl.length}:${inputKey(p.inputs)}`,
    )
    .join('|')}`;
  return {
    key,
    primaryScene: primaryPass.scene,
    primaryCamera: primaryPass.camera,
    ...(primarySampleCount === undefined ? {} : { primarySampleCount }),
    ...(primaryPass.options === undefined ? {} : { primaryPassOptions: primaryPass.options }),
    outputColorTransform,
    ...(state.usesGBuffer ? { usesGBuffer: true, gbufferNormalMode: state.gbufferNormalMode } : {}),
    passes: state.passes,
  };
}
