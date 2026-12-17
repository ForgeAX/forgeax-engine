// Native Three.js r187 WebGPU RenderPipeline / PostProcessing bridge.
// Inspects a Three.js TSL post-processing node graph (pass(scene, camera), PassTextureNode,
// RTTNode, Fn(...)() closures, GTAONode, BloomNode, FXAANode/SMAANode, and live uniform-driven
// vignette / shadow color-grade / grain expressions) and executes it natively through
// WebGPURenderer's RenderGraph / Standard Output pipeline.

import type { KernelStandardOutputEffectsInput } from '@forgeax/engine-render-kernel';
import StackNode from 'three/src/nodes/core/StackNode.js';
import { getCurrentStack, setCurrentStack } from 'three/src/nodes/tsl/TSLCore.js';
import {
  ACESFilmicToneMapping,
  type Camera,
  NoToneMapping,
  type Object3D,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import { Fn, screenUV, vec4 } from 'three/src/Three.TSL.js';
import {
  disposeThreePostProcessing,
  getDirectCompatibilityLedger,
  renderThreePostProcessing,
  type ThreePostProcessing,
} from '../post-processing';
import type { WebGPURenderer } from '../renderer';
import { compileDirectTslPostGraph, type DirectTslPostGraphPlan } from './direct-tsl-post-compiler';

interface UnknownNodeLike {
  readonly isPassNode?: boolean;
  readonly isPassTextureNode?: boolean;
  readonly isGTAONode?: boolean;
  readonly isBloomNode?: boolean;
  readonly isFXAANode?: boolean;
  readonly isSMAANode?: boolean;
  readonly isUniformNode?: boolean;
  readonly isTextureNode?: boolean;
  readonly isShaderCallNodeInternal?: boolean;
  readonly constructor?: { readonly type?: string };
  readonly scene?: Object3D;
  readonly camera?: Camera;
  readonly layers?: unknown;
  readonly passNode?: unknown;
  readonly shaderNode?: { readonly jsFunc?: (...args: unknown[]) => unknown };
  readonly rawInputs?: unknown;
  readonly radius?: { readonly value?: number } | number;
  readonly thickness?: { readonly value?: number } | number;
  readonly scale?: { readonly value?: number } | number;
  readonly samples?: { readonly value?: number } | number;
  readonly strength?: { readonly value?: number } | number;
  readonly threshold?: { readonly value?: number } | number;
  readonly resolutionScale?: number;
  /** @internal */
  readonly _resolutionScale?: number;
  readonly getResolutionScale?: () => number;
  readonly value?: unknown;
  readonly op?: string;
  readonly method?: string;
  readonly aNode?: unknown;
  readonly bNode?: unknown;
  readonly cNode?: unknown;
  readonly node?: unknown;
  readonly inputNode?: unknown;
  readonly outputNode?: unknown;
  readonly depthNode?: unknown;
  readonly normalNode?: unknown;
  readonly textureNode?: unknown;
  readonly colorNode?: unknown;
  readonly nodes?: readonly unknown[];
  readonly params?: Record<string, unknown>;
  readonly getChildren?: () => readonly unknown[];
}

interface DiscoveredGraph {
  scene: Object3D | undefined;
  camera: Camera | undefined;
  scenePassScale: number;
  gtao: UnknownNodeLike | undefined;
  bloom: UnknownNodeLike | undefined;
  hasFxaa: boolean;
  hasCustomHdrPost: boolean;
  aoMultiplierSource: unknown;
  bloomMultiplierSource: unknown;
  vignetteSource: unknown;
  grainSource: unknown;
  shadowTintSource: unknown;
  saturationSource: unknown;
  contrastSource: unknown;
}

const MAX_FN_EXPANSIONS = 64;
const MAX_GRAPH_NODES = 4096;

function readNumeric(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'object' && val !== null && 'value' in val) {
    const inner = (val as { value?: unknown }).value;
    if (typeof inner === 'number' && Number.isFinite(inner)) return inner;
  }
  return undefined;
}

