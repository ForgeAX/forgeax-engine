// Native Three.js r187 WebGPU RenderPipeline / PostProcessing bridge.
// Inspects a Three.js TSL post-processing node graph (pass(scene, camera), GTAONode, BloomNode,
// FXAANode, and live uniform-driven vignette / shadow color-grade / grain expressions) and executes
// it natively through WebGPURenderer's KernelRenderGraph / Standard Output pipeline.

import type { KernelStandardOutputEffectsInput } from '@forgeax/engine-render-kernel';
import type { Camera, Object3D } from 'three/src/Three.Core.js';
import { renderThreePostProcessing, type ThreePostProcessing } from '../post-processing';
import type { WebGPURenderer } from '../renderer';

interface UnknownNodeLike {
  readonly isPassNode?: boolean;
  readonly isGTAONode?: boolean;
  readonly isBloomNode?: boolean;
  readonly isFXAANode?: boolean;
  readonly isUniformNode?: boolean;
  readonly isTextureNode?: boolean;
  readonly scene?: Object3D;
  readonly camera?: Camera;
  readonly layers?: unknown;
  readonly radius?: { readonly value?: number } | number;
  readonly scale?: { readonly value?: number } | number;
  readonly samples?: { readonly value?: number } | number;
  readonly strength?: { readonly value?: number } | number;
  readonly threshold?: { readonly value?: number } | number;
  readonly resolutionScale?: number;
  readonly value?: unknown;
  readonly op?: string;
  readonly method?: string;
  readonly aNode?: unknown;
  readonly bNode?: unknown;
  readonly cNode?: unknown;
  readonly node?: unknown;
  readonly inputNode?: unknown;
  readonly textureNode?: unknown;
  readonly colorNode?: unknown;
  readonly nodes?: readonly unknown[];
  readonly params?: Record<string, unknown>;
}

interface DiscoveredGraph {
  scene: Object3D | undefined;
  camera: Camera | undefined;
  gtao: UnknownNodeLike | undefined;
  bloom: UnknownNodeLike | undefined;
  hasFxaa: boolean;
  aoMultiplier: number | undefined;
  bloomMultiplier: number | undefined;
  vignetteIntensity: number | undefined;
  grainIntensity: number | undefined;
  grainFrame: number | undefined;
  shadowTint: [number, number, number] | undefined;
  saturation: number | undefined;
  contrast: number | undefined;
}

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

function collectNodeChildren(node: UnknownNodeLike): unknown[] {
  const out: unknown[] = [];
  if (node.aNode !== undefined) out.push(node.aNode);
  if (node.bNode !== undefined) out.push(node.bNode);
  if (node.cNode !== undefined) out.push(node.cNode);
  if (node.node !== undefined) out.push(node.node);
  if (node.inputNode !== undefined) out.push(node.inputNode);
  if (node.textureNode !== undefined) out.push(node.textureNode);
  if (node.colorNode !== undefined) out.push(node.colorNode);
  if (Array.isArray(node.nodes)) out.push(...node.nodes);
  if (node.params !== undefined && typeof node.params === 'object') {
    for (const v of Object.values(node.params)) out.push(v);
  }
  return out;
}

