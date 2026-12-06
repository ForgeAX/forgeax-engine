// GPU resource lifecycle and descriptor translation helpers for the RenderFeature -> KernelRenderGraph bridge.
// Owns persistent KernelAssetApi handles (buffers, textures, samplers, compute/graphics shaders,
// inline vertex/index buffers) and reconciles declarative RenderFeatureWorkPlan resources per frame.

import type { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelDepthStencilDesc,
  type KernelSamplerDesc,
  type KernelShaderProgramDesc,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { MaterialRenderState, ShaderSource } from '@forgeax/engine-types';
import { PARTICLE_MESH_VERTEX_BUFFER } from '../features/particle-mesh-layout';
import type { RenderFeatureResourceDeclaration, RenderFeatureWork } from '../features/plan';
import type { RenderFeatureGpuBufferUsage } from '../features/prepared-gpu-work';
import { RENDER_FEATURE_VERTEX_LAYOUTS } from '../features/prepared-graphics';
import { isRenderFeatureTextureReference } from '../features/texture-source';
import { FeatureBridgeSceneSdfManager } from './feature-bridge-scene-sdf';

const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_BUF_STORAGE = 0x0080;
const GPU_BUF_INDIRECT = 0x0100;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export const FEATURE_MATERIAL_TEXTURE_PREFIX = 'feature-material-texture/';

const BUFFER_USAGE_BITS: Readonly<Record<RenderFeatureGpuBufferUsage, number>> = {
  'map-read': GPU_BUF_MAP_READ,
  'copy-src': GPU_BUF_COPY_SRC,
  index: GPU_BUF_INDEX,
  vertex: GPU_BUF_VERTEX,
  uniform: GPU_BUF_UNIFORM,
  storage: GPU_BUF_STORAGE,
  indirect: GPU_BUF_INDIRECT,
};

const TEXTURE_USAGE_BITS: Readonly<Record<string, number>> = {
  'copy-src': GPU_TEX_COPY_SRC,
  'copy-dst': GPU_TEX_COPY_DST,
  sampled: GPU_TEX_TEXTURE_BINDING,
  'sampled-read': GPU_TEX_TEXTURE_BINDING,
  'texture-binding': GPU_TEX_TEXTURE_BINDING,
  storage: GPU_TEX_STORAGE_BINDING,
  'storage-write': GPU_TEX_STORAGE_BINDING,
  'storage-binding': GPU_TEX_STORAGE_BINDING,
  'color-attachment': GPU_TEX_RENDER_ATTACHMENT,
  'render-attachment': GPU_TEX_RENDER_ATTACHMENT,
};

export interface CompiledBufferResource {
  readonly name: string;
  readonly id: BufferId;
  readonly size: number;
  readonly usageMask: number;
  readonly allocationKey: string | undefined;
  initVersion: string | undefined;
}

export interface CompiledTextureResource {
  readonly name: string;
  readonly id: TextureId;
  readonly signature: string;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly dimension: '2d' | '3d';
  readonly materialSource?: true;
}

export interface CompiledSamplerResource {
  readonly name: string;
  readonly id: SamplerId;
  readonly signature: string;
}

export interface CompiledComputeProgram {
  readonly name: string;
  readonly sourceKey: string;
  readonly entryShaders: ReadonlyMap<string, ShaderProgramId>;
}

export interface ParsedGroup1Binding {
  readonly binding: number;
  readonly kind:
    | 'uniform'
    | 'sampler'
    | 'texture-2d'
    | 'texture-2d-array'
    | 'texture-3d'
    | 'storage';
}

export interface CompiledGraphicsProgram {
  readonly name: string;
  readonly key: string;
  readonly shaderId: ShaderProgramId;
  readonly vertexLayout: string;
  readonly usesAtmosphereBindings: boolean;
  readonly usesSceneDepthBinding: boolean;
  readonly usesViewUniform: boolean;
  readonly usesShadowCasterUniform: boolean;
  readonly group1Bindings: readonly ParsedGroup1Binding[];
}

export interface ViewAtmosphereFallbackResources {
  readonly depthArrayTex: TextureId;
  readonly compSampler: SamplerId;
  readonly float2dTex: TextureId;
  readonly white2dTex: TextureId;
  readonly white2dArrayTex: TextureId;
  readonly float3dTex: TextureId;
  readonly storageBuf: BufferId;
}

export interface CompiledInlineGeometryBuffer {
  readonly name: string;
  readonly kind: 'vertex-data' | 'index-data';
  readonly bufferId: BufferId;
  readonly byteLength: number;
  readonly offset: number;
  readonly owned: boolean;
}

export interface FeatureBridgeResourceSyncOptions {
  readonly featureIdentity: string;
  readonly defaultColorFormat: GPUTextureFormat;
  readonly resolveShaderSource?: ((identifier: string) => string | undefined) | undefined;
  readonly world?: World | undefined;
}

export function preparedGraphTextureAlias(
  resource: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'prepared-gpu-resource' }>,
  featureIdentity: string,
): string | undefined {
  const target = resource.logicalTarget;
  if (resource.resource.kind !== 'texture-view' || !isRenderFeatureTextureReference(target)) {
    return undefined;
  }
  return target.featureIdentity === featureIdentity ? target.name : undefined;
}