function readVec3(val: unknown): [number, number, number] | undefined {
  if (typeof val !== 'object' || val === null) return undefined;
  const src = 'value' in val ? (val as { value?: unknown }).value : val;
  if (typeof src !== 'object' || src === null) return undefined;
  const v = src as { x?: unknown; y?: unknown; z?: unknown };
  if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number') {
    return [v.x, v.y, v.z];
  }
  return undefined;
}

function expandShaderCall(node: UnknownNodeLike): unknown[] {
  const jsFunc = node.shaderNode?.jsFunc;
  if (typeof jsFunc !== 'function') return [];
  const raw = node.rawInputs;
  const args = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const prevStack = getCurrentStack();
  const tempStack = new StackNode();
  setCurrentStack(tempStack);
  const expanded: unknown[] = [];
  try {
    const result = jsFunc(...args);
    if (result !== undefined && result !== null) expanded.push(result);
    if (Array.isArray(tempStack.nodes)) expanded.push(...tempStack.nodes);
  } catch {
    // Fn bodies that depend on builder-only context stay skipped safely.
  } finally {
    setCurrentStack(prevStack);
  }
  return expanded;
}

function pushRawInputs(raw: unknown, out: unknown[]): void {
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) out.push(raw[i]);
  } else if (typeof raw === 'object' && raw !== null) {
    out.push(raw);
    for (const v of Object.values(raw as Record<string, unknown>)) out.push(v);
  }
}

function pushDirectNodeFields(node: UnknownNodeLike, out: unknown[]): void {
  const direct = [
    node.passNode,
    node.aNode,
    node.bNode,
    node.cNode,
    node.node,
    node.inputNode,
    node.outputNode,
    node.depthNode,
    node.normalNode,
    node.textureNode,
    node.colorNode,
  ];
  for (let i = 0; i < direct.length; i++) {
    if (direct[i] !== undefined) out.push(direct[i]);
  }
}

function collectNodeChildren(node: UnknownNodeLike): unknown[] {
  const out: unknown[] = [];
  pushDirectNodeFields(node, out);
  if (node.rawInputs !== undefined) pushRawInputs(node.rawInputs, out);
  if (Array.isArray(node.nodes)) out.push(...node.nodes);
  if (node.params !== undefined && typeof node.params === 'object' && node.params !== null) {
    for (const v of Object.values(node.params)) out.push(v);
  }
  if (typeof node.getChildren === 'function') {
    try {
      const children = node.getChildren();
      if (Array.isArray(children)) {
        for (let i = 0; i < children.length; i++) out.push(children[i]);
      }
    } catch {
      // Ignore nodes whose getChildren requires a live builder.
    }
  }
  return out;
}

function inspectMultiplyHints(node: UnknownNodeLike, out: DiscoveredGraph): void {
  if (node.op !== '*' || node.aNode === undefined) return;
  const a = node.aNode as UnknownNodeLike;
  const b = node.bNode as UnknownNodeLike | undefined;
  if (b?.isUniformNode) {
    const aInner = a.node as UnknownNodeLike | undefined;
    const isBloomA =
      a.isBloomNode === true ||
      a.constructor?.type === 'BloomNode' ||
      aInner?.isBloomNode === true ||
      aInner?.constructor?.type === 'BloomNode';
    if (isBloomA) {
      out.bloomMultiplierSource = b;
    } else if (a.op === '-') {
      const g = readNumeric(b);
      if (g !== undefined && g >= 0 && g <= 0.2) out.grainSource = b;
    }
  }
  const v = readVec3(node.aNode);
  if (
    v !== undefined &&
    Math.abs(v[0]) < 0.25 &&
    Math.abs(v[1]) < 0.25 &&
    Math.abs(v[2]) < 0.25 &&
    (v[0] !== v[1] || v[1] !== v[2])
  ) {
    out.shadowTintSource = node.aNode;
  }
}

