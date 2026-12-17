// Shared minimal Three.js r187 WGSLNodeBuilder host & binding flattener.
// Uses Three.js's own official WGSLNodeBuilder as the single authority for TSL -> WGSL compilation
// (covering Fn, If/Else, Loop/Break, Switch, mat3/mat4, uniformArray, frontFacing, normalMap, etc.)
// with zero per-frame allocations on live uniform updates.

import type { BindingSetBuilder, KernelGraphFrameResources } from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import QuadMesh from 'three/src/renderers/common/QuadMesh.js';
import StandardNodeLibrary from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import {
  ACESFilmicToneMapping,
  BufferGeometry,
  type Camera,
  Float32BufferAttribute,
  HalfFloatType,
  InstancedBufferAttribute,
  NoColorSpace,
  NoToneMapping,
  type Object3D,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import { context } from 'three/src/Three.TSL.js';

const SHARED_NODE_LIBRARY = new StandardNodeLibrary();
const SHARED_CONTEXT_NODE = context(null);
const EMPTY_DEVICE_FEATURES: ReadonlySet<string> = new Set<string>();
let sharedDeviceFeatures: ReadonlySet<string> = EMPTY_DEVICE_FEATURES;

export function setSharedWgslBuilderDeviceFeatures(
  features: ReadonlySet<string> | undefined,
): void {
  sharedDeviceFeatures = features ?? EMPTY_DEVICE_FEATURES;
}

export function getSharedWgslBuilderDeviceFeatures(): ReadonlySet<string> {
  return sharedDeviceFeatures;
}

export interface ThreeWgslBuilderHost {
  readonly renderer: Record<string, unknown>;
  setViewport(
    width: number,
    height: number,
    vpX?: number,
    vpY?: number,
    vpW?: number,
    vpH?: number,
  ): void;
  setToneMapping(toneMapping: ToneMapping, exposure: number): void;
  setMsaaDepth(msaa: boolean): void;
  setDeviceFeatures(features: ReadonlySet<string> | undefined): void;
}

export function createThreeWgslBuilderHost(options?: {
  readonly lightingEnabled?: boolean;
  readonly msaaDepth?: boolean;
  readonly toneMapping?: ToneMapping;
  readonly toneMappingExposure?: number;
  readonly outputColorSpace?: string;
  readonly deviceFeatures?: ReadonlySet<string> | undefined;
}): ThreeWgslBuilderHost {
  let bufWidth = 1280;
  let bufHeight = 720;
  let vpX = 0;
  let vpY = 0;
  let vpWidth = 1280;
  let vpHeight = 720;
  let msaaDepth = options?.msaaDepth ?? false;
  let explicitFeatures = options?.deviceFeatures;
  const renderer: Record<string, unknown> = {
    isRenderer: true,
    coordinateSystem: WebGPUCoordinateSystem,
    reversedDepthBuffer: false,
    toneMapping: options?.toneMapping ?? ACESFilmicToneMapping,
    toneMappingExposure: options?.toneMappingExposure ?? 1.0,
    outputColorSpace: options?.outputColorSpace ?? SRGBColorSpace,
    shadowMap: { enabled: false, type: 1 },
    lighting: { enabled: options?.lightingEnabled ?? false },
    debug: { diagnostics: { keywords: false } },
    contextNode: SHARED_CONTEXT_NODE,
    library: SHARED_NODE_LIBRARY,
    backend: {
      isWebGPUBackend: true,
      compatibilityMode: false,
      device: null,
      utils: {
        getTextureSampleData(tex: { readonly isDepthTexture?: boolean } | null | undefined) {
          const samples = msaaDepth && tex?.isDepthTexture === true ? 4 : 1;
          return { primarySamples: samples, samples };
        },
      },
      capabilities: {
        getUniformBufferLimit: () => 65536,
      },
      getMaxAnisotropy: () => 16,
    },
    getRenderTarget: () => null,
    getCanvasTarget: () => null,
    copyFramebufferToTexture: () => {},
    getMRT: () => null,
    getDrawingBufferSize: (target: { set(x: number, y: number): unknown }) =>
      target.set(bufWidth, bufHeight),
    getViewport: (target: { set(x: number, y: number, w: number, h: number): unknown }) =>
      target.set(vpX, vpY, vpWidth, vpHeight),
    getPixelRatio: () => 1,
    getOutputBufferType: () => HalfFloatType,
    hasFeature: (name: string) => (explicitFeatures ?? sharedDeviceFeatures).has(name),
    hasCompatibility: () => true,
    getContext: () => ({}),
    nodes: { library: SHARED_NODE_LIBRARY },
  };
  return {
    renderer,
    setViewport(width: number, height: number, x = 0, y = 0, w = width, h = height): void {
      bufWidth = Math.max(1, width);
      bufHeight = Math.max(1, height);
      vpX = x;
      vpY = y;
      vpWidth = Math.max(1, w);
      vpHeight = Math.max(1, h);
    },
    setToneMapping(toneMapping: ToneMapping, exposure: number): void {
      renderer.toneMapping = toneMapping;
      renderer.toneMappingExposure = Number.isFinite(exposure) ? exposure : 1.0;
    },
    setMsaaDepth(msaa: boolean): void {
      msaaDepth = msaa;
    },
    setDeviceFeatures(features: ReadonlySet<string> | undefined): void {
      explicitFeatures = features;
    },
  };
}

export interface ThreeBindGroupLike {
  readonly name?: string;
  readonly bindings: readonly ThreeBindingLike[];
}

export interface ThreeStorageAttributeLike {
  readonly array?: ArrayBufferView;
  readonly itemSize?: number;
  readonly byteLength?: number;
  readonly version?: number;
  readonly updateRanges?: readonly { readonly start: number; readonly count: number }[];
  clearUpdateRanges?: () => void;
}

export interface ThreeBindingLike {
  readonly name?: string;
  readonly isUniformsGroup?: boolean;
  readonly isUniformBuffer?: boolean;
  readonly isStorageBuffer?: boolean;
  readonly isSampler?: boolean;
  readonly isSampledTexture?: boolean;
  readonly texture?: Texture;
  readonly textureNode?: unknown;
  readonly attribute?: ThreeStorageAttributeLike;
  readonly buffer?: ArrayBufferView;
  readonly byteLength?: number;
  update?: () => boolean;
}

export interface WgslFlatBinding {
  readonly flatBinding: number;
  readonly originalGroup: number;
  readonly originalBinding: number;
  readonly kind: 'uniforms-group' | 'uniform-buffer' | 'sampler' | 'comparison-sampler' | 'texture';
  readonly isDepthTexture?: boolean | undefined;
  readonly raw: ThreeBindingLike;
  readonly bytes?: Uint8Array | undefined;
}

export interface CompiledWgslFullscreenPass {
  readonly wgsl: string;
  readonly bindings: readonly WgslFlatBinding[];
  readonly updateNodes: readonly unknown[];
  readonly updateBeforeNodes: readonly unknown[];
  readonly frame: NodeFrame;
  readonly quad: QuadMesh;
  readonly material: MeshBasicNodeMaterial;
  readonly host: ThreeWgslBuilderHost;
}

/** Advance the existing NodeFrame before uploading the live binding values. */
export function updateWgslFrame(
  compiled: Pick<CompiledWgslFullscreenPass, 'frame' | 'updateNodes'>,
  camera: Camera | undefined,
  updateBeforeNodes?: readonly unknown[],
): void {
  const { frame, updateNodes } = compiled;
  if (camera !== undefined) frame.camera = camera as never;
  frame.frameId += 1;
  frame.renderId += 1;
  if (updateBeforeNodes !== undefined) {
    for (let i = 0; i < updateBeforeNodes.length; i++) {
      frame.updateBeforeNode(updateBeforeNodes[i] as never);
    }
  }
  for (let i = 0; i < updateNodes.length; i++) {
    frame.updateNode(updateNodes[i] as never);
  }
}

export function bindWgslUniform(
  binding: WgslFlatBinding,
  builder: BindingSetBuilder,
  resources: KernelGraphFrameResources,
): void {
  binding.raw.update?.();
  const bytes = binding.bytes;
  if (bytes !== undefined && bytes.byteLength > 0) {
    const slice = resources.writeUniform(bytes);
    builder.bindUniformSlice(binding.flatBinding, slice.offset, slice.length);
  }
}

interface ParsedFragLocationParam {
  readonly location: number;
  readonly type: string;
}

function parseFragmentLocationParams(wgsl: string): readonly ParsedFragLocationParam[] {
  const fnMatch = /@fragment\s+fn\s+main\s*\(([\s\S]*?)\)\s*->/.exec(wgsl);
  if (fnMatch === null) return [];
  const paramsText = fnMatch[1] ?? '';
  const out: ParsedFragLocationParam[] = [];
  const locRe = /@location\(\s*(\d+)\s*\)\s+\w+\s*:\s*([\w<>]+)/g;
  for (const m of paramsText.matchAll(locRe)) {
    out.push({
      location: Number(m[1]),
      type: m[2] ?? 'vec2<f32>',
    });
  }
  return out;
}

function buildFullscreenVertexShader(locParams: readonly ParsedFragLocationParam[]): string {
  if (locParams.length === 0) {
    return /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, 3.0), vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0));
  return vec4<f32>(p[idx], 0.0, 1.0);
}
`;
  }
  const fields = ['@builtin(position) pos: vec4<f32>,'];
  const assigns = ['o.pos = vec4<f32>(p[idx], 0.0, 1.0);'];
  for (let i = 0; i < locParams.length; i++) {
    const p = locParams[i] as ParsedFragLocationParam;
    fields.push(`@location(${p.location}) v_${i}: ${p.type},`);
    if (p.type === 'vec2<f32>' || p.type === 'vec2f') {
      assigns.push(`o.v_${i} = uv[idx];`);
    } else if (p.type === 'vec3<f32>' || p.type === 'vec3f') {
      assigns.push(`o.v_${i} = vec3<f32>(p[idx], 0.0);`);
    } else if (p.type === 'vec4<f32>' || p.type === 'vec4f') {
      assigns.push(`o.v_${i} = vec4<f32>(p[idx], 0.0, 1.0);`);
    } else {
      assigns.push(`o.v_${i} = ${p.type}(0);`);
    }
  }
  return /* wgsl */ `