export function extractWgslText(source: string | ShaderSource): string {
  return typeof source === 'string' ? source : source.read();
}

export function extractWgslKey(source: string | ShaderSource): string {
  return typeof source === 'string' ? `str:${source.length}:${source}` : `src:${source.identity}`;
}

export function toUint8View(data: ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function mapBufferUsageFlags(
  usage: readonly RenderFeatureGpuBufferUsage[],
  hasWriteData: boolean,
): number {
  let mask = 0;
  for (const flag of usage) {
    mask |= BUFFER_USAGE_BITS[flag] ?? 0;
  }
  if ((mask & GPU_BUF_MAP_READ) !== 0) {
    return GPU_BUF_MAP_READ | GPU_BUF_COPY_DST;
  }
  if (hasWriteData) {
    mask |= GPU_BUF_COPY_DST;
  }
  return mask || GPU_BUF_STORAGE | GPU_BUF_COPY_DST;
}

function mapTextureUsageFlags(usage?: readonly string[]): number {
  if (usage === undefined || usage.length === 0) {
    return GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST | GPU_TEX_COPY_SRC;
  }
  let mask = 0;
  for (const flag of usage) {
    mask |= TEXTURE_USAGE_BITS[flag] ?? 0;
  }
  return mask || GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST;
}

function defineFloatVertexLayout(
  stepMode: 'vertex' | 'instance',
  formats: readonly ('float32x2' | 'float32x3' | 'float32x4')[],
  firstLocation = 0,
): GPUVertexBufferLayout {
  let offset = 0;
  const attributes = formats.map((format, idx) => {
    const attr = { shaderLocation: firstLocation + idx, offset, format };
    offset += (format === 'float32x2' ? 2 : format === 'float32x3' ? 3 : 4) * 4;
    return attr;
  });
  return { arrayStride: offset, stepMode, attributes };
}

function appendInputLanes(
  base: GPUVertexBufferLayout,
  lanes: number | undefined,
): GPUVertexBufferLayout {
  if (lanes === undefined || !Number.isInteger(lanes) || lanes < 1) return base;
  const count = Math.min(4, lanes);
  const existing = [...base.attributes];
  let maxLoc = -1;
  for (const a of existing) if (a.shaderLocation > maxLoc) maxLoc = a.shaderLocation;
  let offset = base.arrayStride;
  for (let i = 0; i < count; i += 1) {
    existing.push({ shaderLocation: maxLoc + 1 + i, offset, format: 'float32x4' });
    offset += 16;
  }
  return {
    arrayStride: offset,
    ...(base.stepMode === undefined ? {} : { stepMode: base.stepMode }),
    attributes: existing,
  };
}

export function resolveCanonicalVertexLayouts(
  layoutName: string,
  particleInputLanes?: number,
): readonly GPUVertexBufferLayout[] {
  if (layoutName === 'none' || layoutName.length === 0) return [];
  if (layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.clipPositionColor) {
    return [defineFloatVertexLayout('vertex', ['float32x2', 'float32x4'])];
  }
  if (layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.positionSizeColorInstance) {
    return [
      {
        arrayStride: 32,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32' },
          { shaderLocation: 2, offset: 16, format: 'float32x4' },
        ],
      },
    ];
  }
  if (
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInstance ||
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInputInstance
  ) {
    const base = defineFloatVertexLayout('instance', [
      'float32x3',
      'float32x2',
      'float32x2',
      'float32x4',
      'float32x4',
      'float32x4',
      'float32x4',
      'float32x4',
      'float32x4',
    ]);
    return [
      layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInputInstance
        ? appendInputLanes(base, particleInputLanes)
        : base,
    ];
  }
  if (
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentInstance ||
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentMaterialInputInstance
  ) {
    const base = defineFloatVertexLayout('instance', [
      'float32x3',
      'float32x3',
      'float32x4',
      'float32x2',
    ]);
    return [
      layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentMaterialInputInstance
        ? appendInputLanes(base, particleInputLanes)
        : base,
    ];
  }
  if (
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInstance ||
    layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInputInstance
  ) {
    const instBase = defineFloatVertexLayout(
      'instance',
      ['float32x3', 'float32x3', 'float32x3', 'float32x3', 'float32x4', 'float32x2'],
      4,
    );
    return [
      PARTICLE_MESH_VERTEX_BUFFER,
      layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInputInstance
        ? appendInputLanes(instBase, particleInputLanes)
        : instBase,
    ];
  }
  if (layoutName === RENDER_FEATURE_VERTEX_LAYOUTS.waterInfoPositionFlow) {
    return [defineFloatVertexLayout('vertex', ['float32x3', 'float32x3'])];
  }
  return [];
}