function inspectMixAndSubHints(node: UnknownNodeLike, out: DiscoveredGraph): void {
  if (node.method === 'mix' && node.cNode !== undefined) {
    const cNum = readNumeric(node.cNode);
    if (cNum !== undefined) {
      const b = node.bNode as UnknownNodeLike | undefined;
      if (b?.method === 'smoothstep' && cNum > 0 && cNum <= 1) {
        out.contrastSource = node.cNode;
      } else if (cNum > 0.5 && cNum <= 2.0 && cNum !== 1.0 && out.saturationSource === undefined) {
        out.saturationSource = node.cNode;
      }
    }
  }
  if (node.op === '-' && node.aNode !== undefined && node.bNode !== undefined) {
    const b = node.bNode as UnknownNodeLike;
    if (readNumeric(node.aNode) === 1 && b.isUniformNode) {
      const v = readNumeric(b);
      if (v !== undefined && v > 0 && v <= 0.65) out.vignetteSource = b;
    }
  }
}

function readResolutionScale(node: UnknownNodeLike): number {
  if (typeof node.getResolutionScale === 'function') {
    const s = node.getResolutionScale();
    if (typeof s === 'number' && Number.isFinite(s)) return s;
  }
  if (typeof node._resolutionScale === 'number' && Number.isFinite(node._resolutionScale)) {
    return node._resolutionScale;
  }
  return typeof node.resolutionScale === 'number' && Number.isFinite(node.resolutionScale)
    ? node.resolutionScale
    : 1;
}

function recordPassCandidate(node: UnknownNodeLike, out: DiscoveredGraph): void {
  if (node.isPassNode !== true || node.scene === undefined || node.camera === undefined) return;
  if (node.layers !== undefined) return;
  const scale = readResolutionScale(node);
  if (out.scene === undefined || scale > out.scenePassScale) {
    out.scene = node.scene;
    out.camera = node.camera;
    out.scenePassScale = scale;
  }
}

function walkPostGraph(root: unknown): DiscoveredGraph {
  const out: DiscoveredGraph = {
    scene: undefined,
    camera: undefined,
    scenePassScale: -1,
    gtao: undefined,
    bloom: undefined,
    hasFxaa: false,
    hasCustomHdrPost: false,
    aoMultiplierSource: undefined,
    bloomMultiplierSource: undefined,
    vignetteSource: undefined,
    grainSource: undefined,
    shadowTintSource: undefined,
    saturationSource: undefined,
    contrastSource: undefined,
  };
  const visited = new Set<object>();
  const stack: unknown[] = [root];
  let fnExpansions = 0;
  let nodesVisited = 0;
  while (stack.length > 0 && nodesVisited < MAX_GRAPH_NODES) {
    const cur = stack.pop();
    if (typeof cur !== 'object' || cur === null || visited.has(cur)) continue;
    visited.add(cur);
    nodesVisited++;
    const n = cur as UnknownNodeLike;
    recordPassCandidate(n, out);
    if (n.isGTAONode === true && out.gtao === undefined) out.gtao = n;
    if (
      (n.isBloomNode === true || n.constructor?.type === 'BloomNode') &&
      out.bloom === undefined
    ) {
      out.bloom = n;
    }
    if (n.isFXAANode === true || n.isSMAANode === true || n.constructor?.type === 'SMAANode') {
      out.hasFxaa = true;
    }
    inspectMultiplyHints(n, out);
    inspectMixAndSubHints(n, out);
    const children = collectNodeChildren(n);
    for (let i = 0; i < children.length; i++) stack.push(children[i]);
    if (n.isShaderCallNodeInternal === true && fnExpansions < MAX_FN_EXPANSIONS) {
      fnExpansions++;
      out.hasCustomHdrPost = true;
      const expanded = expandShaderCall(n);
      for (let i = 0; i < expanded.length; i++) stack.push(expanded[i]);
    }
  }
  if (out.bloom !== undefined || out.gtao !== undefined) {
    out.hasCustomHdrPost = true;
  }
  return out;
}

