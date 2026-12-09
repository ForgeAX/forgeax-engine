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
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { MaterialRenderState, ShaderSource } from '@forgeax/engine-types';
import {
  createDeformationNodesTexture,
  registerDeformationRasterShader,
} from '../deformation/texture-graph';
import { PARTICLE_MESH_VERTEX_BUFFER } from '../features/particle-mesh-layout';
import type { RenderFeatureResourceDeclaration, RenderFeatureWork } from '../features/plan';
import type { RenderFeatureGpuBufferUsage } from '../features/prepared-gpu-work';
import { RENDER_FEATURE_VERTEX_LAYOUTS } from '../features/prepared-graphics';
import { isRenderFeatureTextureReference } from '../features/texture-source';
import {
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
} from '../temporal/scene-data';
import { FeatureBridgeSceneDepthManager } from './feature-bridge-scene-depth';
import { FeatureBridgeSceneSdfManager } from './feature-bridge-scene-sdf';
import { kernelBindGroupLayout } from './kernel-bind-group-layout';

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

const FEATURE_SHADOW_REVERSE_Z_EXTRACT_WGSL = `
@group(0) @binding(0) var srcShadow: texture_depth_2d;
@group(0) @binding(1) var<uniform> params: vec4<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  return vec4<f32>(x, y, 0.5, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
  var local = pos.xy;
  let dim = params.z;
  if (params.w > 0.5 && params.w < 1.5) {
    local.x = dim - local.x;
  } else if (params.w >= 1.5) {
    local.y = dim - local.y;
  }
  let dims = vec2<i32>(textureDimensions(srcShadow));
  let texel = clamp(vec2<i32>(params.xy + floor(local)), vec2<i32>(0), dims - vec2<i32>(1));
  return 1.0 - textureLoad(srcShadow, texel, 0);
}
`;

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
  readonly borrowed?: true;
  readonly borrowedRef?: unknown;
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

export interface ParsedGroupBinding {
  readonly binding: number;
  readonly varName: string;
  readonly kind:
    | 'uniform'
    | 'sampler'
    | 'comparison-sampler'
    | 'depth-2d'
    | 'depth-2d-array'
    | 'depth-cube-array'
    | 'texture-2d'
    | 'texture-2d-array'
    | 'texture-3d'
    | 'storage';
}

export type ParsedGroup1Binding = ParsedGroupBinding;

export interface CompiledGraphicsProgram {
  readonly name: string;
  readonly key: string;
  readonly shaderId: ShaderProgramId;
  readonly vertexLayout: string;
  readonly usesAtmosphereBindings: boolean;
  readonly usesSceneDepthBinding: boolean;
  readonly sceneDepthSlot: number | undefined;
  readonly usesViewUniform: boolean;
  readonly usesShadowCasterUniform: boolean;
  readonly usesStandardMaterialStruct: boolean;
  readonly group0Bindings: readonly ParsedGroupBinding[];
  readonly group1Bindings: readonly ParsedGroup1Binding[];
}

export interface ViewAtmosphereFallbackResources {
  readonly depthArrayTex: TextureId;
  readonly depthCubeArrayTex: TextureId;
  readonly compSampler: SamplerId;
  readonly reverseZCompSampler: SamplerId;
  readonly float2dTex: TextureId;
  readonly white2dTex: TextureId;
  readonly normal2dTex: TextureId;
  readonly white2dArrayTex: TextureId;
  readonly float3dTex: TextureId;
  readonly storageBuf: BufferId;
  readonly clusterLightBuf: BufferId;
  readonly clusterGridBuf: BufferId;
  readonly clusterIndexBuf: BufferId;
  readonly dummyR8Tex: TextureId;
  readonly shadowExtractShader: ShaderProgramId;
}

export interface FeatureReverseZShadowTargets {
  readonly tileDim: number;
  readonly dirArrayTex: TextureId;
  readonly pointCubeArrayTex: TextureId;
  readonly spotArrayTex: TextureId;
  readonly dummyColorTex: TextureId;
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
  readonly retainScopes?: ReadonlySet<string> | undefined;
}

export function workScopeKey(scope: RenderFeatureWork['scope']): string {
  return scope === 'frame' ? 'frame' : `view:${scope.view}`;
}

export function scopedResourceKey(scopeKey: string, name: string): string {
  return scopeKey === 'frame' ? name : `${scopeKey}::${name}`;
}

function scopeOfResourceKey(key: string): string {
  const sep = key.indexOf('::');
  return sep > 0 ? key.slice(0, sep) : 'frame';
}