function rewriteFeatureDepthReadsToReverseZ(source: string): string {
  const decl = /var\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*texture_depth_2d\b/.exec(source);
  if (decl === null || decl[1] === undefined) return source;
  const depthVar = decl[1];
  const callRe = new RegExp(
    `\\b(textureSample|textureSampleLevel|textureLoad)\\s*\\(\\s*${depthVar}\\s*,`,
    'g',
  );
  let out = '';
  let cursor = 0;
  let match = callRe.exec(source);
  while (match !== null) {
    const start = match.index;
    const openParen = source.indexOf('(', start);
    let depth = 1;
    let i = openParen + 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) break;
    out += source.slice(cursor, start);
    out += `(1.0 - ${source.slice(start, i)})`;
    cursor = i;
    callRe.lastIndex = i;
    match = callRe.exec(source);
  }
  if (cursor === 0) return source;
  return out + source.slice(cursor);
}

function extractTopLevelWgslFunctions(code: string): ReadonlyMap<string, string> {
  const fns = new Map<string, string>();
  const re = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let match = re.exec(code);
  while (match !== null) {
    const name = match[1] ?? '';
    const openBrace = code.indexOf('{', match.index + match[0].length);
    if (openBrace < 0) break;
    let depth = 1;
    let i = openBrace + 1;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      i += 1;
    }
    fns.set(name, code.slice(openBrace, i));
    re.lastIndex = i;
    match = re.exec(code);
  }
  return fns;
}

function collectReachableWgslBody(code: string, entries: readonly string[]): string {
  const fns = extractTopLevelWgslFunctions(code);
  if (fns.size === 0) return code;
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const ep of entries) {
    if (fns.has(ep) && !visited.has(ep)) {
      visited.add(ep);
      queue.push(ep);
    }
  }
  const chunks: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    const body = fns.get(cur) ?? '';
    chunks.push(body);
    for (const candidate of fns.keys()) {
      if (!visited.has(candidate) && new RegExp(`\\b${candidate}\\s*\\(`).test(body)) {
        visited.add(candidate);
        queue.push(candidate);
      }
    }
  }
  return chunks.join('\n');
}

function classifyGroup1BindingKind(
  addrSpace: string,
  typeName: string,
): ParsedGroup1Binding['kind'] {
  if (addrSpace === 'storage') return 'storage';
  if (addrSpace === 'uniform') return 'uniform';
  if (typeName.startsWith('sampler')) return 'sampler';
  if (typeName.startsWith('texture_2d_array')) return 'texture-2d-array';
  if (typeName.startsWith('texture_3d')) return 'texture-3d';
  return 'texture-2d';
}

function parseGroup1Bindings(code: string): readonly ParsedGroup1Binding[] {
  const stripped = code.replace(/\/\/[^\n]*/g, '');
  const vsEntry = detectShaderEntryPoint(stripped, '@vertex', 'vs_main');
  const fsEntry = detectShaderEntryPoint(stripped, '@fragment', 'fs_main');
  const reachable = collectReachableWgslBody(stripped, [vsEntry, fsEntry]);
  const out: ParsedGroup1Binding[] = [];
  const seen = new Set<number>();
  const re =
    /@group\s*\(\s*1\s*\)\s*@binding\s*\(\s*(\d+)\s*\)\s*var\s*(?:<\s*([a-z_]+)[^>]*>)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  let match = re.exec(stripped);
  while (match !== null) {
    const binding = Number(match[1]);
    const varName = match[3] ?? '';
    if (
      !seen.has(binding) &&
      varName.length > 0 &&
      new RegExp(`\\b${varName}\\b`).test(reachable)
    ) {
      seen.add(binding);
      out.push({ binding, kind: classifyGroup1BindingKind(match[2] ?? '', match[4] ?? '') });
    }
    match = re.exec(stripped);
  }
  return out;
}

function detectShaderEntryPoint(
  code: string,
  stageAttr: '@vertex' | '@fragment',
  fallback: string,
): string {
  const re = new RegExp(`${stageAttr}[\\s\\S]*?fn\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(`);
  const match = re.exec(code);
  return match?.[1] ?? fallback;
}