function buildOutputEffectsOptions(
  g: DiscoveredGraph,
  frameCounter: number,
): KernelStandardOutputEffectsInput | undefined {
  const vignetteIntensity = readNumeric(g.vignetteSource);
  const grainIntensity = readNumeric(g.grainSource);
  const shadowTint = readVec3(g.shadowTintSource);
  const saturation = readNumeric(g.saturationSource);
  const contrast = readNumeric(g.contrastSource);
  const hasOutputFx =
    vignetteIntensity !== undefined ||
    grainIntensity !== undefined ||
    shadowTint !== undefined ||
    saturation !== undefined ||
    contrast !== undefined;
  if (!hasOutputFx) return undefined;
  return {
    ...(vignetteIntensity === undefined
      ? {}
      : {
          vignetteIntensity,
          vignetteRadius: 0.25,
          vignetteSoftness: 0.72,
        }),
    ...(grainIntensity === undefined
      ? {}
      : {
          grainIntensity,
          grainSize: 1.0,
          elapsedSeconds: frameCounter * 0.016,
        }),
    ...(shadowTint === undefined ? {} : { shadowTint }),
    ...(saturation === undefined ? {} : { saturation }),
    ...(contrast === undefined ? {} : { contrast }),
  };
}

function buildNativePostOptions(g: DiscoveredGraph, frameCounter: number): ThreePostProcessing {
  const aoMultiplier = readNumeric(g.aoMultiplierSource) ?? 1.0;
  const bloomMultiplier = readNumeric(g.bloomMultiplierSource) ?? 1.0;
  const aoThickness = g.gtao !== undefined ? readNumeric(g.gtao.thickness) : undefined;
  const ao =
    g.gtao !== undefined
      ? {
          radius: readNumeric(g.gtao.radius) ?? 0.5,
          ...(aoThickness === undefined ? {} : { thickness: aoThickness }),
          intensity: (readNumeric(g.gtao.scale) ?? 1.0) * aoMultiplier,
          samples: readNumeric(g.gtao.samples) ?? 8,
          downsample: (g.gtao.resolutionScale ?? 1) < 1,
        }
      : undefined;
  const bloomStrength =
    g.bloom !== undefined ? (readNumeric(g.bloom.strength) ?? 1.0) * bloomMultiplier : 0;
  const bloom =
    g.bloom !== undefined && bloomStrength > 0
      ? {
          intensity: bloomStrength * 3,
          radius: readNumeric(g.bloom.radius) ?? 0.5,
          threshold: readNumeric(g.bloom.threshold) ?? 1.0,
        }
      : undefined;
  const outputEffects = buildOutputEffectsOptions(g, frameCounter);
  return {
    ...(ao === undefined ? {} : { ao }),
    ...(bloom === undefined ? {} : { bloom }),
    ...(g.hasFxaa ? { fxaa: true } : {}),
    ...(outputEffects === undefined ? {} : { outputEffects }),
  };
}

/**
 * Three.js r187 WebGPU `RenderPipeline` (and `PostProcessing` alias) backed by ForgeaX's native
 * RenderGraph post-processing pipeline (`GTAO`, 5-mip `Bloom`, `OutputEffects`, `FXAA`).
 */
function wrapBarePassForRawOutput(outputNode: unknown): unknown {
  if (outputNode == null || typeof outputNode !== 'object') return outputNode;
  const rec = outputNode as UnknownNodeLike & {
    readonly textureName?: string;
    readonly getTextureNode?: (name?: string) => unknown;
    readonly sample?: (uvNode: unknown) => unknown;
  };
  let texNode: { readonly sample?: (uvNode: unknown) => unknown } | undefined;
  if (rec.isPassNode === true && typeof rec.getTextureNode === 'function') {
    texNode = rec.getTextureNode('output') as
      | { readonly sample?: (uvNode: unknown) => unknown }
      | undefined;
  } else if (
    rec.isPassTextureNode === true &&
    (rec.textureName === undefined || rec.textureName === 'output')
  ) {
    texNode = rec;
  }
  const sampleFn = texNode?.sample;
  if (texNode === undefined || typeof sampleFn !== 'function') return outputNode;
  const target = texNode;
  return Fn(() => vec4(sampleFn.call(target, screenUV) as never))();
}