struct ForgeaxPostVsOut {
  ${fields.join('\n  ')}
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> ForgeaxPostVsOut {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, 3.0), vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0));
  var uv = array<vec2<f32>, 3>(vec2<f32>(0.0, -1.0), vec2<f32>(0.0, 1.0), vec2<f32>(2.0, 1.0));
  var o: ForgeaxPostVsOut;
  ${assigns.join('\n  ')}
  return o;
}
`;
}

function classifyBinding(raw: ThreeBindingLike): WgslFlatBinding['kind'] | undefined {
  if (raw.isSampledTexture === true) return 'texture';
  if (raw.isSampler === true) return 'sampler';
  if (raw.isUniformsGroup === true) return 'uniforms-group';
  if (raw.isUniformBuffer === true && raw.isStorageBuffer !== true) return 'uniform-buffer';
  return undefined;
}

function makeBindingBytesView(raw: ThreeBindingLike): Uint8Array | undefined {
  const buf = raw.buffer;
  if (buf === undefined) return undefined;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function flattenWgslStageBindings(
  src: string,
  bindGroups: readonly ThreeBindGroupLike[],
  assigned: Map<string, number>,
  bindings: WgslFlatBinding[],
): string {
  return src.replace(
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)/g,
    (full, bStr: string, gStr: string, offset: number) => {
      const origB = Number(bStr);
      const origG = Number(gStr);
      const key = `${origG}:${origB}`;
      let flat = assigned.get(key);
      if (flat === undefined) {
        const raw = bindGroups[origG]?.bindings[origB];
        if (raw === undefined) {
          throw new Error(`WGSLNodeBuilder binding (${origG}, ${origB}) not found in bind groups`);
        }
        let kind = classifyBinding(raw);
        if (kind === undefined) {
          throw new Error(
            `Unsupported WGSLNodeBuilder binding kind at (${origG}, ${origB}): ${raw.constructor?.name ?? 'unknown'}`,
          );
        }
        const declTail = src.slice(offset + full.length, offset + full.length + 140);
        const stmtEnd = declTail.indexOf(';');
        const declStmt = stmtEnd >= 0 ? declTail.slice(0, stmtEnd) : declTail;
        if (kind === 'sampler' && /:\s*sampler_comparison\b/.test(declStmt)) {
          kind = 'comparison-sampler';
        }
        const isDepthTexture =
          kind === 'texture' && /:\s*texture_depth(?:_multisampled)?_2d\b/.test(declStmt);
        flat = bindings.length;
        assigned.set(key, flat);
        bindings.push({
          flatBinding: flat,
          originalGroup: origG,
          originalBinding: origB,
          kind,
          ...(isDepthTexture ? { isDepthTexture: true } : {}),
          raw,
          ...(kind === 'uniforms-group' || kind === 'uniform-buffer'
            ? { bytes: makeBindingBytesView(raw) }
            : {}),
        });
      }
      return `@binding(${flat}) @group(0)`;
    },
  );
}

function flattenFragmentBindGroups(
  fragWgsl: string,
  bindGroups: readonly ThreeBindGroupLike[],
): { readonly wgsl: string; readonly bindings: readonly WgslFlatBinding[] } {
  const bindings: WgslFlatBinding[] = [];
  const assigned = new Map<string, number>();
  const rewritten = flattenWgslStageBindings(fragWgsl, bindGroups, assigned, bindings);
  return { wgsl: rewritten, bindings };
}

export function isRenderPassTriggerNode(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const r = node as Record<string, unknown>;
  return (
    r.isRTTNode === true ||
    r.isPassNode === true ||
    r.isGTAONode === true ||
    r.isSMAANode === true ||
    r.isFXAANode === true ||
    r.isBloomNode === true ||
    (r.constructor as { readonly type?: string } | undefined)?.type === 'BloomNode' ||
    (r.constructor as { readonly type?: string } | undefined)?.type === 'DenoiseNode'
  );
}

const DEFAULT_ATTR_SIGNATURE = 'normal:3|position:3|uv:2';
const compileProxyGeometryCache = new Map<string, BufferGeometry>();

/**
 * Computes a deterministic signature of a geometry's vertex/instanced attributes
 * (e.g. `color:3|normal:3|position:3|tangent:4|uv:2`) so TSL shaders compile against
 * the real mesh's attributes instead of a hardcoded dummy BoxGeometry.
 */
export function computeGeometryAttrSignature(geometry?: BufferGeometry): string {
  if (geometry === undefined) return DEFAULT_ATTR_SIGNATURE;
  const attrs = geometry.attributes;
  const names = Object.keys(attrs);
  if (names.length === 0) return DEFAULT_ATTR_SIGNATURE;
  names.sort();
  const parts: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i] as string;
    const attr = attrs[name] as
      | { readonly itemSize?: number; readonly isInstancedBufferAttribute?: boolean }
      | undefined;
    if (attr === undefined) continue;
    const size = Math.max(1, Math.min(4, attr.itemSize ?? 3));
    const suffix = attr.isInstancedBufferAttribute === true ? 'i' : '';
    parts.push(`${name}:${size}${suffix}`);
  }
  return parts.length > 0 ? parts.join('|') : DEFAULT_ATTR_SIGNATURE;
}

/**
 * Returns a cached minimal 1-vertex BufferGeometry carrying the exact attribute layout
 * matching `geometry` (or default position/normal/uv if omitted) for `WGSLNodeBuilder`.
 */
export function buildCompileProxyGeometry(geometry?: BufferGeometry): {
  readonly signature: string;
  readonly proxy: BufferGeometry;
} {
  const signature = computeGeometryAttrSignature(geometry);
  const existing = compileProxyGeometryCache.get(signature);
  if (existing !== undefined) return { signature, proxy: existing };
  const proxy = new BufferGeometry();
  const parts = signature.split('|');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    const colon = part.lastIndexOf(':');
    if (colon <= 0) continue;
    const name = part.slice(0, colon);
    const meta = part.slice(colon + 1);
    const instanced = meta.endsWith('i');
    const rawItemSize = Math.max(1, Math.min(4, Number.parseInt(meta, 10) || 3));
    const itemSize = name === 'color' ? 3 : rawItemSize;
    const buf = new Float32Array(itemSize);
    if (name === 'normal' && itemSize >= 3) buf[2] = 1;
    if (name === 'tangent' && itemSize >= 4) {
      buf[0] = 1;
      buf[3] = 1;
    }
    if (name === 'color') buf.fill(1);
    const attr = instanced
      ? new InstancedBufferAttribute(buf, itemSize)
      : new Float32BufferAttribute(buf, itemSize);
    proxy.setAttribute(name, attr);
  }
  if (proxy.attributes.position === undefined) {
    proxy.setAttribute('position', new Float32BufferAttribute(new Float32Array(3), 3));
  }
  compileProxyGeometryCache.set(signature, proxy);
  return { signature, proxy };
}

export interface WgslTopLevelDecls {
  readonly diagnostics: string[];
  readonly structs: Map<string, string>;
  readonly bindings: Map<string, string>;
  readonly privates: Map<string, string>;
  readonly functions: Map<string, string>;
  readonly others: string[];
}

function readBalancedWgslBlock(wgsl: string, startIndex: number): number {
  const n = wgsl.length;
  let i = startIndex;
  let depth = 0;
  while (i < n) {
    const ch = wgsl[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        i++;
        if (wgsl[i] === ';') i++;
        return i;
      }
    }
    i++;
  }
  return i;
}

function skipWgslWsAndComments(wgsl: string, startIndex: number): number {
  const n = wgsl.length;
  let i = startIndex;
  while (i < n) {
    if (/\s/.test(wgsl[i] as string)) {
      i++;
    } else if (wgsl[i] === '/' && wgsl[i + 1] === '/') {
      while (i < n && wgsl[i] !== '\n') i++;
    } else if (wgsl[i] === '/' && wgsl[i + 1] === '*') {
      i += 2;
      while (i < n - 1 && !(wgsl[i] === '*' && wgsl[i + 1] === '/')) i++;
      i += 2;
    } else {
      break;
    }
  }
  return i;
}

function readUntilWgslSemi(wgsl: string, startIndex: number): number {
  const n = wgsl.length;
  let i = startIndex;
  while (i < n && wgsl[i] !== ';') i++;
  return i < n ? i + 1 : i;
}

export function splitTopLevelWgslDecls(wgsl: string): WgslTopLevelDecls {
  const diagnostics: string[] = [];
  const structs = new Map<string, string>();
  const bindings = new Map<string, string>();
  const privates = new Map<string, string>();
  const functions = new Map<string, string>();
  const others: string[] = [];

  const n = wgsl.length;
  let i = 0;
  while (i < n) {
    i = skipWgslWsAndComments(wgsl, i);
    if (i >= n) break;
    const start = i;
    const tail = wgsl.slice(start);
    if (tail.startsWith('diagnostic')) {
      i = readUntilWgslSemi(wgsl, start);
      const stmt = wgsl.slice(start, i).trim();
      if (!diagnostics.includes(stmt)) diagnostics.push(stmt);
      continue;
    }
    if (tail.startsWith('struct ')) {
      const nameMatch = /^struct\s+(\w+)/.exec(tail);
      const brace = wgsl.indexOf('{', start);
      i = readBalancedWgslBlock(wgsl, brace >= 0 ? brace : start);
      const decl = wgsl.slice(start, i).trim();
      if (nameMatch?.[1]) structs.set(nameMatch[1], decl);
      else others.push(decl);
      continue;
    }
    if (tail.startsWith('@binding')) {
      i = readUntilWgslSemi(wgsl, start);
      const decl = wgsl.slice(start, i).trim();
      const keyMatch = /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)/.exec(decl);
      const key = keyMatch ? `${keyMatch[2]}:${keyMatch[1]}` : decl;
      bindings.set(key, decl);
      continue;
    }
    if (tail.startsWith('var<private>')) {
      i = readUntilWgslSemi(wgsl, start);
      const decl = wgsl.slice(start, i).trim();
      const nameMatch = /^var<private>\s+(\w+)/.exec(decl);
      if (nameMatch?.[1]) privates.set(nameMatch[1], decl);
      else others.push(decl);
      continue;
    }
    if (/^(?:@\w+(?:\([^)]*\))?\s*)*fn\s+/.test(tail)) {
      const fnNameMatch = /fn\s+(\w+)\s*\(/.exec(tail);
      const brace = wgsl.indexOf('{', start);
      i = readBalancedWgslBlock(wgsl, brace >= 0 ? brace : start);
      const decl = wgsl.slice(start, i).trim();
      if (fnNameMatch?.[1]) functions.set(fnNameMatch[1], decl);
      else others.push(decl);
      continue;
    }
    i = readUntilWgslSemi(wgsl, start);
    const stmt = wgsl.slice(start, i).trim();
    if (stmt.length > 0) others.push(stmt);
  }
  return { diagnostics, structs, bindings, privates, functions, others };
}

function renameWgslWord(code: string, from: string, to: string): string {
  return code.replace(new RegExp(`\\b${from}\\b`, 'g'), to);
}

function mergeWgslMapMissing(
  base: ReadonlyMap<string, string>,
  extra: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map(base);
  for (const [k, v] of extra) {
    if (!out.has(k)) out.set(k, v);
  }
  return out;
}

function mergeWgslArrayUnique(base: readonly string[], extra: readonly string[]): string[] {
  const out = [...base];
  for (const item of extra) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function disambiguateFragmentWgslDecls(
  vsParts: WgslTopLevelDecls,
  fsWgsl: string,
): WgslTopLevelDecls {
  let fsCode = fsWgsl;
  const fsInitial = splitTopLevelWgslDecls(fsCode);
  for (const [name, decl] of fsInitial.privates) {
    const vsDecl = vsParts.privates.get(name);
    if (vsDecl !== undefined && vsDecl !== decl) {
      fsCode = renameWgslWord(fsCode, name, `forgeax_fs_${name}`);
    }
  }
  for (const [name, decl] of fsInitial.functions) {
    if (name === 'fs_main' || name === 'vs_main') continue;
    const vsDecl = vsParts.functions.get(name);
    if (vsDecl !== undefined && vsDecl !== decl) {
      fsCode = renameWgslWord(fsCode, name, `forgeax_fs_${name}`);
    }
  }
  return fsCode === fsWgsl ? fsInitial : splitTopLevelWgslDecls(fsCode);
}

export function mergeVertexAndFragmentWgsl(vsWgsl: string, fsWgsl: string): string {
  const vsParts = splitTopLevelWgslDecls(vsWgsl);
  const fsParts = disambiguateFragmentWgslDecls(vsParts, fsWgsl);
  const diagnostics = mergeWgslArrayUnique(vsParts.diagnostics, fsParts.diagnostics);
  const structs = mergeWgslMapMissing(vsParts.structs, fsParts.structs);
  const bindings = mergeWgslMapMissing(vsParts.bindings, fsParts.bindings);
  const privates = mergeWgslMapMissing(vsParts.privates, fsParts.privates);
  const functions = mergeWgslMapMissing(vsParts.functions, fsParts.functions);
  const others = mergeWgslArrayUnique(vsParts.others, fsParts.others);
  return [
    ...diagnostics,
    ...structs.values(),
    ...bindings.values(),
    ...privates.values(),
    ...others,
    ...functions.values(),
  ].join('\n\n');
}

export interface DirectWgslNodeBuilderLike {
  scene: unknown;
  camera: unknown;
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly updateNodes: readonly unknown[];
  readonly updateBeforeNodes: readonly unknown[];
  readonly bufferAttributes?: readonly unknown[];
  build(): void;
  getBindings(): unknown;
}

const WGSL_BARE_FLOAT_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Appends a concrete WGSL `f` (`f32`) suffix to bare finite floating-point literals.
 * Avoids WGSL `AbstractFloat` operands surviving into runtime `mix`/`smoothstep` expressions
 * when naga's constant evaluator falls back to runtime lowering for unimplemented math builtins.
 */
export function toConcreteWgslFloatLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (!WGSL_BARE_FLOAT_LITERAL_RE.test(trimmed)) return raw;
  return `${trimmed}f`;
}

/**
 * Constructs Three.js r187's `WGSLNodeBuilder` with concrete `f32` suffixes on emitted `float`
 * constants (`generateConst('float', value)`), preventing naga validation errors on constant
 * `mix`/`smoothstep`/etc. TSL expressions across all direct-kernel WGSL compilation paths.
 */
export function createConcreteWgslNodeBuilder(
  object: unknown,
  renderer: unknown,
): DirectWgslNodeBuilderLike {
  const builder = new WGSLNodeBuilder(
    object as never,
    renderer as never,
  ) as unknown as DirectWgslNodeBuilderLike & {
    generateConst(type: string, value?: unknown): string;
  };
  const baseGenerateConst = builder.generateConst.bind(builder);
  builder.generateConst = (type: string, value?: unknown): string => {
    const snippet = baseGenerateConst(type, value);
    return type === 'float' && typeof snippet === 'string'
      ? toConcreteWgslFloatLiteral(snippet)
      : snippet;
  };
  return builder;
}

/**
 * Compiles a TSL fragment node into a single-module fullscreen WGSL shader using Three.js r187's
 * official `WGSLNodeBuilder`, flattening its `@group(0..1)` bindings into `@group(0)` for
 * RenderKernel's `drawFullscreen` (`layoutFamilyId: 0`).
 */
export function compileFullscreenFragmentWithWgslBuilder(
  fragmentNode: unknown,
  options: {
    readonly scene: Object3D;
    readonly camera: Camera;
    readonly msaaDepth?: boolean;
    readonly toneMapping?: ToneMapping;
    readonly toneMappingExposure?: number;
    readonly outputColorSpace?: string;
  },
): CompiledWgslFullscreenPass {
  const host = createThreeWgslBuilderHost({
    lightingEnabled: false,
    msaaDepth: options.msaaDepth ?? false,
    ...(options.toneMapping === undefined ? {} : { toneMapping: options.toneMapping }),
    ...(options.toneMappingExposure === undefined
      ? {}
      : { toneMappingExposure: options.toneMappingExposure }),
    ...(options.outputColorSpace === undefined
      ? {}
      : { outputColorSpace: options.outputColorSpace }),
  });
  const material = new MeshBasicNodeMaterial();
  if (options.outputColorSpace !== undefined) {
    // Mirror Three.js r187 RenderPipeline._updateContext(): propagate outputColorSpace/toneMapping
    // into builder context so RenderOutputNode/ColorSpaceNode honor outputColorTransform strictly
    // (SRGBColorSpace when enabled, NoColorSpace when disabled to prevent double gamma).
    (material as unknown as { contextNode: unknown }).contextNode = context({
      toneMapping:
        options.outputColorSpace === NoColorSpace
          ? NoToneMapping
          : (options.toneMapping ?? NoToneMapping),
      outputColorSpace: options.outputColorSpace,
    });
  }
  (material as unknown as { fragmentNode: unknown }).fragmentNode = fragmentNode;
  const quad = new QuadMesh(material);

  const builder = createConcreteWgslNodeBuilder(quad, host.renderer);
  builder.scene = options.scene as never;
  builder.camera = options.camera as never;
  builder.build();

  const fragRaw = builder.fragmentShader;
  if (typeof fragRaw !== 'string' || fragRaw.length === 0) {
    throw new Error('WGSLNodeBuilder produced empty fragmentShader');
  }

  const bindGroups = builder.getBindings() as unknown as readonly ThreeBindGroupLike[];
  const flattened = flattenFragmentBindGroups(fragRaw, bindGroups);
  const locParams = parseFragmentLocationParams(flattened.wgsl);
  const vsCode = buildFullscreenVertexShader(locParams);
  const fsCode = flattened.wgsl.replace(/@fragment\s+fn\s+main\s*\(/, '@fragment\nfn fs_main(');
  const wgsl = `${fsCode}\n${vsCode}`;

  const updateNodes: unknown[] = [];
  for (let i = 0; i < builder.updateNodes.length; i++) {
    const n = builder.updateNodes[i];
    if (!isRenderPassTriggerNode(n)) updateNodes.push(n);
  }
  const updateBeforeNodes = [...builder.updateBeforeNodes];

  const frame = new NodeFrame();
  frame.renderer = host.renderer as never;
  frame.scene = options.scene as never;
  frame.camera = options.camera as never;
  frame.object = quad as never;
  frame.material = material as never;

  return {
    wgsl,
    bindings: flattened.bindings,
    updateNodes,
    updateBeforeNodes,
    frame,
    quad,
    material,
    host,
  };
}

const DEPTH_VALUE_BUILTINS = new Set([
  'textureLoad',
  'textureSample',
  'textureSampleLevel',
  'textureGather',
]);

const SHADOW_COMPARE_BUILTINS = new Set([
  'textureSampleCompare',
  'textureSampleCompareLevel',
  'textureGatherCompare',
]);

const DEPTH_BUILTIN_CALL_RE =
  /(?<![\w.])(texture(?:Load|Sample(?:Level|Compare(?:Level)?)?|Gather(?:Compare)?))\s*\(/g;

export interface RestoreStandardZInWgslOptions {
  readonly depthValueVars?: ReadonlySet<string>;
  readonly shadowCompareVars?: ReadonlySet<string>;
  readonly shadowCompareSamplers?: ReadonlySet<string>;
}

/**
 * Resolves WGSL variable identifiers declared for `texture_depth(_multisampled)_2d` bindings
 * at the specified flat binding indices within `@group(groupIndex)`.
 */
export function resolveFlattenedDepthVarNames(
  wgsl: string,
  targetFlatBindings: ReadonlySet<number>,
  targetGroup = 0,
): Set<string> {
  const out = new Set<string>();
  if (targetFlatBindings.size === 0) return out;
  const declRe =
    /@(?:binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)|group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\))\s*var\s+(\w+)\s*:\s*texture_depth(?:_multisampled)?_2d\b/g;
  for (const m of wgsl.matchAll(declRe)) {
    const bindingIdx = Number(m[1] ?? m[4]);
    const groupIdx = Number(m[2] ?? m[3]);
    const varName = m[5];
    if (groupIdx === targetGroup && varName !== undefined && targetFlatBindings.has(bindingIdx)) {
      out.add(varName);
    }
  }
  return out;
}

function advancePastWgslComment(source: string, index: number): number {
  if (source[index] !== '/') return -1;
  const next = source[index + 1];
  if (next === '/') {
    const nl = source.indexOf('\n', index + 2);
    return nl < 0 ? source.length : nl + 1;
  }
  if (next === '*') {
    const end = source.indexOf('*/', index + 2);
    return end < 0 ? source.length : end + 2;
  }
  return -1;
}

function findNextWgslCommentStart(source: string, fromIndex: number): number {
  let i = fromIndex;
  while (i < source.length) {
    const slash = source.indexOf('/', i);
    if (slash < 0) return -1;
    const next = source[slash + 1];
    if (next === '/' || next === '*') return slash;
    i = slash + 1;
  }
  return -1;
}

function splitWgslCallArgs(
  source: string,
  openParenIdx: number,
): { readonly closeParenIdx: number; readonly args: string[] } | undefined {
  const args: string[] = [];
  let depth = 1;
  let argStart = openParenIdx + 1;
  let i = argStart;
  while (i < source.length) {
    const afterComment = advancePastWgslComment(source, i);
    if (afterComment >= 0) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        args.push(source.slice(argStart, i));
        return { closeParenIdx: i, args };
      }
    } else if (ch === ',' && depth === 1) {
      args.push(source.slice(argStart, i));
      argStart = i + 1;
    }
    i++;
  }
  return undefined;
}

function formatRewrittenDepthBuiltin(
  fnName: string,
  rewrittenArgs: string[],
  depthValueVars: ReadonlySet<string>,
  shadowCompareVars: ReadonlySet<string>,
  shadowCompareSamplers: ReadonlySet<string>,
): string {
  const arg0 = rewrittenArgs[0]?.trim() ?? '';
  const arg1 = rewrittenArgs[1]?.trim() ?? '';
  if (
    SHADOW_COMPARE_BUILTINS.has(fnName) &&
    rewrittenArgs.length >= 4 &&
    (shadowCompareVars.has(arg0) || shadowCompareSamplers.has(arg1))
  ) {
    rewrittenArgs[3] = ` (1.0 - (${(rewrittenArgs[3] as string).trim()}))`;
    return `${fnName}(${rewrittenArgs.join(',')})`;
  }
  const callText = `${fnName}(${rewrittenArgs.join(',')})`;
  if (DEPTH_VALUE_BUILTINS.has(fnName) && depthValueVars.has(arg0)) {
    return fnName === 'textureGather' ? `(vec4<f32>(1.0) - ${callText})` : `(1.0 - ${callText})`;
  }
  return callText;
}

function rewriteWgslDepthCalls(
  source: string,
  depthValueVars: ReadonlySet<string>,
  shadowCompareVars: ReadonlySet<string>,
  shadowCompareSamplers: ReadonlySet<string>,
): string {
  let out = '';
  let cursor = 0;
  let nextComment = findNextWgslCommentStart(source, 0);
  while (cursor < source.length) {
    DEPTH_BUILTIN_CALL_RE.lastIndex = cursor;
    const match = DEPTH_BUILTIN_CALL_RE.exec(source);
    if (match === null) {
      out += source.slice(cursor);
      break;
    }
    if (nextComment >= 0 && nextComment < match.index) {
      const commentEnd = advancePastWgslComment(source, nextComment);
      out += source.slice(cursor, commentEnd);
      cursor = commentEnd;
      nextComment = findNextWgslCommentStart(source, cursor);
      continue;
    }
    const fnName = match[1] as string;
    const openParenIdx = match.index + match[0].length - 1;
    const parsed = splitWgslCallArgs(source, openParenIdx);
    if (parsed === undefined) {
      out += source.slice(cursor);
      break;
    }
    const rewrittenArgs: string[] = [];
    for (let i = 0; i < parsed.args.length; i++) {
      rewrittenArgs.push(
        rewriteWgslDepthCalls(
          parsed.args[i] as string,
          depthValueVars,
          shadowCompareVars,
          shadowCompareSamplers,
        ),
      );
    }
    out += source.slice(cursor, match.index);
    out += formatRewrittenDepthBuiltin(
      fnName,
      rewrittenArgs,
      depthValueVars,
      shadowCompareVars,
      shadowCompareSamplers,
    );
    cursor = parsed.closeParenIdx + 1;
    if (nextComment >= 0 && nextComment < cursor) {
      nextComment = findNextWgslCommentStart(source, cursor);
    }
  }
  return out;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/**
 * Restores Standard-Z `[0, 1]` values (`1.0 - d`) when Three.js r187 `WGSLNodeBuilder` shaders
 * (`reversedDepthBuffer: false`) read Reverse-Z main scene depth or compare against Reverse-Z
 * directional shadow maps, leaving non-targeted depth textures untouched.
 */
export function restoreStandardZInWgsl(
  wgsl: string,
  options: RestoreStandardZInWgslOptions,
): string {
  const depthValueVars = options.depthValueVars ?? EMPTY_STRING_SET;
  const shadowCompareVars = options.shadowCompareVars ?? EMPTY_STRING_SET;
  const shadowCompareSamplers = options.shadowCompareSamplers ?? EMPTY_STRING_SET;
  if (
    depthValueVars.size === 0 &&
    shadowCompareVars.size === 0 &&
    shadowCompareSamplers.size === 0
  ) {
    return wgsl;
  }
  return rewriteWgslDepthCalls(wgsl, depthValueVars, shadowCompareVars, shadowCompareSamplers);
}

const SCREEN_DERIVATIVE_CALL_RE = /\b(?:dpdx|dpdy|fwidth)(?:Coarse|Fine)?\s*\(/g;
const WGSL_LET_DECL_RE = /\blet\s+([A-Za-z_]\w*)(?:\s*:\s*[^=;]+)?\s*=\s*([^;]+);/g;
const WGSL_VAR_DECL_RE = /\bvar(?:<[^>]+>)?\s+([A-Za-z_]\w*)\b/g;
const WGSL_CONST_TYPE_CONSTRUCTOR_RE =
  /\b(?:f32\b|f16\b|vec[234](?:\s*<\s*(?:f32|f16)\s*>|[fh]\b|\b))/g;
const WGSL_NUMERIC_LITERAL_RE =
  /\b\d+(?:\.\d*)?(?:[eE][+-]?\d+)?[fuih]?\b|\.\d+(?:[eE][+-]?\d+)?[fuih]?\b/g;
const WGSL_IDENT_RE = /\b[A-Za-z_]\w*\b/g;

function isPureConstantWgslExpr(expr: string, constIdents: ReadonlySet<string>): boolean {
  const trimmed = expr.trim();
  if (trimmed.length === 0 || /\.[A-Za-z_]/.test(trimmed) || /[[\]{};:?&|^~%!]/.test(trimmed)) {
    return false;
  }
  const stripped = trimmed
    .replace(WGSL_CONST_TYPE_CONSTRUCTOR_RE, ' ')
    .replace(WGSL_NUMERIC_LITERAL_RE, ' ');
  for (const m of stripped.matchAll(WGSL_IDENT_RE)) {
    if (!constIdents.has(m[0])) return false;
  }
  const leftovers = stripped.replace(WGSL_IDENT_RE, '');
  return /^[\s+\-*/,()]*$/.test(leftovers);
}

function collectConstantLetIdents(block: string): Set<string> {
  const decls: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const m of block.matchAll(WGSL_VAR_DECL_RE)) {
    ambiguous.add(m[1] as string);
  }
  for (const m of block.matchAll(WGSL_LET_DECL_RE)) {
    const name = m[1] as string;
    const rhs = m[2] as string;
    if (seen.has(name)) ambiguous.add(name);
    seen.add(name);
    decls.push([name, rhs]);
  }
  const constIdents = new Set<string>();
  for (let pass = 0; pass < 8; pass++) {
    let added = false;
    for (let i = 0; i < decls.length; i++) {
      const [name, rhs] = decls[i] as readonly [string, string];
      if (ambiguous.has(name) || constIdents.has(name)) continue;
      if (isPureConstantWgslExpr(rhs, constIdents)) {
        constIdents.add(name);
        added = true;
      }
    }
    if (!added) break;
  }
  return constIdents;
}

function findMatchingCloseParen(source: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function foldConstantDerivativesInBlock(block: string): string {
  SCREEN_DERIVATIVE_CALL_RE.lastIndex = 0;
  if (!SCREEN_DERIVATIVE_CALL_RE.test(block)) return block;
  const constIdents = collectConstantLetIdents(block);
  SCREEN_DERIVATIVE_CALL_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let changed = false;
  let match = SCREEN_DERIVATIVE_CALL_RE.exec(block);
  while (match !== null) {
    const callStart = match.index;
    const openIdx = callStart + match[0].length - 1;
    const closeIdx = findMatchingCloseParen(block, openIdx);
    if (closeIdx < 0) break;
    const arg = block.slice(openIdx + 1, closeIdx).trim();
    if (constIdents.has(arg) || isPureConstantWgslExpr(arg, constIdents)) {
      out += block.slice(cursor, callStart);
      out += `((${arg}) * 0.0f)`;
      cursor = closeIdx + 1;
      SCREEN_DERIVATIVE_CALL_RE.lastIndex = cursor;
      changed = true;
    }
    match = SCREEN_DERIVATIVE_CALL_RE.exec(block);
  }
  return changed ? out + block.slice(cursor) : block;
}

/**
 * Folds screen-space derivatives (`dpdx` / `dpdy` / `fwidth`) applied to compile-time constant
 * expressions (e.g. `let nodeConst14 = (0.0f * 0.62f); dpdx(nodeConst14)`) to `((arg) * 0.0f)`.
 * Naga's HLSL backend constant-folds such expressions into unsuffixed `ddx(0.0)` / `ddy(0.0)`,
 * which DXC rejects under DX12 with `DXIL intrinsic overload must be valid` (`dx.op.unary.f64`).
 */
export function foldConstantScreenDerivativesInWgsl(wgsl: string): string {
  SCREEN_DERIVATIVE_CALL_RE.lastIndex = 0;
  if (!SCREEN_DERIVATIVE_CALL_RE.test(wgsl)) return wgsl;
  const fnRe = /\bfn\s+[A-Za-z_]\w*\s*\(/g;
  let out = '';
  let cursor = 0;
  let matchedFn = false;
  let match = fnRe.exec(wgsl);
  while (match !== null) {
    const braceStart = wgsl.indexOf('{', match.index + match[0].length);
    if (braceStart < 0) break;
    let depth = 0;
    let braceEnd = -1;
    for (let i = braceStart; i < wgsl.length; i++) {
      const ch = wgsl.charCodeAt(i);
      if (ch === 123) depth++;
      else if (ch === 125) {
        depth--;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    if (braceEnd < 0) break;
    matchedFn = true;
    out += wgsl.slice(cursor, braceStart + 1);
    out += foldConstantDerivativesInBlock(wgsl.slice(braceStart + 1, braceEnd));
    out += '}';
    cursor = braceEnd + 1;
    fnRe.lastIndex = cursor;
    match = fnRe.exec(wgsl);
  }
  if (!matchedFn) return foldConstantDerivativesInBlock(wgsl);
  return out + wgsl.slice(cursor);
}