export function preparedGraphTextureAlias(
  resource: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'prepared-gpu-resource' }>,
  featureIdentity: string,
): string | undefined {
  const target = resource.logicalTarget;
  if (resource.resource.kind !== 'texture-view') {
    return undefined;
  }
  if (typeof target === 'string') {
    return target;
  }
  if (!isRenderFeatureTextureReference(target)) {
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
  _hasWriteData = false,
): number {
  let mask = 0;
  for (const flag of usage) {
    mask |= BUFFER_USAGE_BITS[flag] ?? 0;
  }
  if ((mask & GPU_BUF_MAP_READ) !== 0) {
    // KernelAssetApi.readBuffer() copies from the feature buffer into an internal MAP_READ
    // staging buffer via copyBufferToBuffer, so the feature buffer needs COPY_SRC | COPY_DST
    // (WebGPU forbids combining MAP_READ with COPY_SRC).
    return GPU_BUF_COPY_SRC | GPU_BUF_COPY_DST;
  }
  // Always retain COPY_DST so toggling per-frame uploads never recreates a persistent buffer.
  mask |= GPU_BUF_COPY_DST;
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

function detectSceneDepthSlot(code: string): number | undefined {
  const depthMatch =
    /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*(\d+)\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*texture_depth_2d\b/.exec(
      code,
    );
  if (depthMatch !== null && depthMatch[1] !== undefined) {
    return Number(depthMatch[1]);
  }
  if (/@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*1\s*\)\s*var\b/.test(code)) {
    return 1;
  }
  return undefined;
}

function detectUsesViewUniform(code: string): boolean {
  const stripped = code.replace(/\/\/[^\n]*/g, '');
  const match =
    /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*0\s*\)\s*var\s*<\s*uniform\s*>\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(
      stripped,
    );
  if (match === null || match[1] === undefined) return false;
  const vsEntry = detectShaderEntryPoint(stripped, '@vertex', 'vs_main');
  const fsEntry = detectShaderEntryPoint(stripped, '@fragment', 'fs_main');
  const reachable = collectReachableWgslBody(stripped, [vsEntry, fsEntry]);
  return new RegExp(`\\b${match[1]}\\b`).test(reachable);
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

function classifyGroupBindingKind(addrSpace: string, typeName: string): ParsedGroupBinding['kind'] {
  if (addrSpace === 'storage') return 'storage';
  if (addrSpace === 'uniform') return 'uniform';
  if (typeName === 'sampler_comparison') return 'comparison-sampler';
  if (typeName.startsWith('sampler')) return 'sampler';
  if (typeName.startsWith('texture_depth_cube_array')) return 'depth-cube-array';
  if (typeName.startsWith('texture_depth_2d_array')) return 'depth-2d-array';
  if (typeName.startsWith('texture_depth_2d')) return 'depth-2d';
  if (typeName.startsWith('texture_2d_array')) return 'texture-2d-array';
  if (typeName.startsWith('texture_3d')) return 'texture-3d';
  return 'texture-2d';
}

function parseGroupBindings(code: string, groupIndex: number): readonly ParsedGroupBinding[] {
  const stripped = code.replace(/\/\/[^\n]*/g, '');
  const vsEntry = detectShaderEntryPoint(stripped, '@vertex', 'vs_main');
  const fsEntry = detectShaderEntryPoint(stripped, '@fragment', 'fs_main');
  const reachable = collectReachableWgslBody(stripped, [vsEntry, fsEntry]);
  const out: ParsedGroupBinding[] = [];
  const seen = new Set<number>();
  const re = new RegExp(
    `@group\\s*\\(\\s*${groupIndex}\\s*\\)\\s*@binding\\s*\\(\\s*(\\d+)\\s*\\)\\s*var\\s*(?:<\\s*([a-z_]+)[^>]*>)?\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*:\\s*([A-Za-z_][A-Za-z0-9_]*)`,
    'g',
  );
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
      out.push({
        binding,
        varName,
        kind: classifyGroupBindingKind(match[2] ?? '', match[4] ?? ''),
      });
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
  isShadowDepthOnly = false,
): KernelDepthStencilDesc | undefined {
  if (depthFormat === undefined) return undefined;
  return {
    format: depthFormat,
    depthWriteEnabled: state?.depthWriteEnabled ?? true,
    depthCompare: isShadowDepthOnly
      ? (state?.depthCompare ?? 'less-equal')
      : state?.depthCompare === 'less'
        ? 'greater'
        : state?.depthCompare === 'less-equal'
          ? 'greater-equal'
          : (state?.depthCompare ?? 'greater-equal'),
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
  const hasFragment = /@fragment\b/.test(code);
  const colorFormats =
    !hasFragment && prog.colorFormats.length === 0
      ? []
      : prog.colorFormats.length > 0
        ? (prog.colorFormats as readonly GPUTextureFormat[])
        : [defaultColorFormat];
  const isShadowDepthOnly =
    !hasFragment && prog.colorFormats.length === 0 && prog.depthFormat === 'depth32float';
  const depthStencil = buildDepthStencilFromState(
    prog.depthFormat as GPUTextureFormat | undefined,
    state,
    isShadowDepthOnly,
  );
  const topology = (prog.topology ?? 'triangle-list') as NonNullable<
    KernelShaderProgramDesc['primitiveTopology']
  >;
  const fragmentEntryPoint = hasFragment
    ? detectShaderEntryPoint(code, '@fragment', 'fs_main')
    : undefined;
  return {
    code,
    vertexEntryPoint: detectShaderEntryPoint(code, '@vertex', 'vs_main'),
    ...(fragmentEntryPoint === undefined ? {} : { fragmentEntryPoint }),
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
  readonly sceneDepth: FeatureBridgeSceneDepthManager;
  private readonly assetTextures = new Map<number, TextureId>();
  private viewFallback: ViewAtmosphereFallbackResources | undefined;
  private revShadowTargets: FeatureReverseZShadowTargets | undefined;
  private deformationClothShader: ShaderProgramId | undefined;
  private deformationFleshShader: ShaderProgramId | undefined;
  private readonly deformationNodesTextures = new Map<
    string,
    { readonly id: TextureId; readonly width: number; readonly height: number }
  >();
  readonly assets: KernelAssetApi;

  constructor(assets: KernelAssetApi) {
    this.assets = assets;
    this.sceneSdf = new FeatureBridgeSceneSdfManager(assets);
    this.sceneDepth = new FeatureBridgeSceneDepthManager(assets);
  }

  ensureDeformationRasterShader(volume: boolean): ShaderProgramId | undefined {
    if (volume) {
      this.deformationFleshShader ??= registerDeformationRasterShader(this.assets, true);
      return this.deformationFleshShader;
    }
    this.deformationClothShader ??= registerDeformationRasterShader(this.assets, false);
    return this.deformationClothShader;
  }

  ensureDeformationNodesTexture(key: string, width: number, height: number): TextureId | undefined {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const existing = this.deformationNodesTextures.get(key);
    if (existing !== undefined && existing.width === w && existing.height === h) {
      return existing.id;
    }
    if (existing !== undefined) {
      this.assets.destroyTexture(existing.id);
      this.deformationNodesTextures.delete(key);
    }
    const id = createDeformationNodesTexture(this.assets, key, w, h);
    if (id === undefined) return undefined;
    this.deformationNodesTextures.set(key, { id, width: w, height: h });
    return id;
  }

  resolveBuffer(name: string, scopeKey = 'frame'): CompiledBufferResource | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.buffers.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.buffers.get(name);
  }

  resolveTexture(name: string, scopeKey = 'frame'): CompiledTextureResource | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.textures.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.textures.get(name);
  }

  resolveSampler(name: string, scopeKey = 'frame'): CompiledSamplerResource | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.samplers.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.samplers.get(name);
  }

  resolveGeometryBuffer(
    name: string,
    scopeKey = 'frame',
  ): CompiledInlineGeometryBuffer | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.geometryBuffers.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.geometryBuffers.get(name);
  }

  resolveComputeProgram(name: string, scopeKey = 'frame'): CompiledComputeProgram | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.computePrograms.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.computePrograms.get(name);
  }

  resolveGraphicsProgram(name: string, scopeKey = 'frame'): CompiledGraphicsProgram | undefined {
    if (scopeKey !== 'frame') {
      const scoped = this.graphicsPrograms.get(scopedResourceKey(scopeKey, name));
      if (scoped !== undefined) return scoped;
    }
    return this.graphicsPrograms.get(name);
  }

  resolveAssetTexture(world: World, handle: number): TextureId | undefined {
    const cached = this.assetTextures.get(handle);
    if (cached !== undefined) return cached;
    const assetsObj = world.assets as
      | {
          readonly read?: (h: number) => {
            readonly ok: boolean;
            readonly value?: {
              readonly kind?: string;
              readonly format?: GPUTextureFormat;
              readonly shape?: {
                readonly extent?: { readonly width?: number; readonly height?: number };
              };
              readonly data?: ArrayBufferView;
            };
          };
        }
      | undefined;
    const readRes = assetsObj?.read?.(handle);
    if (!readRes?.ok || readRes.value?.kind !== 'texture') return undefined;
    const tex = readRes.value;
    const width = Math.max(1, tex.shape?.extent?.width ?? 1);
    const height = Math.max(1, tex.shape?.extent?.height ?? 1);
    const format = tex.format ?? 'rgba8unorm';
    const bytes = tex.data !== undefined ? toUint8View(tex.data) : undefined;
    const created = this.assets.createTexture(
      {
        width,
        height,
        format: gpuTextureFormatToCode(format),
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: `feature.asset-texture.${handle}`,
      },
      bytes,
    );
    if (!created.ok) return undefined;
    this.assetTextures.set(handle, created.value);
    return created.value;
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
    const depthCubeArr = this.assets.createTexture({
      width: 1,
      height: 1,
      arrayLayerCount: 6,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'feature.view-fallback.depth-cube-array',
    });
    const compSmp = this.assets.createSampler({
      compare: 'less-equal',
      magFilter: 'linear',
      minFilter: 'linear',
      label: 'feature.view-fallback.comp-sampler',
    });
    const revZCompSmp = this.assets.createSampler({
      compare: 'greater',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      label: 'feature.view-fallback.revz-comp-sampler',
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
    const n2d = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'feature.view-fallback.normal-2d',
      },
      new Uint8Array([128, 128, 255, 255]),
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
    const clusterLightBuf = this.assets.createBuffer(
      {
        size: 1024 * 112,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: 'feature.view-cluster.lights',
      },
      new Uint8Array(1024 * 112),
    );
    const clusterGridBuf = this.assets.createBuffer(
      {
        size: 16,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: 'feature.view-cluster.grid',
      },
      new Uint8Array(16),
    );
    const clusterIndexBuf = this.assets.createBuffer(
      {
        size: 1024 * 4,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: 'feature.view-cluster.indices',
      },
      new Uint8Array(1024 * 4),
    );
    const dummyR8Tex = this.assets.createTexture({
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_R8_UNORM,
      usage: GPU_TEX_RENDER_ATTACHMENT,
      label: 'feature.view-fallback.dummy-r8',
    });
    const shadowExtractShader = this.assets.registerShaderProgram({
      code: FEATURE_SHADOW_REVERSE_Z_EXTRACT_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorTargets: [{ format: 'r8unorm', writeMask: 0 }],
      depthFormat: 'depth32float',
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      label: 'feature.shadow-bridge.revz-extract',
    });
    if (
      !depthArr.ok ||
      !depthCubeArr.ok ||
      !compSmp.ok ||
      !revZCompSmp.ok ||
      !f2d.ok ||
      !w2d.ok ||
      !n2d.ok ||
      !w2dArr.ok ||
      !f3d.ok ||
      !sbuf.ok ||
      !clusterLightBuf.ok ||
      !clusterGridBuf.ok ||
      !clusterIndexBuf.ok ||
      !dummyR8Tex.ok ||
      !shadowExtractShader.ok
    ) {
      return undefined;
    }
    this.viewFallback = {
      depthArrayTex: depthArr.value,
      depthCubeArrayTex: depthCubeArr.value,
      compSampler: compSmp.value,
      reverseZCompSampler: revZCompSmp.value,
      float2dTex: f2d.value,
      white2dTex: w2d.value,
      normal2dTex: n2d.value,
      white2dArrayTex: w2dArr.value,
      float3dTex: f3d.value,
      storageBuf: sbuf.value,
      clusterLightBuf: clusterLightBuf.value,
      clusterGridBuf: clusterGridBuf.value,
      clusterIndexBuf: clusterIndexBuf.value,
      dummyR8Tex: dummyR8Tex.value,
      shadowExtractShader: shadowExtractShader.value,
    };
    return this.viewFallback;
  }

  ensureReverseZShadowTargets(tileDim: number): FeatureReverseZShadowTargets | undefined {
    const dim = Math.max(1, tileDim | 0);
    if (this.revShadowTargets !== undefined && this.revShadowTargets.tileDim === dim) {
      return this.revShadowTargets;
    }
    if (this.revShadowTargets !== undefined) {
      this.assets.destroyTexture(this.revShadowTargets.dirArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.pointCubeArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.spotArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.dummyColorTex);
      this.revShadowTargets = undefined;
    }
    const usage = GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;
    const dirRes = this.assets.createTexture({
      width: dim,
      height: dim,
      arrayLayerCount: 4,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage,
      label: 'feature.shadow-bridge.dir-revz',
    });
    const ptRes = this.assets.createTexture({
      width: dim,
      height: dim,
      arrayLayerCount: 24,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage,
      label: 'feature.shadow-bridge.point-revz',
    });
    const spRes = this.assets.createTexture({
      width: dim,
      height: dim,
      arrayLayerCount: 4,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage,
      label: 'feature.shadow-bridge.spot-revz',
    });
    const dummyRes = this.assets.createTexture({
      width: dim,
      height: dim,
      format: TEXTURE_FORMAT_R8_UNORM,
      usage: GPU_TEX_RENDER_ATTACHMENT,
      label: 'feature.shadow-bridge.dummy-color',
    });
    if (!dirRes.ok || !ptRes.ok || !spRes.ok || !dummyRes.ok) {
      if (dirRes.ok) this.assets.destroyTexture(dirRes.value);
      if (ptRes.ok) this.assets.destroyTexture(ptRes.value);
      if (spRes.ok) this.assets.destroyTexture(spRes.value);
      if (dummyRes.ok) this.assets.destroyTexture(dummyRes.value);
      return undefined;
    }
    this.revShadowTargets = {
      tileDim: dim,
      dirArrayTex: dirRes.value,
      pointCubeArrayTex: ptRes.value,
      spotArrayTex: spRes.value,
      dummyColorTex: dummyRes.value,
    };
    return this.revShadowTargets;
  }

  getReverseZShadowTargets(): FeatureReverseZShadowTargets | undefined {
    return this.revShadowTargets;
  }

  writeClusterBuffers(lights: Uint8Array, grid: Uint8Array, indices: Uint8Array): void {
    const fb = this.ensureViewAtmosphereFallbacks();
    if (fb === undefined) return;
    if (lights.byteLength > 0) this.assets.writeBuffer(fb.clusterLightBuf, 0, lights);
    if (grid.byteLength > 0) this.assets.writeBuffer(fb.clusterGridBuf, 0, grid);
    if (indices.byteLength > 0) this.assets.writeBuffer(fb.clusterIndexBuf, 0, indices);
  }

  private syncSingleResource(
    r: RenderFeatureResourceDeclaration,
    scopeKey: string,
    opts: FeatureBridgeResourceSyncOptions,
  ): boolean {
    const key = scopedResourceKey(scopeKey, r.name);
    switch (r.kind) {
      case 'texture-alias':
        this.textureAliases.set(key, r.resource);
        return false;
      case 'scene-depth':
        return this.sceneDepth.sync(r.name, r.camera, opts.world);
      case 'scene-noise':
        return this.syncSceneNoise(key, opts.featureIdentity);
      case 'scene-sdf':
        return this.sceneSdf.sync(r.name, r.descriptor, opts.world);
      case 'buffer':
        return this.syncBuffer(r, key, opts.featureIdentity);
      case 'texture':
        return this.syncTexture(r, key, opts.featureIdentity);
      case 'graph-texture':
        return this.syncGraphMaterialTexture(r, key, opts.featureIdentity);
      case 'prepared-gpu-resource': {
        const target = preparedGraphTextureAlias(r, opts.featureIdentity);
        if (target !== undefined) {
          this.textureAliases.set(key, target);
          return false;
        }
        if (r.resource.kind === 'texture-view' && r.logicalTarget !== undefined) {
          const schema = (r.logicalTarget as { readonly schema?: unknown }).schema;
          if (schema === SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA) {
            this.textureAliases.set(key, 'scene-depth');
            return false;
          }
          if (schema === SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA) {
            this.textureAliases.set(key, 'gbufNormal');
            return false;
          }
        }
        return false;
      }
      case 'sampler':
        return this.syncSampler(r, key, opts.featureIdentity);
      case 'compute-program':
        return this.syncComputeProgram(r, key, opts.featureIdentity);
      case 'graphics-program':
        return this.syncGraphicsProgram(r, key, opts);
      default:
        return false;
    }
  }

  sync(workItems: readonly RenderFeatureWork[], opts: FeatureBridgeResourceSyncOptions): boolean {
    let topologyChanged = false;
    const activeScopedNames = new Set<string>();
    const activeSceneNames = new Set<string>();

    this.textureAliases.clear();
    for (const work of workItems) {
      const scopeKey = workScopeKey(work.scope);
      for (const r of work.resources) {
        activeScopedNames.add(scopedResourceKey(scopeKey, r.name));
        if (r.kind === 'scene-sdf' || r.kind === 'scene-depth') {
          activeSceneNames.add(r.name);
        }
      }
    }

    for (const work of workItems) {
      const scopeKey = workScopeKey(work.scope);
      for (const r of work.resources) {
        if (this.syncSingleResource(r, scopeKey, opts)) topologyChanged = true;
      }
    }
    for (const work of workItems) {
      const scopeKey = workScopeKey(work.scope);
      for (const r of work.resources) {
        if (r.kind === 'vertex-data' || r.kind === 'index-data') {
          if (this.syncGeometryBuffer(r, scopeKey, opts.featureIdentity)) topologyChanged = true;
        }
      }
    }
    if (this.pruneRemoved(activeScopedNames, activeSceneNames, opts.retainScopes)) {
      topologyChanged = true;
    }
    return topologyChanged;
  }

  private syncBuffer(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'buffer' }>,
    key: string,
    featureIdentity: string,
  ): boolean {
    const hasWrite =
      decl.data !== undefined ||
      decl.initialization !== undefined ||
      (decl.uploads !== undefined && decl.uploads.length > 0);
    const usageMask = mapBufferUsageFlags(decl.usage, hasWrite);
    const size = Math.max(4, (decl.size + 3) & ~3);
    const existing = this.buffers.get(key);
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
        label: `feature.${featureIdentity}.${key}`,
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
      this.buffers.set(key, rec);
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
    key: string,
    featureIdentity: string,
  ): boolean {
    const width = Math.max(1, decl.width);
    const height = Math.max(1, decl.height);
    const depth = Math.max(1, decl.layers ?? 1);
    const format = decl.format as GPUTextureFormat;
    const usage = mapTextureUsageFlags(decl.usage);
    return this.syncOwnedTexture(
      {
        name: key,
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
    key: string,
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
      const existing = this.textures.get(key);
      if (existing?.materialSource !== true) return false;
      this.assets.destroyTexture(existing.id);
      this.textures.delete(key);
      return true;
    }
    // A material bind group needs a resident view before the frame graph is encoded.
    const format = descriptor.format as GPUTextureFormat;
    const usage = descriptor.usage | GPU_TEX_TEXTURE_BINDING;
    const mips = descriptor.mipLevelCount ?? 1;
    return this.syncOwnedTexture(
      {
        name: key,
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
    key: string,
    featureIdentity: string,
  ): boolean {
    const d = decl.descriptor as KernelSamplerDesc;
    const sig = JSON.stringify(d);
    const existing = this.samplers.get(key);
    if (existing !== undefined && existing.signature === sig) return false;
    if (existing !== undefined) this.assets.destroySampler(existing.id);
    const created = this.assets.createSampler({
      ...d,
      label: `feature.${featureIdentity}.${key}`,
    });
    if (!created.ok) return false;
    this.samplers.set(key, { name: decl.name, id: created.value, signature: sig });
    return true;
  }

  private syncComputeProgram(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>,
    key: string,
    featureIdentity: string,
  ): boolean {
    const entriesKey = decl.program.entryPoints.join(',');
    const layoutKey =
      decl.program.bindings?.[0]?.entries.map((entry) => entry.binding).join(',') ?? '';
    const sourceKey = `${extractWgslKey(decl.program.wgsl)}#${entriesKey}#${layoutKey}`;
    const existing = this.computePrograms.get(key);
    if (existing !== undefined && existing.sourceKey === sourceKey) return false;
    if (existing !== undefined) {
      for (const sid of existing.entryShaders.values()) this.assets.destroyShaderProgram(sid);
    }
    const code = extractWgslText(decl.program.wgsl);
    // One declared group serves every entry point; other programs keep the implied layout.
    const bindGroupLayouts =
      decl.program.bindings?.length === 1
        ? decl.program.bindings.map((group) => kernelBindGroupLayout(group.entries, 'program'))
        : undefined;
    const entryShaders = new Map<string, ShaderProgramId>();
    for (const ep of decl.program.entryPoints) {
      const reg = this.assets.registerShaderProgram({
        code,
        computeEntryPoint: ep,
        ...(bindGroupLayouts === undefined ? {} : { bindGroupLayouts }),
        layoutFamilyId: 0,
        label: `feature.${featureIdentity}.${key}.${ep}`,
      });
      if (reg.ok) entryShaders.set(ep, reg.value);
    }
    this.computePrograms.set(key, { name: decl.name, sourceKey, entryShaders });
    return true;
  }

  private syncGraphicsProgram(
    decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>,
    key: string,
    opts: FeatureBridgeResourceSyncOptions,
  ): boolean {
    const resolvedCode =
      decl.program.shader.includes('@vertex') || decl.program.shader.includes('@fragment')
        ? decl.program.shader
        : opts.resolveShaderSource?.(decl.program.shader);
    if (resolvedCode === undefined) return false;
    const progKey = JSON.stringify({
      codeLen: resolvedCode.length,
      shader: decl.program.shader,
      layout: decl.program.vertexLayout,
      colors: decl.program.colorFormats,
      depth: decl.program.depthFormat,
      samples: decl.program.sampleCount,
      topo: decl.program.topology,
      state: decl.program.renderState,
    });
    const existing = this.graphicsPrograms.get(key);
    if (existing !== undefined && existing.key === progKey) return false;
    if (existing !== undefined) this.assets.destroyShaderProgram(existing.shaderId);
    const reg = this.assets.registerShaderProgram(
      buildGraphicsShaderDesc(
        opts.featureIdentity,
        key,
        resolvedCode,
        decl,
        opts.defaultColorFormat,
      ),
    );
    if (!reg.ok) return false;
    const sceneDepthSlot = detectSceneDepthSlot(resolvedCode);
    const group0Bindings = parseGroupBindings(resolvedCode, 0);
    const group1Bindings = parseGroupBindings(resolvedCode, 1);
    this.graphicsPrograms.set(key, {
      name: decl.name,
      key: progKey,
      shaderId: reg.value,
      vertexLayout: decl.program.vertexLayout,
      usesAtmosphereBindings:
        resolvedCode.includes('atmosphereTransmittance') ||
        group0Bindings.some(
          (entry) => entry.binding !== 0 && entry.binding !== 7 && entry.binding !== sceneDepthSlot,
        ),
      usesSceneDepthBinding: sceneDepthSlot !== undefined,
      sceneDepthSlot,
      usesViewUniform: detectUsesViewUniform(resolvedCode),
      usesShadowCasterUniform: group0Bindings.some(
        (entry) => entry.binding === 7 && entry.kind === 'uniform',
      ),
      usesStandardMaterialStruct: resolvedCode.includes('baseColorTextureCoordinatesTransform'),
      group0Bindings,
      group1Bindings,
    });
    return true;
  }

  private syncGeometryBuffer(
    decl: Extract<
      RenderFeatureResourceDeclaration,
      { readonly kind: 'vertex-data' | 'index-data' }
    >,
    scopeKey: string,
    featureIdentity: string,
  ): boolean {
    const key = scopedResourceKey(scopeKey, decl.name);
    const existing = this.geometryBuffers.get(key);
    if (decl.buffer !== undefined) {
      const targetBuf = this.resolveBuffer(decl.buffer, scopeKey);
      if (targetBuf === undefined) return false;
      if (existing?.owned) this.assets.destroyBuffer(existing.bufferId);
      const changed =
        existing === undefined ||
        existing.owned ||
        existing.bufferId !== targetBuf.id ||
        existing.offset !== (decl.offset ?? 0);
      this.geometryBuffers.set(key, {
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
      { size: alignedSize, usage, label: `feature.${featureIdentity}.${key}` },
      bytes,
    );
    if (!created.ok) return false;
    this.geometryBuffers.set(key, {
      name: decl.name,
      kind: decl.kind,
      bufferId: created.value,
      byteLength: alignedSize,
      offset: 0,
      owned: true,
    });
    return true;
  }

  private pruneRemoved(
    activeScopedNames: ReadonlySet<string>,
    activeSceneNames: ReadonlySet<string>,
    retainScopes?: ReadonlySet<string>,
  ): boolean {
    let changed = false;
    const isRetained = (key: string): boolean =>
      activeScopedNames.has(key) ||
      (retainScopes !== undefined && retainScopes.has(scopeOfResourceKey(key)));
    for (const [key, rec] of this.buffers) {
      if (!isRetained(key)) {
        if (rec.borrowed !== true) {
          this.assets.destroyBuffer(rec.id);
        }
        this.buffers.delete(key);
        changed = true;
      }
    }
    for (const [key, rec] of this.textures) {
      if (!isRetained(key)) {
        this.assets.destroyTexture(rec.id);
        this.textures.delete(key);
        changed = true;
      }
    }
    for (const [key, rec] of this.samplers) {
      if (!isRetained(key)) {
        this.assets.destroySampler(rec.id);
        this.samplers.delete(key);
        changed = true;
      }
    }
    for (const [key, rec] of this.computePrograms) {
      if (!isRetained(key)) {
        for (const sid of rec.entryShaders.values()) this.assets.destroyShaderProgram(sid);
        this.computePrograms.delete(key);
        changed = true;
      }
    }
    for (const [key, rec] of this.graphicsPrograms) {
      if (!isRetained(key)) {
        this.assets.destroyShaderProgram(rec.shaderId);
        this.graphicsPrograms.delete(key);
        changed = true;
      }
    }
    if (this.sceneSdf.pruneRemoved(activeSceneNames)) changed = true;
    if (this.sceneDepth.pruneRemoved(activeSceneNames)) changed = true;
    for (const [key, rec] of this.geometryBuffers) {
      if (!isRetained(key)) {
        if (rec.owned) this.assets.destroyBuffer(rec.bufferId);
        this.geometryBuffers.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  resolveComputeShader(
    programName: string,
    entryPoint: string,
    scopeKey = 'frame',
  ): ShaderProgramId | undefined {
    return this.resolveComputeProgram(programName, scopeKey)?.entryShaders.get(entryPoint);
  }

  resolveAliasedName(name: string, scopeKey = 'frame'): string {
    let cur = name;
    for (let depth = 0; depth < 8; depth += 1) {
      const next =
        (scopeKey !== 'frame'
          ? this.textureAliases.get(scopedResourceKey(scopeKey, cur))
          : undefined) ?? this.textureAliases.get(cur);
      if (next === undefined) break;
      cur = next;
    }
    return cur;
  }

  dispose(): void {
    for (const rec of this.buffers.values()) {
      if (rec.borrowed !== true) {
        this.assets.destroyBuffer(rec.id);
      }
    }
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
      this.assets.destroyTexture(this.viewFallback.depthCubeArrayTex);
      this.assets.destroySampler(this.viewFallback.compSampler);
      this.assets.destroySampler(this.viewFallback.reverseZCompSampler);
      this.assets.destroyTexture(this.viewFallback.float2dTex);
      this.assets.destroyTexture(this.viewFallback.white2dTex);
      this.assets.destroyTexture(this.viewFallback.normal2dTex);
      this.assets.destroyTexture(this.viewFallback.white2dArrayTex);
      this.assets.destroyTexture(this.viewFallback.float3dTex);
      this.assets.destroyBuffer(this.viewFallback.storageBuf);
      this.assets.destroyBuffer(this.viewFallback.clusterLightBuf);
      this.assets.destroyBuffer(this.viewFallback.clusterGridBuf);
      this.assets.destroyBuffer(this.viewFallback.clusterIndexBuf);
      this.assets.destroyTexture(this.viewFallback.dummyR8Tex);
      this.assets.destroyShaderProgram(this.viewFallback.shadowExtractShader);
      this.viewFallback = undefined;
    }
    if (this.revShadowTargets !== undefined) {
      this.assets.destroyTexture(this.revShadowTargets.dirArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.pointCubeArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.spotArrayTex);
      this.assets.destroyTexture(this.revShadowTargets.dummyColorTex);
      this.revShadowTargets = undefined;
    }
    for (const texId of this.assetTextures.values()) this.assets.destroyTexture(texId);
    this.assetTextures.clear();
    if (this.deformationClothShader !== undefined) {
      this.assets.destroyShaderProgram(this.deformationClothShader);
      this.deformationClothShader = undefined;
    }
    if (this.deformationFleshShader !== undefined) {
      this.assets.destroyShaderProgram(this.deformationFleshShader);
      this.deformationFleshShader = undefined;
    }
    for (const rec of this.deformationNodesTextures.values()) {
      this.assets.destroyTexture(rec.id);
    }
    this.deformationNodesTextures.clear();
    this.sceneSdf.dispose();
    this.sceneDepth.dispose();
    this.buffers.clear();
    this.textures.clear();
    this.samplers.clear();
    this.computePrograms.clear();
    this.graphicsPrograms.clear();
    this.geometryBuffers.clear();
    this.textureAliases.clear();
  }
}