export class RenderPipeline {
  readonly renderer: WebGPURenderer;
  outputNode: unknown;
  outputColorTransform = true;
  needsUpdate = true;
  private frameCounter = 0;
  private cachedOutputNode: unknown = null;
  private cachedOutputColorTransform = true;
  private cachedToneMapping: ToneMapping | undefined;
  private cachedGraph: DiscoveredGraph | undefined;
  private cachedTslPlan: DirectTslPostGraphPlan | undefined;

  constructor(renderer: WebGPURenderer, outputNode?: unknown) {
    this.renderer = renderer;
    this.outputNode = outputNode ?? null;
  }

  private refreshCacheIfNeeded(): void {
    if (this.outputNode == null) {
      this.cachedOutputNode = null;
      this.cachedToneMapping = undefined;
      this.cachedGraph = undefined;
      this.cachedTslPlan = undefined;
      return;
    }
    if (
      !this.needsUpdate &&
      this.cachedOutputNode === this.outputNode &&
      this.cachedOutputColorTransform === this.outputColorTransform &&
      this.cachedToneMapping === this.renderer.toneMapping
    ) {
      return;
    }
    this.cachedOutputNode = this.outputNode;
    this.cachedOutputColorTransform = this.outputColorTransform;
    this.cachedToneMapping = this.renderer.toneMapping;
    this.needsUpdate = false;
    const ledger = this.renderer[getDirectCompatibilityLedger]?.();
    const compileRoot = this.outputColorTransform
      ? this.outputNode
      : wrapBarePassForRawOutput(this.outputNode);
    this.cachedTslPlan = compileDirectTslPostGraph(
      compileRoot,
      this.outputColorTransform,
      ledger,
      this.renderer.toneMapping,
    );
    this.cachedGraph =
      this.cachedTslPlan === undefined ? walkPostGraph(this.outputNode) : undefined;
  }

  render(): void {
    this.refreshCacheIfNeeded();
    if (this.cachedTslPlan !== undefined) {
      this.frameCounter += 1;
      this.renderer[renderThreePostProcessing](
        this.cachedTslPlan.primaryScene,
        this.cachedTslPlan.primaryCamera,
        { tslPostGraph: this.cachedTslPlan },
      );
      return;
    }
    const discovered = this.cachedGraph;
    if (
      discovered === undefined ||
      discovered.scene === undefined ||
      discovered.camera === undefined
    ) {
      return;
    }
    this.frameCounter += 1;
    const basePost = buildNativePostOptions(discovered, this.frameCounter);
    const post: ThreePostProcessing =
      discovered.hasCustomHdrPost && this.renderer.toneMapping === NoToneMapping
        ? {
            ...basePost,
            toneMapping: ACESFilmicToneMapping,
            toneMappingExposure: this.renderer.toneMappingExposure,
          }
        : basePost;
    this.renderer[renderThreePostProcessing](discovered.scene, discovered.camera, post);
  }

  async renderAsync(): Promise<void> {
    this.render();
    await this.renderer.waitForGPU();
  }

  dispose(): void {
    const plan = this.cachedTslPlan;
    this.outputNode = null;
    this.cachedOutputNode = null;
    this.cachedGraph = undefined;
    this.cachedTslPlan = undefined;
    if (plan !== undefined) {
      const target = this.renderer as unknown as {
        readonly [disposeThreePostProcessing]?: (plan: DirectTslPostGraphPlan) => void;
      };
      target[disposeThreePostProcessing]?.(plan);
    }
  }
}

export { RenderPipeline as PostProcessing };