function inspectMultiplyHints(node: UnknownNodeLike, out: DiscoveredGraph): void {
  if (node.op !== '*' || node.aNode === undefined) return;
  const a = node.aNode as UnknownNodeLike;
  const b = node.bNode as UnknownNodeLike | undefined;
  if (b?.isUniformNode) {
    const isBloomA = a.isBloomNode || (a.node as UnknownNodeLike | undefined)?.isBloomNode;
    if (isBloomA) {
      out.bloomMultiplier = readNumeric(b);
    } else if (a.op === '-') {
      const g = readNumeric(b);
      if (g !== undefined && g >= 0 && g <= 0.2) out.grainIntensity = g;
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
    out.shadowTint = v;
  }
}

function inspectMixAndSubHints(node: UnknownNodeLike, out: DiscoveredGraph): void {
  if (node.method === 'mix' && node.cNode !== undefined) {
    const cNum = readNumeric(node.cNode);
    if (cNum !== undefined) {
      const b = node.bNode as UnknownNodeLike | undefined;
      if (b?.method === 'smoothstep' && cNum > 0 && cNum <= 1) {
        out.contrast = cNum;
      } else if (cNum > 0.5 && cNum <= 2.0 && cNum !== 1.0 && out.saturation === undefined) {
        out.saturation = cNum;
      }
    }
  }
  if (node.op === '-' && node.aNode !== undefined && node.bNode !== undefined) {
    const b = node.bNode as UnknownNodeLike;
    if (readNumeric(node.aNode) === 1 && b.isUniformNode) {
      const v = readNumeric(b);
      if (v !== undefined && v >= 0 && v <= 1) out.vignetteIntensity = v;
    }
  }
}

function inspectGradeHints(node: UnknownNodeLike, out: DiscoveredGraph): void {
  inspectMultiplyHints(node, out);
  inspectMixAndSubHints(node, out);
}

function walkPostGraph(root: unknown): DiscoveredGraph {
  const out: DiscoveredGraph = {
    scene: undefined,
    camera: undefined,
    gtao: undefined,
    bloom: undefined,
    hasFxaa: false,
    aoMultiplier: undefined,
    bloomMultiplier: undefined,
    vignetteIntensity: undefined,
    grainIntensity: undefined,
    grainFrame: undefined,
    shadowTint: undefined,
    saturation: undefined,
    contrast: undefined,
  };
  const visited = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur !== 'object' || cur === null || visited.has(cur)) continue;
    visited.add(cur);
    const n = cur as UnknownNodeLike;
    if (n.isPassNode === true && n.scene !== undefined && n.camera !== undefined) {
      if (n.layers === undefined && out.scene === undefined) {
        out.scene = n.scene;
        out.camera = n.camera;
      }
    }
    if (n.isGTAONode === true && out.gtao === undefined) out.gtao = n;
    if (n.isBloomNode === true && out.bloom === undefined) out.bloom = n;
    if (n.isFXAANode === true) out.hasFxaa = true;
    inspectGradeHints(n, out);
    const children = collectNodeChildren(n);
    for (let i = 0; i < children.length; i++) stack.push(children[i]);
  }
  return out;
}

function buildOutputEffectsOptions(
  g: DiscoveredGraph,
  frameCounter: number,
): KernelStandardOutputEffectsInput | undefined {
  const hasOutputFx =
    g.vignetteIntensity !== undefined ||
    g.grainIntensity !== undefined ||
    g.shadowTint !== undefined ||
    g.saturation !== undefined ||
    g.contrast !== undefined;
  if (!hasOutputFx) return undefined;
  return {
    ...(g.vignetteIntensity === undefined
      ? {}
      : {
          vignetteIntensity: g.vignetteIntensity,
          vignetteRadius: 0.25,
          vignetteSoftness: 0.72,
        }),
    ...(g.grainIntensity === undefined
      ? {}
      : {
          grainIntensity: g.grainIntensity,
          grainSize: 1.0,
          elapsedSeconds: frameCounter * 0.016,
        }),
    ...(g.shadowTint === undefined ? {} : { shadowTint: g.shadowTint }),
    ...(g.saturation === undefined ? {} : { saturation: g.saturation }),
    ...(g.contrast === undefined ? {} : { contrast: g.contrast }),
  };
}

function buildNativePostOptions(g: DiscoveredGraph, frameCounter: number): ThreePostProcessing {
  const ao =
    g.gtao !== undefined
      ? {
          radius: readNumeric(g.gtao.radius) ?? 0.5,
          intensity: (readNumeric(g.gtao.scale) ?? 1.0) * (g.aoMultiplier ?? 1.0),
          samples: readNumeric(g.gtao.samples) ?? 8,
          downsample: (g.gtao.resolutionScale ?? 1) < 1,
        }
      : undefined;
  const bloomStrength =
    g.bloom !== undefined ? (readNumeric(g.bloom.strength) ?? 1.0) * (g.bloomMultiplier ?? 1.0) : 0;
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
export class RenderPipeline {
  readonly renderer: WebGPURenderer;
  outputNode: unknown;
  outputColorTransform = true;
  needsUpdate = true;
  private frameCounter = 0;

  constructor(renderer: WebGPURenderer, outputNode?: unknown) {
    this.renderer = renderer;
    this.outputNode = outputNode ?? null;
  }

  render(): void {
    if (this.outputNode == null) return;
    const discovered = walkPostGraph(this.outputNode);
    if (discovered.scene === undefined || discovered.camera === undefined) return;
    this.frameCounter += 1;
    const post = buildNativePostOptions(discovered, this.frameCounter);
    this.renderer[renderThreePostProcessing](discovered.scene, discovered.camera, post);
  }

  async renderAsync(): Promise<void> {
    this.render();
    await this.renderer.waitForGPU();
  }

  dispose(): void {
    this.outputNode = null;
  }
}

export { RenderPipeline as PostProcessing };