function buildDepthStencilFromState(
  depthFormat: GPUTextureFormat | undefined,
  state: MaterialRenderState | undefined,
): KernelDepthStencilDesc | undefined {
  if (depthFormat === undefined) return undefined;
  return {
    format: depthFormat,
    depthWriteEnabled: state?.depthWriteEnabled ?? true,
    depthCompare: state?.depthCompare ?? 'less-equal',
    ...(state?.depthBias === undefined ? {} : { depthBias: state.depthBias }),
    ...(state?.depthBiasSlopeScale === undefined
      ? {}
      : { depthBiasSlopeScale: state.depthBiasSlopeScale }),
    ...(state?.depthBiasClamp === undefined ? {} : { depthBiasClamp: state.depthBiasClamp }),
  };
}

function buildGraphicsShaderDesc(
  featureIdentity: string,
  name: string,
  code: string,
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>,
  defaultColorFormat: GPUTextureFormat,
): KernelShaderProgramDesc {
  const prog = decl.program;
  const state = prog.renderState;
  const vertexLayouts = resolveCanonicalVertexLayouts(prog.vertexLayout, prog.particleInputLanes);
  const normalizedCode = rewriteFeatureDepthReadsToReverseZ(code);
  const colorFormats =
    prog.colorFormats.length > 0
      ? (prog.colorFormats as readonly GPUTextureFormat[])
      : [defaultColorFormat];
  const depthStencil = buildDepthStencilFromState(
    prog.depthFormat as GPUTextureFormat | undefined,
    state,
  );
  const topology = (prog.topology ?? 'triangle-list') as NonNullable<
    KernelShaderProgramDesc['primitiveTopology']
  >;
  return {
    code: normalizedCode,
    vertexEntryPoint: detectShaderEntryPoint(normalizedCode, '@vertex', 'vs_main'),
    fragmentEntryPoint: detectShaderEntryPoint(normalizedCode, '@fragment', 'fs_main'),
    layoutFamilyId: 0,
    ...(vertexLayouts.length > 0 ? { vertexBufferLayouts: vertexLayouts } : {}),
    colorFormats,
    ...(depthStencil === undefined ? {} : { depthStencil }),
    ...(prog.sampleCount === undefined ? {} : { sampleCount: prog.sampleCount }),
    ...(state?.blend === undefined ? {} : { blendState: state.blend }),
    ...(state?.cullMode === undefined ? {} : { cullMode: state.cullMode }),
    ...(state?.frontFace === undefined ? {} : { frontFace: state.frontFace }),
    ...(state?.alphaToCoverageEnabled === undefined
      ? {}
      : { alphaToCoverage: state.alphaToCoverageEnabled }),
    primitiveTopology: topology,
    label: `feature.${featureIdentity}.${name}`,
  };
}

function inlineGeometryBytes(
  kind: 'vertex-data' | 'index-data',
  data: ArrayBufferView | readonly number[],
  indexFormat?: 'uint16' | 'uint32',
): Uint8Array {
  if (ArrayBuffer.isView(data)) return toUint8View(data);
  if (kind === 'index-data') {
    const arr = indexFormat === 'uint32' ? new Uint32Array(data) : new Uint16Array(data);
    return toUint8View(arr);
  }
  return toUint8View(new Float32Array(data));
}

function collectResourcesByKind(workItems: readonly RenderFeatureWork[]): {
  readonly all: readonly RenderFeatureResourceDeclaration[];
  readonly names: ReadonlySet<string>;
} {
  const all: RenderFeatureResourceDeclaration[] = [];
  const names = new Set<string>();
  for (const w of workItems) {
    for (const r of w.resources) {
      all.push(r);
      names.add(r.name);
    }
  }
  return { all, names };
}

/**
 * Owns persistent `KernelAssetApi` resources across frames for a general `RenderFeature` plan.
 */
export class FeatureBridgeResourceRegistry {
  readonly buffers = new Map<string, CompiledBufferResource>();
  readonly textures = new Map<string, CompiledTextureResource>();
  readonly samplers = new Map<string, CompiledSamplerResource>();
  readonly computePrograms = new Map<string, CompiledComputeProgram>();
  readonly graphicsPrograms = new Map<string, CompiledGraphicsProgram>();
  readonly geometryBuffers = new Map<string, CompiledInlineGeometryBuffer>();
  readonly textureAliases = new Map<string, string>();
  readonly sceneSdf: FeatureBridgeSceneSdfManager;
  private viewFallback: ViewAtmosphereFallbackResources | undefined;

  constructor(private readonly assets: KernelAssetApi) {
    this.sceneSdf = new FeatureBridgeSceneSdfManager(assets);
  }

  ensureViewAtmosphereFallbacks(): ViewAtmosphereFallbackResources | undefined {
    if (this.viewFallback !== undefined) return this.viewFallback;
    const depthArr = this.assets.createTexture({
      width: 1,
      height: 1,
      arrayLayerCount: 2,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'feature.view-fallback.depth-array',
    });
    const compSmp = this.assets.createSampler({
      compare: 'less-equal',
      magFilter: 'linear',
      minFilter: 'linear',
      label: 'feature.view-fallback.comp-sampler',
    });
    const f2d = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'feature.view-fallback.2d',
      },
      new Uint8Array([0, 0, 0, 255]),
    );
    const w2d = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'feature.view-fallback.white-2d',
      },
      new Uint8Array([255, 255, 255, 255]),
    );
    const w2dArr = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        arrayLayerCount: 2,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'feature.view-fallback.white-2d-array',
      },
      new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]),
    );
    const f3d = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        arrayLayerCount: 1,
        dimension: '3d',
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'feature.view-fallback.3d',
      },
      new Uint8Array([0, 0, 0, 255]),
    );
    const sbuf = this.assets.createBuffer(
      {
        size: 16,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: 'feature.view-fallback.storage',
      },
      new Uint8Array(16),
    );
    if (!depthArr.ok || !compSmp.ok || !f2d.ok || !w2d.ok || !w2dArr.ok || !f3d.ok || !sbuf.ok) {
      return undefined;
    }
    this.viewFallback = {
      depthArrayTex: depthArr.value,
      compSampler: compSmp.value,
      float2dTex: f2d.value,
      white2dTex: w2d.value,
      white2dArrayTex: w2dArr.value,
      float3dTex: f3d.value,
      storageBuf: sbuf.value,
    };
    return this.viewFallback;
  }

  private syncSingleResource(
    r: RenderFeatureResourceDeclaration,
    opts: FeatureBridgeResourceSyncOptions,
  ): boolean {
    switch (r.kind) {
      case 'texture-alias':
        this.textureAliases.set(r.name, r.resource);
        return false;
      case 'scene-depth':
        this.textureAliases.set(r.name, 'depth');
        return false;
      case 'scene-noise':
        return this.syncSceneNoise(r.name, opts.featureIdentity);
      case 'scene-sdf':
        return this.sceneSdf.sync(r.name, r.descriptor, opts.world);
      case 'buffer':
        return this.syncBuffer(r, opts.featureIdentity);
      case 'texture':
        return this.syncTexture(r, opts.featureIdentity);
      case 'graph-texture':
        return this.syncGraphMaterialTexture(r, opts.featureIdentity);
      case 'prepared-gpu-resource': {
        const target = preparedGraphTextureAlias(r, opts.featureIdentity);
        if (target !== undefined) this.textureAliases.set(r.name, target);
        return false;
      }
      case 'sampler':
        return this.syncSampler(r, opts.featureIdentity);
      case 'compute-program':
        return this.syncComputeProgram(r, opts.featureIdentity);
      case 'graphics-program':
        return this.syncGraphicsProgram(r, opts);
      default:
        return false;
    }
  }

  sync(workItems: readonly RenderFeatureWork[], opts: FeatureBridgeResourceSyncOptions): boolean {
    let topologyChanged = false;
    const { all, names } = collectResourcesByKind(workItems);
    this.textureAliases.clear();
    for (const r of all) {
      if (this.syncSingleResource(r, opts)) topologyChanged = true;
    }
    for (const r of all) {
      if (r.kind === 'vertex-data' || r.kind === 'index-data') {
        if (this.syncGeometryBuffer(r, opts.featureIdentity)) topologyChanged = true;
      }
    }
    if (this.pruneRemoved(names)) topologyChanged = true;
    return topologyChanged;
  }

  private syncBuffer(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'buffer' }>,
    featureIdentity: string,
  ): boolean {
    const hasWrite =
      decl.data !== undefined ||
      decl.initialization !== undefined ||
      (decl.uploads !== undefined && decl.uploads.length > 0);
    const usageMask = mapBufferUsageFlags(decl.usage, hasWrite);
    const size = Math.max(4, (decl.size + 3) & ~3);
    const existing = this.buffers.get(decl.name);
    let recreated = false;
    let rec = existing;
    if (
      rec === undefined ||
      rec.size !== size ||
      rec.usageMask !== usageMask ||
      rec.allocationKey !== decl.allocationKey
    ) {
      if (rec !== undefined) this.assets.destroyBuffer(rec.id);
      const created = this.assets.createBuffer({
        size,
        usage: usageMask,
        label: `feature.${featureIdentity}.${decl.name}`,
      });
      if (!created.ok) return false;
      rec = {
        name: decl.name,
        id: created.value,
        size,
        usageMask,
        allocationKey: decl.allocationKey,
        initVersion: undefined,
      };
      this.buffers.set(decl.name, rec);
      recreated = true;
    }
    this.uploadBufferContents(rec, decl);
    return recreated;
  }

  private uploadBufferContents(
    rec: CompiledBufferResource,
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'buffer' }>,
  ): void {
    if (decl.initialization !== undefined && rec.initVersion !== decl.initialization.version) {
      const initBytes = new Uint8Array(decl.initialization.byteLength);
      if (decl.initialization.copyInto(initBytes)) {
        this.assets.writeBuffer(rec.id, 0, initBytes);
        rec.initVersion = decl.initialization.version;
      }
    }
    if (decl.data !== undefined && decl.data.byteLength > 0) {
      this.assets.writeBuffer(rec.id, 0, toUint8View(decl.data));
    }
    if (decl.uploads !== undefined) {
      for (const up of decl.uploads) {
        if (up.data.byteLength > 0) {
          this.assets.writeBuffer(rec.id, up.offset, toUint8View(up.data));
        }
      }
    }
  }

  private syncTexture(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'texture' }>,
    featureIdentity: string,
  ): boolean {
    const width = Math.max(1, decl.width);
    const height = Math.max(1, decl.height);
    const depth = Math.max(1, decl.layers ?? 1);
    const format = decl.format as GPUTextureFormat;
    const usage = mapTextureUsageFlags(decl.usage);
    return this.syncOwnedTexture(
      {
        name: decl.name,
        width,
        height,
        depth,
        format,
        dimension: '2d',
        signature: `${format}:${width}x${height}x${depth}:${usage}`,
      },
      featureIdentity,
      usage,
    );
  }

  private syncGraphMaterialTexture(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graph-texture' }>,
    featureIdentity: string,
  ): boolean {
    const { descriptor } = decl;
    const { width, height, depthOrArrayLayers: depth } = descriptor.size;
    if (
      decl.materialSource !== true ||
      descriptor.usage === undefined ||
      (descriptor.dimension ?? '2d') !== '2d' ||
      (descriptor.sampleCount ?? 1) !== 1 ||
      depth !== 1 ||
      decl.view !== undefined
    ) {
      const existing = this.textures.get(decl.name);
      if (existing?.materialSource !== true) return false;
      this.assets.destroyTexture(existing.id);
      this.textures.delete(decl.name);
      return true;
    }
    // A material bind group needs a resident view before the frame graph is encoded.
    const format = descriptor.format as GPUTextureFormat;
    const usage = descriptor.usage | GPU_TEX_TEXTURE_BINDING;
    const mips = descriptor.mipLevelCount ?? 1;
    return this.syncOwnedTexture(
      {
        name: decl.name,
        width,
        height,
        depth,
        format,
        dimension: '2d',
        signature: `material:${decl.allocationKey}:${format}:${width}x${height}:${usage}:${mips}`,
        materialSource: true,
      },
      featureIdentity,
      usage,
      mips,
    );
  }

  private syncOwnedTexture(
    texture: Omit<CompiledTextureResource, 'id'>,
    featureIdentity: string,
    usage: number,
    mipLevelCount = 1,
  ): boolean {
    const { name, width, height, depth, format } = texture;
    const existing = this.textures.get(name);
    if (existing?.signature === texture.signature) return false;
    const created = this.assets.createTexture({
      width,
      height,
      format: gpuTextureFormatToCode(format),
      usage,
      arrayLayerCount: depth,
      mipLevelCount,
      label: `feature.${featureIdentity}.${name}`,
    });
    if (!created.ok) return false;
    if (existing !== undefined) this.assets.destroyTexture(existing.id);
    this.textures.set(name, { ...texture, id: created.value });
    return true;
  }

  private syncSceneNoise(name: string, featureIdentity: string): boolean {
    const existing = this.textures.get(name);
    if (existing !== undefined && existing.signature === 'scene-noise:64x64') return false;
    if (existing !== undefined) this.assets.destroyTexture(existing.id);
    const size = 64;
    const pixels = new Uint8Array(size * size * 4);
    let state = 0x12345678;
    for (let i = 0; i < pixels.length; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pixels[i] = (state >>> 24) & 0xff;
    }
    const created = this.assets.createTexture(
      {
        width: size,
        height: size,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: `feature.${featureIdentity}.${name}`,
      },
      pixels,
    );
    if (!created.ok) return false;
    this.textures.set(name, {
      name,
      id: created.value,
      signature: 'scene-noise:64x64',
      format: 'rgba8unorm',
      width: size,
      height: size,
      depth: 1,
      dimension: '2d',
    });
    return true;
  }

  private syncSampler(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'sampler' }>,
    featureIdentity: string,
  ): boolean {
    const d = decl.descriptor as KernelSamplerDesc;
    const sig = JSON.stringify(d);
    const existing = this.samplers.get(decl.name);
    if (existing !== undefined && existing.signature === sig) return false;
    if (existing !== undefined) this.assets.destroySampler(existing.id);
    const created = this.assets.createSampler({
      ...d,
      label: `feature.${featureIdentity}.${decl.name}`,
    });
    if (!created.ok) return false;
    this.samplers.set(decl.name, { name: decl.name, id: created.value, signature: sig });
    return true;
  }

  private syncComputeProgram(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>,
    featureIdentity: string,
  ): boolean {
    const entriesKey = decl.program.entryPoints.join(',');
    const sourceKey = `${extractWgslKey(decl.program.wgsl)}#${entriesKey}`;
    const existing = this.computePrograms.get(decl.name);
    if (existing !== undefined && existing.sourceKey === sourceKey) return false;
    if (existing !== undefined) {
      for (const sid of existing.entryShaders.values()) this.assets.destroyShaderProgram(sid);
    }
    const code = extractWgslText(decl.program.wgsl);
    const entryShaders = new Map<string, ShaderProgramId>();
    for (const ep of decl.program.entryPoints) {
      const reg = this.assets.registerShaderProgram({
        code,
        computeEntryPoint: ep,
        layoutFamilyId: 0,
        label: `feature.${featureIdentity}.${decl.name}.${ep}`,
      });
      if (reg.ok) entryShaders.set(ep, reg.value);
    }
    this.computePrograms.set(decl.name, { name: decl.name, sourceKey, entryShaders });
    return true;
  }

  private syncGraphicsProgram(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>,
    opts: FeatureBridgeResourceSyncOptions,
  ): boolean {
    const resolvedCode =
      decl.program.shader.includes('@vertex') || decl.program.shader.includes('@fragment')
        ? decl.program.shader
        : opts.resolveShaderSource?.(decl.program.shader);
    if (resolvedCode === undefined) return false;
    const key = JSON.stringify({
      codeLen: resolvedCode.length,
      shader: decl.program.shader,
      layout: decl.program.vertexLayout,
      colors: decl.program.colorFormats,
      depth: decl.program.depthFormat,
      samples: decl.program.sampleCount,
      topo: decl.program.topology,
      state: decl.program.renderState,
    });
    const existing = this.graphicsPrograms.get(decl.name);
    if (existing !== undefined && existing.key === key) return false;
    if (existing !== undefined) this.assets.destroyShaderProgram(existing.shaderId);
    const reg = this.assets.registerShaderProgram(
      buildGraphicsShaderDesc(
        opts.featureIdentity,
        decl.name,
        resolvedCode,
        decl,
        opts.defaultColorFormat,
      ),
    );
    if (!reg.ok) return false;
    this.graphicsPrograms.set(decl.name, {
      name: decl.name,
      key,
      shaderId: reg.value,
      vertexLayout: decl.program.vertexLayout,
      usesAtmosphereBindings: resolvedCode.includes('atmosphereTransmittance'),
      usesSceneDepthBinding: /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*1\s*\)\s*var\b/.test(
        resolvedCode,
      ),
      usesViewUniform: /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*0\s*\)\s*var\s*<\s*uniform\s*>/.test(
        resolvedCode,
      ),
      usesShadowCasterUniform:
        /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*7\s*\)\s*var\s*<\s*uniform\s*>/.test(resolvedCode),
      group1Bindings: parseGroup1Bindings(resolvedCode),
    });
    return true;
  }

  private syncGeometryBuffer(
    decl: Extract<
      RenderFeatureResourceDeclaration,
      { readonly kind: 'vertex-data' | 'index-data' }
    >,
    featureIdentity: string,
  ): boolean {
    const existing = this.geometryBuffers.get(decl.name);
    if (decl.buffer !== undefined) {
      const targetBuf = this.buffers.get(decl.buffer);
      if (targetBuf === undefined) return false;
      if (existing?.owned) this.assets.destroyBuffer(existing.bufferId);
      const changed =
        existing === undefined ||
        existing.owned ||
        existing.bufferId !== targetBuf.id ||
        existing.offset !== (decl.offset ?? 0);
      this.geometryBuffers.set(decl.name, {
        name: decl.name,
        kind: decl.kind,
        bufferId: targetBuf.id,
        byteLength: decl.size ?? targetBuf.size,
        offset: decl.offset ?? 0,
        owned: false,
      });
      return changed;
    }
    if (decl.data === undefined) return false;
    const bytes = inlineGeometryBytes(
      decl.kind,
      decl.data,
      decl.kind === 'index-data' ? decl.format : undefined,
    );
    const alignedSize = Math.max(4, (bytes.byteLength + 3) & ~3);
    if (existing?.owned && existing.byteLength >= alignedSize) {
      if (bytes.byteLength > 0) this.assets.writeBuffer(existing.bufferId, 0, bytes);
      return false;
    }
    if (existing?.owned) this.assets.destroyBuffer(existing.bufferId);
    const usage = (decl.kind === 'index-data' ? GPU_BUF_INDEX : GPU_BUF_VERTEX) | GPU_BUF_COPY_DST;
    const created = this.assets.createBuffer(
      { size: alignedSize, usage, label: `feature.${featureIdentity}.${decl.name}` },
      bytes,
    );
    if (!created.ok) return false;
    this.geometryBuffers.set(decl.name, {
      name: decl.name,
      kind: decl.kind,
      bufferId: created.value,
      byteLength: alignedSize,
      offset: 0,
      owned: true,
    });
    return true;
  }

  private pruneRemoved(activeNames: ReadonlySet<string>): boolean {
    let changed = false;
    for (const [name, rec] of this.buffers) {
      if (!activeNames.has(name)) {
        this.assets.destroyBuffer(rec.id);
        this.buffers.delete(name);
        changed = true;
      }
    }
    for (const [name, rec] of this.textures) {
      if (!activeNames.has(name)) {
        this.assets.destroyTexture(rec.id);
        this.textures.delete(name);
        changed = true;
      }
    }
    for (const [name, rec] of this.samplers) {
      if (!activeNames.has(name)) {
        this.assets.destroySampler(rec.id);
        this.samplers.delete(name);
        changed = true;
      }
    }
    for (const [name, rec] of this.computePrograms) {
      if (!activeNames.has(name)) {
        for (const sid of rec.entryShaders.values()) this.assets.destroyShaderProgram(sid);
        this.computePrograms.delete(name);
        changed = true;
      }
    }
    for (const [name, rec] of this.graphicsPrograms) {
      if (!activeNames.has(name)) {
        this.assets.destroyShaderProgram(rec.shaderId);
        this.graphicsPrograms.delete(name);
        changed = true;
      }
    }
    for (const [name, rec] of this.geometryBuffers) {
      if (!activeNames.has(name)) {
        if (rec.owned) this.assets.destroyBuffer(rec.bufferId);
        this.geometryBuffers.delete(name);
        changed = true;
      }
    }
    if (this.sceneSdf.pruneRemoved(activeNames)) changed = true;
    return changed;
  }

  resolveComputeShader(programName: string, entryPoint: string): ShaderProgramId | undefined {
    return this.computePrograms.get(programName)?.entryShaders.get(entryPoint);
  }

  resolveAliasedName(name: string): string {
    let cur = name;
    for (let depth = 0; depth < 8; depth += 1) {
      const next = this.textureAliases.get(cur);
      if (next === undefined) break;
      cur = next;
    }
    return cur;
  }

  dispose(): void {
    for (const rec of this.buffers.values()) this.assets.destroyBuffer(rec.id);
    for (const rec of this.textures.values()) this.assets.destroyTexture(rec.id);
    for (const rec of this.samplers.values()) this.assets.destroySampler(rec.id);
    for (const rec of this.computePrograms.values()) {
      for (const sid of rec.entryShaders.values()) this.assets.destroyShaderProgram(sid);
    }
    for (const rec of this.graphicsPrograms.values())
      this.assets.destroyShaderProgram(rec.shaderId);
    for (const rec of this.geometryBuffers.values()) {
      if (rec.owned) this.assets.destroyBuffer(rec.bufferId);
    }
    if (this.viewFallback !== undefined) {
      this.assets.destroyTexture(this.viewFallback.depthArrayTex);
      this.assets.destroySampler(this.viewFallback.compSampler);
      this.assets.destroyTexture(this.viewFallback.float2dTex);
      this.assets.destroyTexture(this.viewFallback.white2dTex);
      this.assets.destroyTexture(this.viewFallback.white2dArrayTex);
      this.assets.destroyTexture(this.viewFallback.float3dTex);
      this.assets.destroyBuffer(this.viewFallback.storageBuf);
      this.viewFallback = undefined;
    }
    this.sceneSdf.dispose();
    this.buffers.clear();
    this.textures.clear();
    this.samplers.clear();
    this.computePrograms.clear();
    this.graphicsPrograms.clear();
    this.geometryBuffers.clear();
    this.textureAliases.clear();
  }
}
