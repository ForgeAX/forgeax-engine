import { time as tslTimeNode } from 'three/src/Three.TSL.js';
// Compiles Three.js r187 TSL materials (NodeMaterial subclasses AND standard materials with
// authored TSL roots) into 4-BGL WGSL shaders for RenderKernel's `KernelStandardSceneRenderer`
// using Three.js's official `WGSLNodeBuilder` as the single TSL -> WGSL authority.

import {
  buildForwardDepthPrepassCustomWgsl,
  buildForwardScreenShadowReceiverWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  type Kernel4BglCustomVarying,
  type KernelCustomMaterialLayoutEntry,
} from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import {
  type BufferGeometry,
  type Material,
  Mesh,
  type Object3D,
  type PerspectiveCamera,
  type Scene,
  type Texture,
} from 'three/src/Three.Core.js';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import {
  type CompiledCustomLightingModel,
  compileCustomLightingModel,
} from './direct-node-surface-lighting';
import { compileFlatUniformPlan } from './direct-node-surface-packer';
import {
  type AuthoredSlotMap,
  applyReceivedShadowWgslHook,
  buildActiveFloatRanges,
  buildAuthoredSlotLayout,
  buildCastShadowSlotWgsl,
  buildFsSpecularOverrideWgsl,
  buildFsSurfaceAssignments,
  buildNodeSlotFinishLightingWgsl,
  buildNodeSlotIndirectLightingWgsl,
  collectModelScopeMap,
  collectObjectReferenceMap,
  copyBaseMaterialProps,
  DIRECT_SURFACE_ROOTS,
  detectCustomMaterialHooks,
  emitObjectRefRead,
  FORGEAX_IRIDESCENCE_HELPER_WGSL,
  getFallbackSceneAndCamera,
  isModelTransformNode,
  snapshotSurfaceRoots,
  uniformItemFloatCount,
} from './direct-node-surface-slots';
import {
  buildTslTemplateWalk,
  cacheCompiledTslPlan,
  clearDirectNodeSurfaceTemplateCache,
  getDirectNodeSurfaceTemplateCacheStats,
  recordTslTemplateMiss,
  tryInstantiateCachedTslPlan,
} from './direct-node-surface-template';
import {
  type DirectTslTemplateStore,
  flushDirectTslTemplateDiskCache,
  getDirectTslDiskCacheStats,
  setDirectTslTemplateStore,
} from './direct-tsl-disk-cache';
import {
  buildCompileProxyGeometry,
  computeGeometryAttrSignature,
  createConcreteWgslNodeBuilder,
  createThreeWgslBuilderHost,
  foldConstantScreenDerivativesInWgsl,
  restoreStandardZInWgsl,
  splitTopLevelWgslDecls,
  type ThreeBindGroupLike,
  type ThreeBindingLike,
  type ThreeStorageAttributeLike,
  type ThreeWgslBuilderHost,
} from './direct-tsl-wgsl-host';

const DIRECT_TSL_CMP_SAMPLERS: ReadonlySet<string> = new Set(['s_tsl_cmp']);

export type DirectTextureSlotIndex = number;

export const SLOT_TEXTURE_IDENTS = [
  't_albedo',
  't_normal',
  't_metallic_roughness',
  't_emissive',
  't_occlusion',
] as const;

function wgslIdentForSlot(slot: number): string {
  return slot < 5 ? (SLOT_TEXTURE_IDENTS[slot] as string) : `t_tsl_${slot}`;
}

const STANDARD_SLOT_BINDINGS = [1, 3, 4, 5, 6] as const;
const MAX_CUSTOM_TEXTURE_SLOTS = 14;

const ALLOWED_VERTEX_ATTRS = new Set(['position', 'normal', 'uv', 'tangent', 'color']);
const MAX_EXTRA_VEC4 = 1024;
const COMPS = ['x', 'y', 'z', 'w'] as const;

export interface DirectReflectorBaseLike {
  readonly textureNode: { readonly value?: unknown };
  readonly target: Object3D;
  updateBefore(frame: unknown): unknown;
}

export interface DirectMaterialRefBinding {
  readonly properties: readonly string[];
  readonly explicitMaterial?: Material | undefined;
}

export interface DirectNodeSurfaceTextureBinding {
  readonly name: string;
  readonly slot: number;
  readonly group1Binding: number;
  readonly wgslType:
    | 'texture_2d<f32>'
    | 'texture_cube<f32>'
    | 'texture_2d_array<f32>'
    | 'texture_depth_2d';
  readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  readonly texture?: Texture | undefined;
  readonly textureNode?: { readonly value?: unknown } | undefined;
  readonly materialRef?: DirectMaterialRefBinding | undefined;
  readonly reflectorBase?: DirectReflectorBaseLike | undefined;
  readonly viewportKind?: 'depth' | 'color' | undefined;
}

export interface DirectNodeSurfaceStorageBinding {
  readonly name: string;
  readonly group1Binding: number;
  readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  readonly attribute: ThreeStorageAttributeLike;
}

export interface DirectCustomAttrSlot {
  readonly name: string;
  readonly wgslType: string;
  readonly inlineAttribute?: unknown;
}

export interface DirectCustomAttrBinding {
  readonly group1Binding: number;
  readonly slots: readonly DirectCustomAttrSlot[];
}

export interface MaterialUniformSource {
  readonly kind: 'uniforms-group' | 'uniform-buffer';
  readonly raw: ThreeBindingLike;
  readonly baseFloatOffset: number;
  readonly floatLength: number;
  /** Optional `[start, end, ...]` float sub-ranges excluding kernel-provided fields like `cameraPosition`. */
  readonly activeFloatRanges?: readonly number[] | undefined;
  readonly liveExtraItems?: readonly ThreeUniformItemLike[] | undefined;
  cachedBuf?: ArrayBufferView | undefined;
  cachedF32?: Float32Array | undefined;
}

export type FlatUniformValueKind =
  | 'float'
  | 'int'
  | 'uint'
  | 'vec2'
  | 'ivec2'
  | 'uvec2'
  | 'vec3'
  | 'ivec3'
  | 'uvec3'
  | 'color'
  | 'vec4'
  | 'ivec4'
  | 'uvec4'
  | 'mat3'
  | 'mat4';

export type FlatCameraMatrixProp = 'matrixWorldInverse' | 'projectionMatrix' | 'matrixWorld';

export type FlatUniformSource =
  | { readonly kind: 'uniform-node'; readonly node: { readonly value?: unknown } }
  | { readonly kind: 'frame-time' }
  | { readonly kind: 'camera-matrix'; readonly prop: FlatCameraMatrixProp }
  | { readonly kind: 'texture-matrix'; readonly binding: DirectNodeSurfaceTextureBinding }
  | { readonly kind: 'texture-flipy'; readonly binding: DirectNodeSurfaceTextureBinding }
  | {
      readonly kind: 'material-ref';
      readonly prop0: string;
      readonly properties: readonly string[];
      readonly explicitMaterial?: Material | undefined;
    }
  | {
      readonly kind: 'object-ref';
      readonly target: object;
      readonly prop0: string;
      readonly properties: readonly string[];
    };

export interface FlatUniformReader {
  readonly dstOffset: number;
  readonly endOffset: number;
  readonly valueKind: FlatUniformValueKind;
  readonly source: FlatUniformSource;
}

export interface UniqueFlatUniformNode {
  readonly node: { readonly value?: unknown };
  readonly valueKind: FlatUniformValueKind;
}

export interface TrackedUniformNode {
  readonly node: { readonly value?: unknown };
  readonly valueKind: FlatUniformValueKind;
  readonly snapshot: Float32Array;
  lastPolledEpoch: number;
  lastChangedEpoch: number;
}

export const FLAT_DYN_UNIFORM_NODE = 1;
export const FLAT_DYN_FRAME_TIME = 2;
export const FLAT_DYN_CAMERA_MATRIX = 4;
export const FLAT_DYN_OBJECT_REF = 8;
export const FLAT_DYN_UPDATE_NODES = 16;
export const FLAT_DYN_AUX_READERS = 32;
export const FLAT_DYN_AUX_TEX_ONLY = 64;

export interface FlatUniformPlan {
  readonly updateNodes: readonly unknown[];
  readonly readers: readonly FlatUniformReader[];
  readonly readerOps?: Uint8Array | undefined;
  readonly dynamicReaders?: readonly FlatUniformReader[] | undefined;
  readonly dynamicReaderOps?: Uint8Array | undefined;
  readonly auxReaders?: readonly FlatUniformReader[] | undefined;
  readonly auxReaderOps?: Uint8Array | undefined;
  readonly uniqueUniformNodes?: readonly UniqueFlatUniformNode[] | undefined;
  readonly dynamicKindMask?: number | undefined;
}

export interface DirectNodeSurfaceSamplerBinding {
  readonly group1Binding: number;
  readonly texSlot: number;
  readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
}

export interface DirectNodeSurfacePlan {
  readonly shaderKey: string;
  readonly attrSignature: string;
  readonly wgsl: string;
  readonly shadowShaderKey?: string | undefined;
  readonly shadowWgsl?: string | undefined;
  readonly shadowHasFragment?: boolean | undefined;
  readonly gbufferShaderKey?: string | undefined;
  readonly gbufferWgsl?: string | undefined;
  readonly deferredGbufferShaderKey?: string | undefined;
  readonly deferredGbufferWgsl?: string | undefined;
  readonly screenShadowShaderKey?: string | undefined;
  readonly screenShadowWgsl?: string | undefined;
  readonly depthPrepassShaderKey?: string | undefined;
  readonly depthPrepassWgsl?: string | undefined;
  readonly forwardOnlyInDeferred?: boolean | undefined;
  readonly hasNodeTransmission?: boolean | undefined;
  readonly extraVec4Count: number;
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly textureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly maxTextureSlot: number;
  readonly primarySamplerSlot?: number | undefined;
  readonly extraSamplerBindings?: readonly DirectNodeSurfaceSamplerBinding[] | undefined;
  readonly storageBindings: readonly DirectNodeSurfaceStorageBinding[];
  readonly customInstAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly reflectors: readonly DirectReflectorBaseLike[];
  readonly usesViewportDepth?: boolean | undefined;
  readonly usesViewportColor?: boolean | undefined;
  readonly lightsOverrideExtraSlot?: number | undefined;
  readonly objectRefProp?: string | undefined;
  readonly usesFrameTime: boolean;
  readonly usesCamera: boolean;
  readonly rootsSnapshot: readonly unknown[];
  readonly host: ThreeWgslBuilderHost;
  readonly frame: NodeFrame;
  readonly updateNodes: readonly unknown[];
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly flatUniformPlan?: FlatUniformPlan | undefined;
}

interface ThreeUniformNodeLike {
  readonly isModelNode?: boolean;
  readonly isCameraNode?: boolean;
  readonly property?: string;
  readonly uniformType?: string;
  readonly object?: unknown;
  readonly node?: unknown;
  readonly scope?: string;
  readonly name?: string;
}

export interface ThreeUniformItemLike {
  readonly name: string;
  readonly offset: number;
  readonly node?: ThreeUniformNodeLike;
  readonly nodeUniform?: { readonly node?: ThreeUniformNodeLike };
  getType(): string;
}

function getReflectorBase(node: unknown): DirectReflectorBaseLike | undefined {
  if (node === null || node === undefined || typeof node !== 'object') return undefined;
  const base = (node as { readonly _reflectorBaseNode?: unknown })._reflectorBaseNode;
  if (
    base !== null &&
    typeof base === 'object' &&
    typeof (base as { updateBefore?: unknown }).updateBefore === 'function' &&
    (base as { textureNode?: unknown }).textureNode != null &&
    (base as { target?: unknown }).target != null
  ) {
    return base as DirectReflectorBaseLike;
  }
  return undefined;
}

export function hasAuthoredSurfaceNodes(material: Material): boolean {
  const rec = material as unknown as Record<string, unknown>;
  for (let i = 0; i < DIRECT_SURFACE_ROOTS.length; i++) {
    if (rec[DIRECT_SURFACE_ROOTS[i] as string] != null) return true;
  }
  const hooks = detectCustomMaterialHooks(material);
  return hooks.hasCustomSpecular || hooks.hasCustomVariants || hooks.hasCustomLightingModel;
}

export function surfaceRootsMatchSnapshot(
  material: Material,
  snapshot: readonly unknown[],
): boolean {
  if (snapshot.length !== DIRECT_SURFACE_ROOTS.length + 3) return false;
  const rec = material as unknown as Record<string, unknown>;
  for (let i = 0; i < DIRECT_SURFACE_ROOTS.length; i++) {
    if (rec[DIRECT_SURFACE_ROOTS[i] as string] !== snapshot[i]) return false;
  }
  const offset = DIRECT_SURFACE_ROOTS.length;
  return (
    (rec.transparent === true) === snapshot[offset] &&
    Number(rec.alphaTest ?? 0) > 0 === snapshot[offset + 1] &&
    (rec.alphaHash === true) === snapshot[offset + 2]
  );
}

function hashString(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

function emitScalarOrVecUniformRead(t: string, slot: number, lane: number): string | undefined {
  const c = COMPS[lane] as string;
  const pair = lane === 0 ? 'xy' : 'zw';
  if (t === 'float') return `u_mat.extra[${slot}].${c}`;
  if (t === 'int') return `bitcast<i32>(u_mat.extra[${slot}].${c})`;
  if (t === 'uint') return `bitcast<u32>(u_mat.extra[${slot}].${c})`;
  if (t === 'bool') return `(u_mat.extra[${slot}].${c} != 0.0)`;
  if (t === 'vec2') return `u_mat.extra[${slot}].${pair}`;
  if (t === 'ivec2') return `bitcast<vec2<i32>>(u_mat.extra[${slot}].${pair})`;
  if (t === 'uvec2') return `bitcast<vec2<u32>>(u_mat.extra[${slot}].${pair})`;
  if (t === 'vec3' || t === 'color') return `u_mat.extra[${slot}].xyz`;
  if (t === 'ivec3') return `bitcast<vec3<i32>>(u_mat.extra[${slot}].xyz)`;
  if (t === 'uvec3') return `bitcast<vec3<u32>>(u_mat.extra[${slot}].xyz)`;
  if (t === 'vec4') return `u_mat.extra[${slot}]`;
  if (t === 'ivec4') return `bitcast<vec4<i32>>(u_mat.extra[${slot}])`;
  if (t === 'uvec4') return `bitcast<vec4<u32>>(u_mat.extra[${slot}])`;
  return undefined;
}

function emitUniformItemRead(baseVec4: number, item: ThreeUniformItemLike): string {
  const slot = baseVec4 + (item.offset >>> 2);
  const lane = item.offset & 3;
  const t = item.getType();
  const simple = emitScalarOrVecUniformRead(t, slot, lane);
  if (simple !== undefined) return simple;
  if (t === 'mat2') return `mat2x2<f32>(u_mat.extra[${slot}].xy, u_mat.extra[${slot + 1}].xy)`;
  if (t === 'mat3') {
    return `mat3x3<f32>(u_mat.extra[${slot}].xyz, u_mat.extra[${slot + 1}].xyz, u_mat.extra[${slot + 2}].xyz)`;
  }
  if (t === 'mat4') {
    return `mat4x4<f32>(u_mat.extra[${slot}], u_mat.extra[${slot + 1}], u_mat.extra[${slot + 2}], u_mat.extra[${slot + 3}])`;
  }
  throw new Error(`Unsupported WGSLNodeBuilder uniform type in 4-BGL surface: ${t}`);
}

interface ExtractedDeclarations {
  readonly structs: Map<string, string>;
  readonly privVars: Map<string, string>;
  readonly helperFns: Map<string, string>;
  readonly uniformBufferDecls: Map<
    string,
    { readonly structName: string; readonly elemType: string; readonly count: number }
  >;
  readonly hasDerivativeDiag: boolean;
}

function collectStructsFromWgsl(wgsl: string, out: Map<string, string>): void {
  const re = /struct\s+(\w+)\s*\{([\s\S]*?)\};/g;
  for (const m of wgsl.matchAll(re)) {
    const name = m[1] as string;
    if (name === 'VaryingsStruct') continue;
    if (name === 'OutputType' || name === 'OutputStruct') {
      const cleaned = (m[2] ?? '').replace(/,\s*$/, '');
      out.set('ForgeaxTslOut', `struct ForgeaxTslOut {\n${cleaned}\n};`);
      continue;
    }
    if (!out.has(name)) {
      out.set(name, m[0]);
    }
  }
}

function collectPrivateVarsFromWgsl(wgsl: string, out: Map<string, string>): void {
  const re = /^\s*var<private>\s+(\w+)\s*:\s*([^;]+);/gm;
  for (const m of wgsl.matchAll(re)) {
    const name = m[1] as string;
    const type = (m[2] ?? '').trim();
    if (name === 'varyings' || name === 'output') continue;
    if (!out.has(name)) {
      out.set(name, `var<private> ${name} : ${type};`);
    }
  }
}

function collectHelperFunctions(wgsl: string, out: Map<string, string>): void {
  const decls = splitTopLevelWgslDecls(wgsl);
  for (const [fnName, body] of decls.functions) {
    if (fnName === 'main' || fnName === 'vs_main' || fnName === 'fs_main') continue;
    if (!out.has(fnName)) {
      out.set(fnName, body);
    }
  }
}

function collectUniformBufferArrays(
  wgsl: string,
  out: Map<
    string,
    { readonly structName: string; readonly elemType: string; readonly count: number }
  >,
): void {
  const re =
    /struct\s+(\w+Struct)\s*\{\s*value\s*:\s*array<\s*([^,>]+?)\s*,\s*(\d+)\s*>\s*\};\s*@binding\(\s*\d+\s*\)\s*@group\(\s*\d+\s*\)\s*var<uniform>\s+(\w+)\s*:\s*\1\s*;/g;
  for (const m of wgsl.matchAll(re)) {
    const structName = m[1] as string;
    const elemType = (m[2] ?? '').trim();
    const count = Number(m[3]);
    const varName = m[4] as string;
    if (!out.has(varName)) {
      out.set(varName, { structName, elemType, count });
    }
  }
}

export function extractDeclarations(vsWgsl: string, fsWgsl: string): ExtractedDeclarations {
  const structs = new Map<string, string>();
  const privVars = new Map<string, string>();
  const helperFns = new Map<string, string>();
  const uniformBufferDecls = new Map<
    string,
    { readonly structName: string; readonly elemType: string; readonly count: number }
  >();
  collectStructsFromWgsl(vsWgsl, structs);
  collectStructsFromWgsl(fsWgsl, structs);
  collectPrivateVarsFromWgsl(vsWgsl, privVars);
  collectPrivateVarsFromWgsl(fsWgsl, privVars);
  collectHelperFunctions(vsWgsl, helperFns);
  collectHelperFunctions(fsWgsl, helperFns);
  collectUniformBufferArrays(vsWgsl, uniformBufferDecls);
  collectUniformBufferArrays(fsWgsl, uniformBufferDecls);
  return {
    structs,
    privVars,
    helperFns,
    uniformBufferDecls,
    hasDerivativeDiag:
      fsWgsl.includes('diagnostic( off, derivative_uniformity )') ||
      vsWgsl.includes('diagnostic( off, derivative_uniformity )'),
  };
}

type StageVis = 'vertex' | 'fragment' | 'vertex-fragment';
type SupportedTexWgslType =
  | 'texture_2d<f32>'
  | 'texture_cube<f32>'
  | 'texture_2d_array<f32>'
  | 'texture_depth_2d';

function mergeVisibility(a: StageVis, b: StageVis): StageVis {
  if (a === b) return a;
  return 'vertex-fragment';
}

function texWgslTypeToLayoutKind(t: SupportedTexWgslType): KernelCustomMaterialLayoutEntry['kind'] {
  if (t === 'texture_cube<f32>') return 'texture-cube';
  if (t === 'texture_2d_array<f32>') return 'texture-2d-array';
  if (t === 'texture_depth_2d') return 'texture-depth-2d';
  return 'texture-2d';
}

interface MutableTexSlot {
  readonly slot: number;
  readonly group1Binding: number;
  readonly ident: string;
  readonly wgslType: SupportedTexWgslType;
  visibility: StageVis;
  readonly names: string[];
  readonly rawTextureNodes: object[];
  readonly texture?: Texture | undefined;
  readonly textureNode?: { readonly value?: unknown } | undefined;
  readonly materialRef?: DirectMaterialRefBinding | undefined;
  readonly reflectorBase?: DirectReflectorBaseLike | undefined;
  readonly viewportKind?: 'depth' | 'color' | undefined;
}

interface MutableStorageSlot {
  readonly group1Binding: number;
  readonly ident: string;
  readonly structType: string;
  visibility: StageVis;
  readonly attribute: ThreeStorageAttributeLike;
  readonly name: string;
}

interface MutableSamplerSlot {
  readonly group1Binding: number;
  readonly ident: string;
  readonly texSlot: number;
  visibility: StageVis;
}

interface MappedResourcesResult {
  readonly textureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly textureUniformSources: ReadonlyMap<object, FlatUniformSource>;
  readonly maxTextureSlot: number;
  readonly hijackedStdSlots: readonly [boolean, boolean, boolean, boolean, boolean];
  readonly primarySamplerSlot?: number | undefined;
  readonly extraSamplerBindings?: readonly DirectNodeSurfaceSamplerBinding[] | undefined;
  readonly storageBindings: readonly DirectNodeSurfaceStorageBinding[];
  readonly customInstAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly reflectors: readonly DirectReflectorBaseLike[];
  readonly identRewrites: readonly (readonly [string, string])[];
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly hoistedStructNames: ReadonlySet<string>;
}

interface ResourceMapState {
  nextExtraSlot: number;
  nextExtraBinding: number;
  anyVertexSampler: boolean;
  primarySamplerKey: string | undefined;
  primarySamplerSlot: number;
  cmpSamplerBinding: number;
  cmpSamplerVis: StageVis;
  readonly usedStdSlots: [boolean, boolean, boolean, boolean, boolean];
  readonly reservedStdSlots: readonly [boolean, boolean, boolean, boolean, boolean];
  readonly texSlots: MutableTexSlot[];
  readonly extraSamplerSlots: MutableSamplerSlot[];
  readonly samplerByKey: Map<string, MutableSamplerSlot>;
  readonly storageSlots: MutableStorageSlot[];
  readonly reflectors: DirectReflectorBaseLike[];
  readonly identRewrites: [string, string][];
  readonly slotByTex: Map<object, MutableTexSlot>;
  readonly slotByReflector: Map<object, MutableTexSlot>;
  readonly slotByVar: Map<string, MutableTexSlot>;
  readonly storageByAttr: Map<object, MutableStorageSlot>;
  readonly hoistedStructNames: Set<string>;
  readonly materialRefByTexNode: ReadonlyMap<object, DirectMaterialRefBinding>;
}

function claimFreeStandardSlot(state: ResourceMapState): number {
  for (let s = 0; s < 5; s++) {
    if (!state.usedStdSlots[s] && !state.reservedStdSlots[s]) {
      state.usedStdSlots[s] = true;
      return s;
    }
  }
  return -1;
}

function resolveMaterialRefForTexNode(
  texNode: { readonly value?: unknown } | undefined,
  materialRefByTexNode: ReadonlyMap<object, DirectMaterialRefBinding>,
): DirectMaterialRefBinding | undefined {
  if (texNode === undefined) return undefined;
  const mapped = materialRefByTexNode.get(texNode as unknown as object);
  if (mapped !== undefined) return mapped;
  const rec = texNode as unknown as {
    readonly isMaterialReferenceNode?: boolean;
    readonly property?: string;
    readonly properties?: readonly string[];
    readonly material?: Material | null;
  };
  if (rec.isMaterialReferenceNode === true && typeof rec.property === 'string') {
    const props =
      Array.isArray(rec.properties) && rec.properties.length > 0 ? rec.properties : [rec.property];
    return {
      properties: props,
      ...(rec.material != null ? { explicitMaterial: rec.material } : {}),
    };
  }
  return undefined;
}

function mergeExistingTextureSlot(
  existing: MutableTexSlot,
  varName: string,
  stage: 'vertex' | 'fragment',
  texNode: { readonly value?: unknown } | undefined,
): MutableTexSlot {
  existing.visibility = mergeVisibility(existing.visibility, stage);
  if (!existing.names.includes(varName)) existing.names.push(varName);
  if (texNode !== undefined && !existing.rawTextureNodes.includes(texNode as unknown as object)) {
    existing.rawTextureNodes.push(texNode as unknown as object);
  }
  return existing;
}

function assignNewTextureSlot(
  state: ResourceMapState,
  wgslType: SupportedTexWgslType,
): { readonly slot: number; readonly group1Binding: number; readonly ident: string } {
  const freeStdSlot = wgslType === 'texture_2d<f32>' ? claimFreeStandardSlot(state) : -1;
  if (freeStdSlot >= 0) {
    return {
      slot: freeStdSlot,
      group1Binding: STANDARD_SLOT_BINDINGS[freeStdSlot] as number,
      ident: SLOT_TEXTURE_IDENTS[freeStdSlot] as string,
    };
  }
  const slot = state.nextExtraSlot++;
  if (slot >= MAX_CUSTOM_TEXTURE_SLOTS) {
    throw new Error(`exceeded ${MAX_CUSTOM_TEXTURE_SLOTS} direct TSL texture slots`);
  }
  return {
    slot,
    group1Binding: state.nextExtraBinding++,
    ident: `t_tsl_${slot}`,
  };
}

function registerNewTextureSlot(
  state: ResourceMapState,
  varName: string,
  rec: MutableTexSlot,
  refl: DirectReflectorBaseLike | undefined,
  allowTexDedup: boolean,
  tex: Texture | undefined,
): void {
  state.texSlots.push(rec);
  state.slotByVar.set(varName, rec);
  if (refl !== undefined) {
    state.slotByReflector.set(refl, rec);
    if (!state.reflectors.includes(refl)) state.reflectors.push(refl);
  } else if (allowTexDedup && tex !== undefined) {
    state.slotByTex.set(tex, rec);
  }
}

function resolveViewportTextureKind(
  texNode: unknown,
  tex: Texture | undefined,
): 'depth' | 'color' | undefined {
  if (tex === undefined) return undefined;
  const n = texNode as
    | {
        readonly isOutputTextureNode?: boolean;
        readonly isViewportSharedTextureNode?: boolean;
        readonly isViewportTextureNode?: boolean;
        readonly referenceNode?: {
          readonly isOutputTextureNode?: boolean;
          readonly isViewportSharedTextureNode?: boolean;
          readonly isViewportTextureNode?: boolean;
        } | null;
      }
    | null
    | undefined;
  const isViewportNode =
    n?.isOutputTextureNode === true ||
    n?.isViewportSharedTextureNode === true ||
    n?.isViewportTextureNode === true ||
    n?.referenceNode?.isOutputTextureNode === true ||
    n?.referenceNode?.isViewportSharedTextureNode === true ||
    n?.referenceNode?.isViewportTextureNode === true;
  if (!isViewportNode) return undefined;
  if ((tex as Texture & { readonly isDepthTexture?: boolean }).isDepthTexture === true) {
    return 'depth';
  }
  if (
    (tex as Texture & { readonly isFramebufferTexture?: boolean }).isFramebufferTexture === true
  ) {
    return 'color';
  }
  return undefined;
}

function allocTextureSlot(
  state: ResourceMapState,
  varName: string,
  wgslType: SupportedTexWgslType,
  stage: 'vertex' | 'fragment',
  raw: ThreeBindingLike,
): MutableTexSlot {
  const texNode = raw.textureNode as
    | { readonly value?: unknown; readonly mergeable?: boolean }
    | undefined;
  const refl = getReflectorBase(texNode);
  const matRef =
    refl === undefined
      ? resolveMaterialRefForTexNode(texNode, state.materialRefByTexNode)
      : undefined;
  const allowTexDedup = matRef === undefined && texNode?.mergeable !== false;
  const tex = raw.texture;
  const viewportKind = resolveViewportTextureKind(texNode, tex);
  const existing =
    (refl !== undefined ? state.slotByReflector.get(refl) : undefined) ??
    (allowTexDedup && tex !== undefined ? state.slotByTex.get(tex) : undefined) ??
    state.slotByVar.get(varName);
  if (existing !== undefined && existing.wgslType === wgslType) {
    return mergeExistingTextureSlot(existing, varName, stage, texNode);
  }
  const { slot, group1Binding, ident } = assignNewTextureSlot(state, wgslType);
  const rec: MutableTexSlot = {
    slot,
    group1Binding,
    ident,
    wgslType,
    visibility: stage,
    names: [varName],
    rawTextureNodes: texNode !== undefined ? [texNode as unknown as object] : [],
    ...(tex === undefined ? {} : { texture: tex }),
    ...(matRef !== undefined
      ? { materialRef: matRef }
      : texNode === undefined
        ? {}
        : { textureNode: texNode }),
    ...(refl === undefined ? {} : { reflectorBase: refl }),
    ...(viewportKind === undefined ? {} : { viewportKind }),
  };
  registerNewTextureSlot(state, varName, rec, refl, allowTexDedup, tex);
  return rec;
}

function findTexSlotForSampler(
  state: ResourceMapState,
  varName: string,
  raw: ThreeBindingLike,
): MutableTexSlot | undefined {
  const texNode = raw.textureNode as object | undefined;
  if (texNode !== undefined) {
    for (let i = 0; i < state.texSlots.length; i++) {
      const s = state.texSlots[i] as MutableTexSlot;
      if (s.rawTextureNodes.includes(texNode)) return s;
    }
  }
  if (varName.endsWith('_sampler')) {
    const baseName = varName.slice(0, -'_sampler'.length);
    const byName = state.slotByVar.get(baseName);
    if (byName !== undefined) return byName;
  }
  const tex = raw.texture;
  if (tex !== undefined) {
    for (let i = 0; i < state.texSlots.length; i++) {
      const s = state.texSlots[i] as MutableTexSlot;
      if (s.texture === tex) return s;
    }
  }
  return undefined;
}

function buildSamplerDedupeKey(
  raw: ThreeBindingLike,
  matchedSlot: MutableTexSlot | undefined,
): string {
  if (matchedSlot?.materialRef !== undefined) {
    return `matref:${matchedSlot.slot}`;
  }
  const tex = (raw.texture ?? matchedSlot?.texture) as
    | {
        readonly wrapS?: number;
        readonly wrapT?: number;
        readonly magFilter?: number;
        readonly minFilter?: number;
        readonly anisotropy?: number;
      }
    | undefined;
  if (tex !== undefined) {
    return `cfg:${tex.wrapS ?? 1001}:${tex.wrapT ?? 1001}:${tex.magFilter ?? 1006}:${tex.minFilter ?? 1008}:${tex.anisotropy ?? 1}`;
  }
  return 'default';
}

function scanStageTextureDecls(
  wgsl: string,
  stage: 'vertex' | 'fragment',
  bindGroups: readonly ThreeBindGroupLike[],
  state: ResourceMapState,
): void {
  const declRe =
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const m of wgsl.matchAll(declRe)) {
    const raw = bindGroups[Number(m[2])]?.bindings[Number(m[1])];
    if (raw === undefined) continue;
    const varName = m[3] as string;
    const wgslDeclType = m[4] as string;
    if (!wgslDeclType.startsWith('texture_')) continue;
    if (
      wgslDeclType !== 'texture_2d<f32>' &&
      wgslDeclType !== 'texture_cube<f32>' &&
      wgslDeclType !== 'texture_2d_array<f32>' &&
      wgslDeclType !== 'texture_depth_2d'
    ) {
      throw new Error(`unsupported texture dimension in 4-BGL surface: ${wgslDeclType}`);
    }
    const rec = allocTextureSlot(state, varName, wgslDeclType, stage, raw);
    state.identRewrites.push([varName, rec.ident]);
  }
}

function scanStageSamplerDecls(
  wgsl: string,
  stage: 'vertex' | 'fragment',
  bindGroups: readonly ThreeBindGroupLike[],
  state: ResourceMapState,
): void {
  const declRe =
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const m of wgsl.matchAll(declRe)) {
    const raw = bindGroups[Number(m[2])]?.bindings[Number(m[1])];
    if (raw === undefined) continue;
    const varName = m[3] as string;
    const wgslDeclType = m[4] as string;
    if (wgslDeclType === 'sampler') {
      const matchedSlot = findTexSlotForSampler(state, varName, raw);
      const key = buildSamplerDedupeKey(raw, matchedSlot);
      if (state.primarySamplerKey === undefined || state.primarySamplerKey === key) {
        state.primarySamplerKey = key;
        if (state.primarySamplerSlot < 0 && matchedSlot !== undefined) {
          state.primarySamplerSlot = matchedSlot.slot;
        }
        if (stage === 'vertex') state.anyVertexSampler = true;
        state.identRewrites.push([varName, 's_albedo']);
      } else {
        let extra = state.samplerByKey.get(key);
        if (extra === undefined) {
          const group1Binding = state.nextExtraBinding++;
          const ident = `s_tsl_smp_${state.extraSamplerSlots.length}`;
          extra = {
            group1Binding,
            ident,
            texSlot: matchedSlot?.slot ?? -1,
            visibility: stage,
          };
          state.extraSamplerSlots.push(extra);
          state.samplerByKey.set(key, extra);
        } else {
          extra.visibility = mergeVisibility(extra.visibility, stage);
        }
        state.identRewrites.push([varName, extra.ident]);
      }
      continue;
    }
    if (wgslDeclType === 'sampler_comparison') {
      if (state.cmpSamplerBinding < 0) {
        state.cmpSamplerBinding = state.nextExtraBinding++;
        state.cmpSamplerVis = stage;
      } else {
        state.cmpSamplerVis = mergeVisibility(state.cmpSamplerVis, stage);
      }
      state.identRewrites.push([varName, 's_tsl_cmp']);
    }
  }
}

function scanStageStorageDecls(
  wgsl: string,
  stage: 'vertex' | 'fragment',
  bindGroups: readonly ThreeBindGroupLike[],
  state: ResourceMapState,
): void {
  const storageRe =
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)\s*var<\s*storage\s*,\s*(\w+)\s*>\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const m of wgsl.matchAll(storageRe)) {
    const access = m[3] as string;
    if (access !== 'read') {
      throw new Error(`writable storage buffer (${access}) is not supported in 4-BGL surface`);
    }
    const raw = bindGroups[Number(m[2])]?.bindings[Number(m[1])];
    const attr = raw?.attribute;
    if (raw === undefined || raw.isStorageBuffer !== true || attr === undefined) {
      throw new Error(`storage buffer binding "${m[4]}" has no backing StorageBufferAttribute`);
    }
    const varName = m[4] as string;
    const structType = m[5] as string;
    const existing = state.storageByAttr.get(attr);
    if (existing !== undefined && existing.structType === structType) {
      existing.visibility = mergeVisibility(existing.visibility, stage);
      state.identRewrites.push([varName, existing.ident]);
      continue;
    }
    const group1Binding = state.nextExtraBinding++;
    const ident = `s_tsl_buf_${state.storageSlots.length}`;
    const rec: MutableStorageSlot = {
      group1Binding,
      ident,
      structType,
      visibility: stage,
      attribute: attr,
      name: varName,
    };
    state.storageSlots.push(rec);
    state.storageByAttr.set(attr, rec);
    state.identRewrites.push([varName, ident]);
  }
}

function appendCustomAttrGroup1Descriptor(
  state: ResourceMapState,
  slots: readonly DirectCustomAttrSlot[],
  ident: string,
  layout: KernelCustomMaterialLayoutEntry[],
  wgslLines: string[],
): DirectCustomAttrBinding | undefined {
  if (slots.length === 0) return undefined;
  const binding = state.nextExtraBinding++;
  layout.push({ binding, visibility: 'vertex', kind: 'read-only-storage-buffer' });
  wgslLines.push(`@group(1) @binding(${binding}) var<storage, read> ${ident}: array<vec4<f32>>;`);
  return { group1Binding: binding, slots };
}

function buildBaseGroup1LayoutEntries(state: ResourceMapState): KernelCustomMaterialLayoutEntry[] {
  const stdVisBySlot: StageVis[] = ['fragment', 'fragment', 'fragment', 'fragment', 'fragment'];
  for (let i = 0; i < state.texSlots.length; i++) {
    const t = state.texSlots[i] as MutableTexSlot;
    if (t.slot < 5 && t.visibility !== 'fragment') {
      stdVisBySlot[t.slot] = 'vertex-fragment';
    }
  }
  return [
    { binding: 1, visibility: stdVisBySlot[0] as StageVis, kind: 'texture-2d' },
    {
      binding: 2,
      visibility: state.anyVertexSampler ? 'vertex-fragment' : 'fragment',
      kind: 'sampler-filtering',
    },
    { binding: 3, visibility: stdVisBySlot[1] as StageVis, kind: 'texture-2d' },
    { binding: 4, visibility: stdVisBySlot[2] as StageVis, kind: 'texture-2d' },
    { binding: 5, visibility: stdVisBySlot[3] as StageVis, kind: 'texture-2d' },
    { binding: 6, visibility: stdVisBySlot[4] as StageVis, kind: 'texture-2d' },
  ];
}

function buildCustomGroup1Descriptors(
  state: ResourceMapState,
  structs: ReadonlyMap<string, string>,
  customInstAttrs: readonly DirectCustomAttrSlot[],
  customVertAttrs: readonly DirectCustomAttrSlot[],
): {
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly customInstAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: DirectCustomAttrBinding | undefined;
} {
  const hasVertexTex = state.texSlots.some((t) => t.visibility !== 'fragment');
  const hasExtraTex = state.texSlots.some((t) => t.slot >= 5);
  const needsCustom =
    hasVertexTex ||
    hasExtraTex ||
    state.anyVertexSampler ||
    state.extraSamplerSlots.length > 0 ||
    state.cmpSamplerBinding >= 0 ||
    state.storageSlots.length > 0 ||
    customInstAttrs.length > 0 ||
    customVertAttrs.length > 0;
  if (!needsCustom) return {};

  const layout = buildBaseGroup1LayoutEntries(state);
  const wgslLines: string[] = [];
  for (let i = 0; i < state.extraSamplerSlots.length; i++) {
    const smp = state.extraSamplerSlots[i] as MutableSamplerSlot;
    layout.push({
      binding: smp.group1Binding,
      visibility: smp.visibility,
      kind: 'sampler-filtering',
    });
    wgslLines.push(`@group(1) @binding(${smp.group1Binding}) var ${smp.ident}: sampler;`);
  }
  if (state.cmpSamplerBinding >= 0) {
    layout.push({
      binding: state.cmpSamplerBinding,
      visibility: state.cmpSamplerVis,
      kind: 'sampler-comparison',
    });
    wgslLines.push(
      `@group(1) @binding(${state.cmpSamplerBinding}) var s_tsl_cmp: sampler_comparison;`,
    );
  }
  for (let i = 0; i < state.texSlots.length; i++) {
    const t = state.texSlots[i] as MutableTexSlot;
    if (t.slot < 5) continue;
    layout.push({
      binding: t.group1Binding,
      visibility: t.visibility,
      kind: texWgslTypeToLayoutKind(t.wgslType),
    });
    wgslLines.push(`@group(1) @binding(${t.group1Binding}) var ${t.ident}: ${t.wgslType};`);
  }
  for (let i = 0; i < state.storageSlots.length; i++) {
    const s = state.storageSlots[i] as MutableStorageSlot;
    const structDef = structs.get(s.structType);
    if (structDef !== undefined && !state.hoistedStructNames.has(s.structType)) {
      wgslLines.push(structDef);
      state.hoistedStructNames.add(s.structType);
    }
    layout.push({
      binding: s.group1Binding,
      visibility: s.visibility,
      kind: 'read-only-storage-buffer',
    });
    wgslLines.push(
      `@group(1) @binding(${s.group1Binding}) var<storage, read> ${s.ident}: ${s.structType};`,
    );
  }
  const customInstAttrBinding = appendCustomAttrGroup1Descriptor(
    state,
    customInstAttrs,
    'forgeax_custom_inst_attrs',
    layout,
    wgslLines,
  );
  const customVertAttrBinding = appendCustomAttrGroup1Descriptor(
    state,
    customVertAttrs,
    'forgeax_custom_vert_attrs',
    layout,
    wgslLines,
  );
  return {
    customMaterialLayout: layout,
    ...(wgslLines.length > 0 ? { extraGroup1BindingsWgsl: wgslLines.join('\n') } : {}),
    ...(customInstAttrBinding === undefined ? {} : { customInstAttrBinding }),
    ...(customVertAttrBinding === undefined ? {} : { customVertAttrBinding }),
  };
}

function collectMaterialReferenceMap(
  nodeLists: readonly (readonly unknown[] | undefined)[],
  bridgeMat: Material,
): Map<object, DirectMaterialRefBinding> {
  const out = new Map<object, DirectMaterialRefBinding>();
  for (let l = 0; l < nodeLists.length; l++) {
    const list = nodeLists[l];
    if (list === undefined) continue;
    for (let i = 0; i < list.length; i++) {
      const n = list[i] as {
        readonly isMaterialReferenceNode?: boolean;
        readonly property?: string;
        readonly properties?: readonly string[];
        readonly material?: Material | null;
        readonly node?: unknown;
      } | null;
      if (
        n != null &&
        n.isMaterialReferenceNode === true &&
        typeof n.property === 'string' &&
        n.node != null &&
        typeof n.node === 'object'
      ) {
        const props =
          Array.isArray(n.properties) && n.properties.length > 0 ? n.properties : [n.property];
        const explicit = n.material != null && n.material !== bridgeMat ? n.material : undefined;
        out.set(n.node, {
          properties: props,
          ...(explicit === undefined ? {} : { explicitMaterial: explicit }),
        });
      }
    }
  }
  return out;
}

function computeReservedStdTextureSlots(
  material: Material,
  slots: AuthoredSlotMap,
): readonly [boolean, boolean, boolean, boolean, boolean] {
  if (slots.hasCustomFrag) return [false, false, false, false, false];
  const m = material as unknown as {
    readonly map?: unknown;
    readonly normalMap?: unknown;
    readonly roughnessMap?: unknown;
    readonly metalnessMap?: unknown;
    readonly emissiveMap?: unknown;
    readonly aoMap?: unknown;
  };
  return [
    !slots.hasColor && m.map != null,
    !slots.hasNormal && m.normalMap != null,
    (!slots.hasRoughness && m.roughnessMap != null) ||
      (!slots.hasMetalness && m.metalnessMap != null),
    !slots.hasEmissive && m.emissiveMap != null,
    !slots.hasAo && m.aoMap != null,
  ];
}

function registerTextureNodeUniformSources(
  rawTextureNodes: readonly object[],
  binding: DirectNodeSurfaceTextureBinding,
  out: Map<object, FlatUniformSource>,
): void {
  for (let i = 0; i < rawTextureNodes.length; i++) {
    const tn = rawTextureNodes[i] as {
      getBase?: () => unknown;
      readonly _matrixUniform?: unknown;
      readonly _flipYUniform?: unknown;
    };
    const base = (typeof tn.getBase === 'function' ? tn.getBase() : tn) as {
      readonly _matrixUniform?: unknown;
      readonly _flipYUniform?: unknown;
    } | null;
    if (base == null || typeof base !== 'object') continue;
    if (base._matrixUniform != null && typeof base._matrixUniform === 'object') {
      out.set(base._matrixUniform, { kind: 'texture-matrix', binding });
    }
    if (base._flipYUniform != null && typeof base._flipYUniform === 'object') {
      out.set(base._flipYUniform, { kind: 'texture-flipy', binding });
    }
  }
}

function mapMaterialResources(
  fsWgsl: string,
  vsWgsl: string,
  bindGroups: readonly ThreeBindGroupLike[],
  structs: ReadonlyMap<string, string>,
  materialRefByTexNode: ReadonlyMap<object, DirectMaterialRefBinding>,
  reservedStdSlots: readonly [boolean, boolean, boolean, boolean, boolean],
  customInstAttrs: readonly DirectCustomAttrSlot[],
  customVertAttrs: readonly DirectCustomAttrSlot[],
): MappedResourcesResult & {
  readonly customInstAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: DirectCustomAttrBinding | undefined;
} {
  const state: ResourceMapState = {
    nextExtraSlot: 5,
    nextExtraBinding: 7,
    anyVertexSampler: false,
    primarySamplerKey: undefined,
    primarySamplerSlot: -1,
    cmpSamplerBinding: -1,
    cmpSamplerVis: 'fragment',
    usedStdSlots: [false, false, false, false, false],
    reservedStdSlots,
    texSlots: [],
    extraSamplerSlots: [],
    samplerByKey: new Map(),
    storageSlots: [],
    reflectors: [],
    identRewrites: [],
    slotByTex: new Map(),
    slotByReflector: new Map(),
    slotByVar: new Map(),
    storageByAttr: new Map(),
    hoistedStructNames: new Set(),
    materialRefByTexNode,
  };
  scanStageTextureDecls(fsWgsl, 'fragment', bindGroups, state);
  scanStageTextureDecls(vsWgsl, 'vertex', bindGroups, state);
  scanStageSamplerDecls(fsWgsl, 'fragment', bindGroups, state);
  scanStageSamplerDecls(vsWgsl, 'vertex', bindGroups, state);
  scanStageStorageDecls(fsWgsl, 'fragment', bindGroups, state);
  scanStageStorageDecls(vsWgsl, 'vertex', bindGroups, state);

  const custom = buildCustomGroup1Descriptors(state, structs, customInstAttrs, customVertAttrs);
  const textureBindings: DirectNodeSurfaceTextureBinding[] = [];
  const textureUniformSources = new Map<object, FlatUniformSource>();
  let maxTextureSlot = 4;
  for (let i = 0; i < state.texSlots.length; i++) {
    const t = state.texSlots[i] as MutableTexSlot;
    if (t.slot > maxTextureSlot) maxTextureSlot = t.slot;
    const binding: DirectNodeSurfaceTextureBinding = {
      name: t.names[0] ?? t.ident,
      slot: t.slot,
      group1Binding: t.group1Binding,
      wgslType: t.wgslType,
      visibility: t.visibility,
      ...(t.texture === undefined ? {} : { texture: t.texture }),
      ...(t.textureNode === undefined ? {} : { textureNode: t.textureNode }),
      ...(t.materialRef === undefined ? {} : { materialRef: t.materialRef }),
      ...(t.reflectorBase === undefined ? {} : { reflectorBase: t.reflectorBase }),
      ...(t.viewportKind === undefined ? {} : { viewportKind: t.viewportKind }),
    };
    textureBindings.push(binding);
    registerTextureNodeUniformSources(t.rawTextureNodes, binding, textureUniformSources);
  }
  const storageBindings: DirectNodeSurfaceStorageBinding[] = state.storageSlots.map((s) => ({
    name: s.name,
    group1Binding: s.group1Binding,
    visibility: s.visibility,
    attribute: s.attribute,
  }));
  const extraSamplerBindings: DirectNodeSurfaceSamplerBinding[] = state.extraSamplerSlots.map(
    (s) => ({
      group1Binding: s.group1Binding,
      texSlot: s.texSlot,
      visibility: s.visibility,
    }),
  );
  const hijackedStdSlots: readonly [boolean, boolean, boolean, boolean, boolean] = [
    state.usedStdSlots[0] && !state.reservedStdSlots[0],
    state.usedStdSlots[1] && !state.reservedStdSlots[1],
    state.usedStdSlots[2] && !state.reservedStdSlots[2],
    state.usedStdSlots[3] && !state.reservedStdSlots[3],
    state.usedStdSlots[4] && !state.reservedStdSlots[4],
  ];
  return {
    textureBindings,
    textureUniformSources,
    maxTextureSlot,
    hijackedStdSlots,
    ...(state.primarySamplerSlot >= 0 ? { primarySamplerSlot: state.primarySamplerSlot } : {}),
    ...(extraSamplerBindings.length > 0 ? { extraSamplerBindings } : {}),
    storageBindings,
    reflectors: state.reflectors,
    identRewrites: state.identRewrites,
    ...(custom.customMaterialLayout === undefined
      ? {}
      : { customMaterialLayout: custom.customMaterialLayout }),
    ...(custom.extraGroup1BindingsWgsl === undefined
      ? {}
      : { extraGroup1BindingsWgsl: custom.extraGroup1BindingsWgsl }),
    ...(custom.customInstAttrBinding === undefined
      ? {}
      : { customInstAttrBinding: custom.customInstAttrBinding }),
    ...(custom.customVertAttrBinding === undefined
      ? {}
      : { customVertAttrBinding: custom.customVertAttrBinding }),
    hoistedStructNames: state.hoistedStructNames,
  };
}

export function applyIdentRewrites(
  code: string,
  rewrites: readonly (readonly [string, string])[],
): string {
  let out = code;
  // Sort longest identifier first so `nodeUniform1_sampler` rewrites before `nodeUniform1`.
  const sorted = [...rewrites].sort((a, b) => b[0].length - a[0].length);
  for (let i = 0; i < sorted.length; i++) {
    const [from, to] = sorted[i] as readonly [string, string];
    out = out.replace(new RegExp(`\\b${from}\\b`, 'g'), to);
  }
  return out;
}

export const LOADER_PLACEHOLDER = '__FORGEAX_UNIFORM_LOADER__';

interface UniformPackPlan {
  readonly extraVec4Count: number;
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly privateUniformDecls: readonly string[];
  readonly fsLoaderBody: string;
  readonly vsLoaderBody: string;
  readonly usesCamera: boolean;
  readonly usesFrameTime: boolean;
  readonly objectRefProp?: string | undefined;
  readonly kernelOnlyCameraPosNodes: ReadonlySet<object>;
  readonly skippedDeadNodes: ReadonlySet<object>;
  readonly skippedDeadGroupNames: ReadonlySet<string>;
  readonly extraUsedNodes: ReadonlySet<object>;
}

interface UniformLoaderAccumulator {
  cursorVec4: number;
  usesCamera: boolean;
  usesFrameTime: boolean;
  objectRefProp: string | undefined;
  readonly objectRefByUniformNode: ReadonlyMap<object, string>;
  readonly modelScopeByUniformNode: ReadonlyMap<object, string>;
  readonly kernelOnlyCameraPosNodes: Set<object>;
  readonly skippedDeadNodes: Set<object>;
  readonly skippedDeadGroupNames: Set<string>;
  readonly extraUsedNodes: Set<object>;
  readonly uniformSources: MaterialUniformSource[];
  readonly privateUniformDecls: string[];
  readonly fsStmts: string[];
  readonly vsStmts: string[];
  readonly sentinelExprByNode?: ReadonlyMap<object, string> | undefined;
  readonly groupNamePrefix?: string | undefined;
}

function resolveModelUniformScope(
  node: ThreeUniformNodeLike | undefined,
  acc: UniformLoaderAccumulator,
): string | undefined {
  if (node === undefined) return undefined;
  if (isModelTransformNode(node) && typeof node.scope === 'string') return node.scope;
  return acc.modelScopeByUniformNode.get(node as unknown as object);
}

function isKernelFrameTimeItem(
  item: ThreeUniformItemLike,
  node: ThreeUniformNodeLike | undefined,
): boolean {
  return (node as unknown) === (tslTimeNode as unknown) && item.getType() === 'float';
}

function emitBuiltinUniformItemLoad(
  gName: string,
  item: ThreeUniformItemLike,
  node: ThreeUniformNodeLike | undefined,
  acc: UniformLoaderAccumulator,
): boolean {
  const sentinelExpr =
    node !== undefined ? acc.sentinelExprByNode?.get(node as unknown as object) : undefined;
  if (sentinelExpr !== undefined) {
    acc.fsStmts.push(`  ${gName}.${item.name} = ${sentinelExpr};`);
    return true;
  }
  if (item.name === 'cameraPosition') {
    acc.fsStmts.push(`  ${gName}.${item.name} = u_view.camera_pos_exposure.xyz;`);
    acc.vsStmts.push(`  ${gName}.${item.name} = u_view.camera_pos_exposure.xyz;`);
    return true;
  }
  if (item.name === 'cameraViewMatrix') {
    acc.fsStmts.push(`  ${gName}.${item.name} = u_view.view_mat;`);
    acc.vsStmts.push(`  ${gName}.${item.name} = u_view.view_mat;`);
    return true;
  }
  if (isKernelFrameTimeItem(item, node)) {
    acc.fsStmts.push(`  ${gName}.${item.name} = u_view.frame_time_viewport.x;`);
    acc.vsStmts.push(`  ${gName}.${item.name} = u_view.frame_time_viewport.x;`);
    acc.usesFrameTime = true;
    return true;
  }
  return false;
}

function emitModelOrDefaultUniformLoad(
  gName: string,
  item: ThreeUniformItemLike,
  modelScope: string | undefined,
  readExpr: string | undefined,
  acc: UniformLoaderAccumulator,
): void {
  const vsModelExpr =
    modelScope === 'worldMatrix'
      ? 'world_mat'
      : modelScope === 'normalMatrix'
        ? 'normal_mat'
        : modelScope === 'position'
          ? 'world_mat[3].xyz'
          : undefined;
  if (vsModelExpr !== undefined) {
    acc.vsStmts.push(`  ${gName}.${item.name} = ${vsModelExpr};`);
    if (readExpr !== undefined) acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  } else if (readExpr !== undefined) {
    acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
    acc.vsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  }
}

function emitUniformItemLoad(
  gName: string,
  baseVec4: number,
  item: ThreeUniformItemLike,
  acc: UniformLoaderAccumulator,
  vsOnly = false,
): void {
  const node = item.node ?? item.nodeUniform?.node;
  if (emitBuiltinUniformItemLoad(gName, item, node, acc)) return;
  if (
    item.name === 'cameraProjectionMatrix' ||
    item.name === 'cameraWorldMatrix' ||
    node?.isCameraNode === true
  ) {
    acc.usesCamera = true;
  }
  if (node?.scope === 'time' || item.name.toLowerCase().includes('time')) {
    acc.usesFrameTime = true;
  }
  const readExpr = vsOnly ? undefined : emitUniformItemRead(baseVec4, item);
  const refProp =
    node !== undefined ? acc.objectRefByUniformNode.get(node as unknown as object) : undefined;
  const refExpr = refProp !== undefined ? emitObjectRefRead(item.getType()) : undefined;
  if (refProp !== undefined && refExpr !== undefined && acc.objectRefProp === undefined) {
    acc.objectRefProp = refProp;
    acc.vsStmts.push(`  ${gName}.${item.name} = ${refExpr};`);
    if (readExpr !== undefined) acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
    return;
  }
  emitModelOrDefaultUniformLoad(gName, item, resolveModelUniformScope(node, acc), readExpr, acc);
}

function isKernelProvidedVsOnlyItem(
  item: ThreeUniformItemLike,
  node: ThreeUniformNodeLike | undefined,
  usedInFs: boolean,
  acc: UniformLoaderAccumulator,
): boolean {
  if (usedInFs) return false;
  const modelScope = resolveModelUniformScope(node, acc);
  if (modelScope === 'worldMatrix' || modelScope === 'normalMatrix' || modelScope === 'position') {
    return true;
  }
  const refProp =
    node !== undefined ? acc.objectRefByUniformNode.get(node as unknown as object) : undefined;
  return refProp !== undefined && emitObjectRefRead(item.getType()) !== undefined;
}

function collectLiveUniformGroupItems(
  gName: string,
  items: readonly ThreeUniformItemLike[],
  activeCode: string,
  fsCode: string,
  acc: UniformLoaderAccumulator,
): {
  readonly liveItems: readonly ThreeUniformItemLike[];
  readonly liveExtraItems: readonly ThreeUniformItemLike[];
  readonly vsOnlyItems: ReadonlySet<ThreeUniformItemLike>;
  readonly skippedRanges: readonly (readonly [number, number])[];
  readonly extraItemCount: number;
} {
  const liveItems: ThreeUniformItemLike[] = [];
  const liveExtraItems: ThreeUniformItemLike[] = [];
  const vsOnlyItems = new Set<ThreeUniformItemLike>();
  const skippedRanges: [number, number][] = [];
  let extraItemCount = 0;
  for (let ui = 0; ui < items.length; ui++) {
    const item = items[ui] as ThreeUniformItemLike;
    const node = item.node ?? item.nodeUniform?.node;
    const itemRe = new RegExp(`\\b${gName}\\.${item.name}\\b`);
    const itemUsed = itemRe.test(activeCode);
    const fCount = uniformItemFloatCount(item.getType());
    if (!itemUsed) {
      if (node !== undefined) acc.skippedDeadNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
      continue;
    }
    liveItems.push(item);
    if (node !== undefined && acc.sentinelExprByNode?.has(node as unknown as object)) {
      acc.skippedDeadNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
    } else if (item.name === 'cameraPosition' || item.name === 'cameraViewMatrix') {
      if (node !== undefined) acc.kernelOnlyCameraPosNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
    } else if (isKernelFrameTimeItem(item, node)) {
      if (node !== undefined) acc.skippedDeadNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
    } else if (isKernelProvidedVsOnlyItem(item, node, itemRe.test(fsCode), acc)) {
      vsOnlyItems.add(item);
      if (node !== undefined) acc.skippedDeadNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
    } else {
      extraItemCount += 1;
      liveExtraItems.push(item);
      if (node !== undefined) acc.extraUsedNodes.add(node as unknown as object);
    }
  }
  return { liveItems, liveExtraItems, vsOnlyItems, skippedRanges, extraItemCount };
}

function appendUniformGroupLoader(
  raw: ThreeBindingLike,
  declaredUniformVars: ReadonlySet<string>,
  activeCode: string,
  fsCode: string,
  acc: UniformLoaderAccumulator,
): void {
  const rawName = raw.name ?? '';
  const gName = acc.groupNamePrefix !== undefined ? `${acc.groupNamePrefix}${rawName}` : rawName;
  if (!declaredUniformVars.has(gName)) return;
  const groupObj = raw as ThreeBindingLike & {
    readonly uniforms?: readonly ThreeUniformItemLike[];
    readonly byteLength?: number;
  };
  const items = groupObj.uniforms ?? [];
  const gRe = new RegExp(`\\b${gName}\\b`);
  if (!gRe.test(activeCode)) {
    acc.skippedDeadGroupNames.add(gName);
    for (let ui = 0; ui < items.length; ui++) {
      const item = items[ui] as ThreeUniformItemLike;
      const node = item.node ?? item.nodeUniform?.node;
      if (node !== undefined) acc.skippedDeadNodes.add(node as unknown as object);
    }
    return;
  }
  // Reading `byteLength` triggers Three.js `UniformsGroup` lazy offset layout so
  // `collectLiveUniformGroupItems` sees real `item.offset` values rather than 0.
  const byteLen = Math.max(16, groupObj.byteLength ?? 16);
  const { liveItems, liveExtraItems, vsOnlyItems, skippedRanges, extraItemCount } =
    collectLiveUniformGroupItems(gName, items, activeCode, fsCode, acc);
  acc.privateUniformDecls.push(`var<private> ${gName} : ${gName}Struct;`);
  const needsExtraBuffer = items.length === 0 || extraItemCount > 0;
  let baseVec4 = 0;
  if (needsExtraBuffer) {
    const vec4Count = Math.ceil(byteLen / 16);
    if (acc.cursorVec4 + vec4Count > MAX_EXTRA_VEC4) {
      throw new Error('TSL material uniform buffer exceeded 4-BGL extra uniform budget');
    }
    baseVec4 = acc.cursorVec4;
    acc.cursorVec4 += vec4Count;
    const floatLength = (raw.buffer?.byteLength ?? byteLen) >>> 2;
    const activeFloatRanges = buildActiveFloatRanges(floatLength, skippedRanges);
    acc.uniformSources.push({
      kind: 'uniforms-group',
      raw,
      baseFloatOffset: baseVec4 * 4,
      floatLength,
      ...(activeFloatRanges === undefined ? {} : { activeFloatRanges }),
      ...(items.length > 0 ? { liveExtraItems } : {}),
    });
  } else {
    acc.skippedDeadGroupNames.add(gName);
  }
  for (let ui = 0; ui < liveItems.length; ui++) {
    const item = liveItems[ui] as ThreeUniformItemLike;
    emitUniformItemLoad(gName, baseVec4, item, acc, vsOnlyItems.has(item));
  }
}

function formatUniformBufferElemExpr(elemType: string, baseVec4: number): string {
  if (elemType === 'vec4<f32>') return `u_mat.extra[${baseVec4}u + _k]`;
  if (elemType === 'vec3<f32>') return `u_mat.extra[${baseVec4}u + _k].xyz`;
  if (elemType === 'vec2<f32>') return `u_mat.extra[${baseVec4}u + _k].xy`;
  if (elemType === 'i32') return `bitcast<i32>(u_mat.extra[${baseVec4}u + _k].x)`;
  if (elemType === 'u32') return `bitcast<u32>(u_mat.extra[${baseVec4}u + _k].x)`;
  return `u_mat.extra[${baseVec4}u + _k].x`;
}

function appendUniformBufferLoader(
  raw: ThreeBindingLike,
  gi: number,
  bi: number,
  combined: string,
  activeCode: string,
  uniformBufferDecls: ExtractedDeclarations['uniformBufferDecls'],
  acc: UniformLoaderAccumulator,
): void {
  const match = new RegExp(
    `@binding\\(\\s*${bi}\\s*\\)\\s*@group\\(\\s*${gi}\\s*\\)\\s*var<uniform>\\s+(\\w+)\\s*:\\s*(\\w+)\\s*;`,
  ).exec(combined);
  if (match === null) return;
  const varName = match[1] as string;
  if (!new RegExp(`\\b${varName}\\b`).test(activeCode)) return;
  const declInfo = uniformBufferDecls.get(varName);
  if (declInfo === undefined) return;
  const byteLen = Math.max(16, raw.byteLength ?? declInfo.count * 16);
  const vec4Count = Math.ceil(byteLen / 16);
  if (acc.cursorVec4 + vec4Count > MAX_EXTRA_VEC4) {
    throw new Error('TSL material UniformArray exceeded 4-BGL extra uniform budget');
  }
  const baseVec4 = acc.cursorVec4;
  acc.cursorVec4 += vec4Count;
  acc.uniformSources.push({
    kind: 'uniform-buffer',
    raw,
    baseFloatOffset: baseVec4 * 4,
    floatLength: (raw.buffer?.byteLength ?? byteLen) >>> 2,
  });
  acc.privateUniformDecls.push(`var<private> ${varName} : ${declInfo.structName};`);
  const elemExpr = formatUniformBufferElemExpr(declInfo.elemType, baseVec4);
  const loopStmt = `  for (var _k = 0u; _k < ${declInfo.count}u; _k = _k + 1u) { ${varName}.value[_k] = ${elemExpr}; }`;
  acc.fsStmts.push(loopStmt);
  acc.vsStmts.push(loopStmt);
}

export function buildUniformLoaders(
  vsWgsl: string,
  fsWgsl: string,
  activeCode: string,
  fsCode: string,
  bindGroups: readonly ThreeBindGroupLike[],
  uniformBufferDecls: ExtractedDeclarations['uniformBufferDecls'],
  updateNodes: readonly unknown[],
  initialCursorVec4 = 0,
  sentinelExprByNode?: ReadonlyMap<object, string>,
  groupNamePrefix?: string,
): UniformPackPlan {
  const combined = `${vsWgsl}\n${fsWgsl}`;
  const declaredUniformVars = new Set<string>();
  const uRe = /@binding\(\s*\d+\s*\)\s*@group\(\s*\d+\s*\)\s*var<uniform>\s+(\w+)\s*:\s*(\w+)\s*;/g;
  for (const m of combined.matchAll(uRe)) {
    declaredUniformVars.add(m[1] as string);
  }
  const acc: UniformLoaderAccumulator = {
    cursorVec4: initialCursorVec4,
    usesCamera: false,
    usesFrameTime: false,
    objectRefProp: undefined,
    objectRefByUniformNode: collectObjectReferenceMap(updateNodes),
    modelScopeByUniformNode: collectModelScopeMap(updateNodes),
    kernelOnlyCameraPosNodes: new Set(),
    skippedDeadNodes: new Set(),
    skippedDeadGroupNames: new Set(),
    extraUsedNodes: new Set(),
    uniformSources: [],
    privateUniformDecls: [],
    fsStmts: [],
    vsStmts: [],
    ...(sentinelExprByNode === undefined ? {} : { sentinelExprByNode }),
    ...(groupNamePrefix === undefined ? {} : { groupNamePrefix }),
  };

  for (let gi = 0; gi < bindGroups.length; gi++) {
    const bg = bindGroups[gi] as ThreeBindGroupLike;
    for (let bi = 0; bi < bg.bindings.length; bi++) {
      const raw = bg.bindings[bi] as ThreeBindingLike;
      if (raw.isUniformsGroup === true) {
        appendUniformGroupLoader(raw, declaredUniformVars, activeCode, fsCode, acc);
      } else if (raw.isUniformBuffer === true && raw.isStorageBuffer !== true) {
        appendUniformBufferLoader(raw, gi, bi, combined, activeCode, uniformBufferDecls, acc);
      }
    }
  }

  return {
    extraVec4Count: Math.max(1, acc.cursorVec4),
    uniformSources: acc.uniformSources,
    privateUniformDecls: acc.privateUniformDecls,
    fsLoaderBody: acc.fsStmts.join('\n'),
    vsLoaderBody: acc.vsStmts.join('\n'),
    usesCamera: acc.usesCamera,
    usesFrameTime: acc.usesFrameTime,
    ...(acc.objectRefProp === undefined ? {} : { objectRefProp: acc.objectRefProp }),
    kernelOnlyCameraPosNodes: acc.kernelOnlyCameraPosNodes,
    skippedDeadNodes: acc.skippedDeadNodes,
    skippedDeadGroupNames: acc.skippedDeadGroupNames,
    extraUsedNodes: acc.extraUsedNodes,
  };
}

function wgslExtractCustomAttrExpr(readExpr: string, wgslType: string): string {
  const t = wgslType.replace(/\s+/g, '');
  if (t === 'f32') return `${readExpr}.x`;
  if (t === 'vec2<f32>' || t === 'vec2f') return `${readExpr}.xy`;
  if (t === 'vec3<f32>' || t === 'vec3f') return `${readExpr}.xyz`;
  if (t === 'i32') return `i32(${readExpr}.x)`;
  if (t === 'u32') return `u32(${readExpr}.x)`;
  return readExpr;
}

interface BuilderBufferAttributeLike {
  readonly name?: string;
  readonly node?: {
    readonly attribute?: { readonly isInstancedBufferAttribute?: boolean } | null;
    readonly value?: { readonly isInstancedBufferAttribute?: boolean } | null;
    readonly instanced?: boolean;
  };
}

function resolveInlineBuilderAttribute(
  name: string,
  bufferAttributes: readonly BuilderBufferAttributeLike[] | undefined,
): { readonly attr: object; readonly instanced: boolean } | undefined {
  if (bufferAttributes === undefined) return undefined;
  for (let i = 0; i < bufferAttributes.length; i++) {
    const ba = bufferAttributes[i];
    if (ba?.name !== name) continue;
    const attr = ba.node?.attribute ?? ba.node?.value;
    if (attr != null && typeof attr === 'object') {
      const inst = ba.node?.instanced === true || attr.isInstancedBufferAttribute === true;
      return { attr, instanced: inst };
    }
  }
  return undefined;
}

function collectCustomVertexAttributes(
  vsWgsl: string,
  geometry?: BufferGeometry,
  bufferAttributes?: readonly BuilderBufferAttributeLike[],
): {
  readonly instancedAttrs: readonly DirectCustomAttrSlot[];
  readonly vertexAttrs: readonly DirectCustomAttrSlot[];
} {
  const instancedAttrs: DirectCustomAttrSlot[] = [];
  const vertexAttrs: DirectCustomAttrSlot[] = [];
  const fnMatch = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->/.exec(vsWgsl);
  if (fnMatch === null) return { instancedAttrs, vertexAttrs };
  const params = fnMatch[1] ?? '';
  const attrRe = /@location\(\s*\d+\s*\)\s+(\w+)\s*:\s*([\w<>]+)/g;
  for (const m of params.matchAll(attrRe)) {
    const name = m[1] as string;
    const wgslType = m[2] as string;
    if (ALLOWED_VERTEX_ATTRS.has(name)) continue;
    const geoAttr = geometry?.attributes[name] as
      | { readonly isInstancedBufferAttribute?: boolean }
      | undefined;
    if (geoAttr !== undefined) {
      if (geoAttr.isInstancedBufferAttribute === true) {
        instancedAttrs.push({ name, wgslType });
      } else {
        vertexAttrs.push({ name, wgslType });
      }
      continue;
    }
    const inline = resolveInlineBuilderAttribute(name, bufferAttributes);
    if (inline === undefined) {
      throw new Error(`unsupported vertex attribute: ${name}`);
    }
    if (inline.instanced) {
      instancedAttrs.push({ name, wgslType, inlineAttribute: inline.attr });
    } else {
      vertexAttrs.push({ name, wgslType, inlineAttribute: inline.attr });
    }
  }
  return { instancedAttrs, vertexAttrs };
}

function buildCustomAttrPrologue(
  instancedAttrs: readonly DirectCustomAttrSlot[],
  vertexAttrs: readonly DirectCustomAttrSlot[],
): string {
  const lines: string[] = [];
  if (instancedAttrs.length > 0) {
    const stride = instancedAttrs.length;
    lines.push(`  let _forgeax_ia_base : u32 = instanceIndex * ${stride}u;`);
    for (let i = 0; i < instancedAttrs.length; i++) {
      const slot = instancedAttrs[i] as DirectCustomAttrSlot;
      const expr = wgslExtractCustomAttrExpr(
        `forgeax_custom_inst_attrs[_forgeax_ia_base + ${i}u]`,
        slot.wgslType,
      );
      lines.push(`  let ${slot.name} : ${slot.wgslType} = ${expr};`);
    }
  }
  if (vertexAttrs.length > 0) {
    const stride = vertexAttrs.length;
    lines.push(`  let _forgeax_va_base : u32 = vertexIndex * ${stride}u;`);
    for (let i = 0; i < vertexAttrs.length; i++) {
      const slot = vertexAttrs[i] as DirectCustomAttrSlot;
      const expr = wgslExtractCustomAttrExpr(
        `forgeax_custom_vert_attrs[_forgeax_va_base + ${i}u]`,
        slot.wgslType,
      );
      lines.push(`  let ${slot.name} : ${slot.wgslType} = ${expr};`);
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

const FORGEAX_DERIV_TB_HELPER_WGSL = /* wgsl */ `fn forgeax_world_tangent(
  n_in: vec3<f32>,
  wt: vec4<f32>,
  q0: vec3<f32>,
  q1: vec3<f32>,
  st0: vec2<f32>,
  st1: vec2<f32>,
) -> vec3<f32> {
  if (abs(wt.w) > 0.5 && dot(wt.xyz, wt.xyz) > 1e-10) {
    return normalize(wt.xyz);
  }
  let frame_sign = select(-1.0, 1.0, dot(cross(q0, q1), n_in) >= 0.0);
  let q1perp = cross(q1, n_in) * frame_sign;
  let q0perp = cross(n_in, q0) * frame_sign;
  let t_vec = q1perp * st0.x + q0perp * st1.x;
  let len2 = dot(t_vec, t_vec);
  if (len2 > 1e-12) {
    return t_vec * inverseSqrt(len2);
  }
  let up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n_in.y) > 0.99);
  return normalize(cross(up, n_in));
}
fn forgeax_world_bitangent(
  n_in: vec3<f32>,
  wt: vec4<f32>,
  q0: vec3<f32>,
  q1: vec3<f32>,
  st0: vec2<f32>,
  st1: vec2<f32>,
) -> vec3<f32> {
  if (abs(wt.w) > 0.5 && dot(wt.xyz, wt.xyz) > 1e-10) {
    return normalize(cross(n_in, wt.xyz) * wt.w);
  }
  let frame_sign = select(-1.0, 1.0, dot(cross(q0, q1), n_in) >= 0.0);
  let q1perp = cross(q1, n_in) * frame_sign;
  let q0perp = cross(n_in, q0) * frame_sign;
  let b_vec = q1perp * st0.y + q0perp * st1.y;
  let len2 = dot(b_vec, b_vec);
  if (len2 > 1e-12) {
    return b_vec * inverseSqrt(len2);
  }
  let t_fb = forgeax_world_tangent(n_in, wt, q0, q1, st0, st1);
  return normalize(cross(n_in, t_fb));
}`;

const FORGEAX_VIEW_DIR_HELPER_WGSL = /* wgsl */ `fn forgeax_view_dir(
  world_pos: vec3<f32>,
  view_mat: mat4x4<f32>,
  view_proj: mat4x4<f32>,
) -> vec3<f32> {
  let vp_row3 = vec3<f32>(view_proj[0].w, view_proj[1].w, view_proj[2].w);
  if (dot(vp_row3, vp_row3) < 1e-8) {
    return vec3<f32>(0.0, 0.0, 1.0);
  }
  let d = -(view_mat * vec4<f32>(world_pos, 1.0)).xyz;
  let len2 = dot(d, d);
  return select(vec3<f32>(0.0, 0.0, 1.0), d * inverseSqrt(len2), len2 > 1e-12);
}`;

function mapBuiltinVaryingExpr(
  paramName: string,
  needsLocalPos: { value: boolean },
  needsDerivTb?: { value: boolean },
  needsViewDir?: { value: boolean },
): string | undefined {
  if (paramName === 'v_positionWorld') return 'in.world_pos';
  if (paramName === 'v_positionView') {
    return '(u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz';
  }
  if (paramName === 'v_positionViewDirection') {
    if (needsViewDir !== undefined) needsViewDir.value = true;
    return 'forgeax_view_dir(in.world_pos, u_view.view_mat, u_view.view_proj)';
  }
  if (paramName === 'positionLocal' || paramName === 'v_positionLocal') {
    needsLocalPos.value = true;
    return 'in.local_pos';
  }
  if (paramName === 'v_normalViewGeometry') {
    return 'normalize((u_view.view_mat * vec4<f32>(raw_n, 0.0)).xyz)';
  }
  if (paramName === 'v_normalWorldGeometry' || paramName === 'v_normalWorld') return 'raw_n';
  if (paramName === 'v_tangentWorld') {
    if (needsDerivTb !== undefined) needsDerivTb.value = true;
    return 'forgeax_world_tangent(raw_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy)';
  }
  if (paramName === 'v_tangentView' || paramName === 'v_hairTanView') {
    if (needsDerivTb !== undefined) needsDerivTb.value = true;
    return 'normalize((u_view.view_mat * vec4<f32>(forgeax_world_tangent(raw_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy), 0.0)).xyz)';
  }
  if (paramName === 'v_bitangentWorld') {
    if (needsDerivTb !== undefined) needsDerivTb.value = true;
    return 'forgeax_world_bitangent(raw_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy)';
  }
  if (paramName === 'v_bitangentView' || paramName === 'v_hairBitanView') {
    if (needsDerivTb !== undefined) needsDerivTb.value = true;
    return 'normalize((u_view.view_mat * vec4<f32>(forgeax_world_bitangent(raw_n, in.world_t, dpos_dx, dpos_dy, duv_dx, duv_dy), 0.0)).xyz)';
  }
  return undefined;
}

function mapSimpleNodeVaryingExpr(
  paramName: string,
  paramType: string,
  vsWgsl: string,
  needsLocalPos: { value: boolean },
): string | undefined {
  const assignRe = new RegExp(`varyings\\.${paramName}\\s*=\\s*([^;]+);`);
  const rhs = assignRe.exec(vsWgsl)?.[1]?.trim();
  if (rhs === undefined) return undefined;
  if (rhs === 'uv') return 'in.uv';
  if (rhs === 'color') {
    return paramType === 'vec4<f32>' ? 'vec4<f32>(in.v_color, 1.0)' : 'in.v_color';
  }
  if (/^vec4<f32>\(\s*color\s*,\s*1(?:\.0)?f?\s*\)$/.test(rhs)) {
    return 'vec4<f32>(in.v_color, 1.0)';
  }
  // Do not alias object-space `normal` or `tangent` to world-space `raw_n` / `in.world_t`:
  // TSL shaders reading `normalLocal` / `tangentLocal` (e.g. rotated building weathering)
  // require true object-space attributes forwarded via `extraVaryings`.
  if (rhs === 'position' || rhs === 'positionLocal') {
    needsLocalPos.value = true;
    return 'in.local_pos';
  }
  return undefined;
}

interface ExtractedFragmentEval {
  readonly fnWgsl: string;
  readonly callArgs: readonly string[];
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly needsViewDir: boolean;
  readonly extraVaryings: readonly Kernel4BglCustomVarying[];
}

export interface TrackedVaryingNodeInfo {
  readonly byNode: Map<object, string>;
  readonly byInnerNode: Map<object, string>;
  readonly byName: Map<string, { readonly node: object; readonly innerNode?: object | undefined }>;
}

export function trackBuilderVaryingNodes(builder: unknown): TrackedVaryingNodeInfo {
  const byNode = new Map<object, string>();
  const byInnerNode = new Map<object, string>();
  const byName = new Map<
    string,
    { readonly node: object; readonly innerNode?: object | undefined }
  >();
  const b = builder as {
    getVaryingFromNode?: (
      node: unknown,
      name?: string | null,
      type?: string | null,
      interpolationType?: string | null,
      interpolationSampling?: string | null,
    ) => unknown;
  };
  const orig = b.getVaryingFromNode;
  if (typeof orig === 'function') {
    b.getVaryingFromNode = function (
      this: unknown,
      node: unknown,
      name?: string | null,
      type?: string | null,
      interpolationType?: string | null,
      interpolationSampling?: string | null,
    ) {
      const res = orig.call(this, node, name, type, interpolationType, interpolationSampling) as
        | { readonly name?: unknown }
        | null
        | undefined;
      if (node !== null && typeof node === 'object' && typeof res?.name === 'string') {
        const vName = res.name;
        byNode.set(node, vName);
        const inner = (node as { readonly node?: unknown }).node;
        const innerObj = inner !== null && typeof inner === 'object' ? inner : undefined;
        if (innerObj !== undefined && !byInnerNode.has(innerObj)) {
          byInnerNode.set(innerObj, vName);
        }
        if (!byName.has(vName)) {
          byName.set(vName, { node, ...(innerObj === undefined ? {} : { innerNode: innerObj }) });
        }
      }
      return res;
    };
  }
  return { byNode, byInnerNode, byName };
}

export function mapDirectVertexInputExpr(stageRhs: string, stageVs: string): string | undefined {
  let expr = stageRhs.trim();
  for (let hop = 0; hop < 3; hop++) {
    if (!/^nodeVar\d+$/.test(expr)) break;
    const defMatch = new RegExp(`(?:let\\s+)?${expr}(?:\\s*:\\s*[\\w<>]+)?\\s*=\\s*([^;]+);`).exec(
      stageVs,
    );
    if (defMatch?.[1] === undefined) break;
    expr = defMatch[1].trim();
  }
  const m = /^(position|normal|uv)(?:\.([xyzwrgba]{1,4}))?$/.exec(expr);
  if (m === null) return undefined;
  const base = m[1] === 'position' ? 'pos' : (m[1] as string);
  const swz = m[2];
  return swz !== undefined ? `${base}.${swz}` : base;
}

function extractMainDeclaredVaryings(
  vsWgsl: string,
  vsVaryingsStruct: string | undefined,
): Map<string, { readonly type: string; readonly rhs?: string | undefined }> {
  const out = new Map<string, { readonly type: string; readonly rhs?: string | undefined }>();
  if (vsVaryingsStruct === undefined) return out;
  const fieldRe = /(\w+)\s*:\s*([\w<>]+)\s*,?/g;
  const bodyMatch = /\{([\s\S]*)\}/.exec(vsVaryingsStruct);
  const body = bodyMatch?.[1] ?? '';
  for (const m of body.matchAll(fieldRe)) {
    const name = m[1] as string;
    const type = m[2] as string;
    if (name === 'Vertex') continue;
    const assignRe = new RegExp(`varyings\\.${name}\\s*=\\s*([^;]+);`);
    const rhs = assignRe.exec(vsWgsl)?.[1]?.trim();
    out.set(name, { type, ...(rhs !== undefined ? { rhs } : {}) });
  }
  return out;
}

export type SharedVaryingResolver = (
  pName: string,
  pType: string,
  interpRaw: string | undefined,
  stageVs: string,
) => string | undefined;

export function buildFragmentEvalFunction(
  fsWgsl: string,
  vsWgsl: string,
  fsLoaderBody: string,
  identRewrites: readonly (readonly [string, string])[],
  fnName = 'forgeax_tsl_eval',
  outStructName = 'ForgeaxTslOut',
  sharedVaryingResolver?: SharedVaryingResolver,
): ExtractedFragmentEval {
  const fnMatch = /@fragment\s+fn\s+main\s*\(([\s\S]*?)\)\s*->\s*\w+\s*\{([\s\S]*)\}\s*$/.exec(
    fsWgsl,
  );
  if (fnMatch === null) {
    throw new Error('Failed to extract @fragment fn main from WGSLNodeBuilder output');
  }
  const rawParams = fnMatch[1] ?? '';
  let body = fnMatch[2] ?? '';
  body = applyIdentRewrites(body, identRewrites);

  const formalParams: string[] = [];
  const callArgs: string[] = [];
  const extraVaryings: Kernel4BglCustomVarying[] = [];
  const needsLocalPos = { value: false };
  const needsDerivTb = { value: false };
  const needsViewDir = { value: false };
  const paramRe =
    /@(?:location\(\s*\d+\s*\)|builtin\(\s*(\w+)\s*\))\s*(?:@interpolate\(\s*([^)]+)\s*\)\s*)?(\w+)\s*:\s*([\w<>]+)/g;
  for (const m of rawParams.matchAll(paramRe)) {
    const builtinName = m[1];
    const interpRaw = m[2]?.trim();
    const pName = m[3] as string;
    const pType = m[4] as string;
    formalParams.push(`${pName}: ${pType}`);
    if (builtinName === 'position') {
      callArgs.push('in.pos');
    } else if (builtinName === 'front_facing') {
      callArgs.push('is_front');
    } else {
      const mapped =
        mapBuiltinVaryingExpr(pName, needsLocalPos, needsDerivTb, needsViewDir) ??
        mapSimpleNodeVaryingExpr(pName, pType, vsWgsl, needsLocalPos) ??
        sharedVaryingResolver?.(pName, pType, interpRaw, vsWgsl);
      if (mapped !== undefined) {
        callArgs.push(mapped);
      } else {
        if (extraVaryings.length >= 16) {
          throw new Error(`exceeded 16 custom vertex varyings (${pName})`);
        }
        const needsFlat =
          interpRaw !== undefined ||
          pType === 'u32' ||
          pType === 'i32' ||
          pType.includes('<u32>') ||
          pType.includes('<i32>');
        extraVaryings.push({
          name: pName,
          type: pType,
          ...(needsFlat ? { interpolate: interpRaw ?? 'flat' } : {}),
        });
        callArgs.push(`in.${pName}`);
      }
    }
  }

  const fnWgsl = /* wgsl */ `fn ${fnName}(${formalParams.join(', ')}) -> ${outStructName} {
  var output : ${outStructName};
${fsLoaderBody}
${body}
}`;
  return {
    fnWgsl,
    callArgs,
    needsLocalPos: needsLocalPos.value,
    needsDerivTb: needsDerivTb.value,
    needsViewDir: needsViewDir.value,
    extraVaryings,
  };
}

function extractVsVaryingsStruct(vsWgsl: string): string | undefined {
  const structMatch = /struct\s+VaryingsStruct\s*\{([\s\S]*?)\};/.exec(vsWgsl);
  if (structMatch === null) return undefined;
  const cleanedFields = (structMatch[1] ?? '')
    .replace(/@location\(\s*\d+\s*\)/g, '')
    .replace(/@interpolate\([^)]*\)/g, '')
    .replace(/@builtin\([^)]*\)/g, '');
  return `struct ForgeaxTslVsVaryings {\n${cleanedFields}\n};`;
}

const DEAD_VS_SCRATCH_VAR_RE =
  /^(?:VERTEX_\w+|modelViewMatrix|v_positionView|v_normalViewGeometry|normalViewGeometry|positionLocal|normalLocal)$/;

function isDeadVsStatementLine(
  line: string,
  index: number,
  lines: readonly string[],
  keepVaryings: ReadonlySet<string>,
): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !trimmed.endsWith(';')) return false;
  const varyAssign = /^varyings\.(\w+)\s*=/.exec(trimmed);
  if (varyAssign !== null) {
    const field = varyAssign[1] as string;
    if (keepVaryings.has(field)) return false;
    const readRe = new RegExp(`\\bvaryings\\.${field}\\b`);
    for (let j = 0; j < lines.length; j++) {
      if (j !== index && readRe.test(lines[j] as string)) return false;
    }
    return true;
  }
  const letAssign = /^let\s+(\w+)\s*(?::[^=]+)?=/.exec(trimmed);
  const varAssign = letAssign === null ? /^(\w+)\s*=/.exec(trimmed) : null;
  const ident = letAssign?.[1] ?? varAssign?.[1];
  if (ident === undefined) return false;
  if (letAssign === null && !DEAD_VS_SCRATCH_VAR_RE.test(ident)) return false;
  const identRe = new RegExp(`\\b${ident}\\b`);
  for (let j = 0; j < lines.length; j++) {
    if (j !== index && identRe.test(lines[j] as string)) return false;
  }
  return true;
}

function stripDeadVertexVaryingStatements(body: string, keepVaryings: ReadonlySet<string>): string {
  const lines = body.split('\n');
  for (let pass = 0; pass < 8; pass++) {
    let removed = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (isDeadVsStatementLine(lines[i] as string, i, lines, keepVaryings)) {
        lines[i] = '';
        removed = true;
      }
    }
    if (!removed) break;
  }
  return lines.join('\n');
}

function buildVertexVaryingsEvalFunction(
  vsWgsl: string,
  vsLoaderBody: string,
  identRewrites: readonly (readonly [string, string])[],
  hasVsVaryingsStruct: boolean,
  extraVaryings: readonly Kernel4BglCustomVarying[],
  customAttrPrologue = '',
): string | undefined {
  const fnMatch = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->\s*\w+\s*\{([\s\S]*)\}\s*$/.exec(
    vsWgsl,
  );
  if (!hasVsVaryingsStruct || fnMatch === null) return undefined;
  const keepVaryings = new Set(extraVaryings.map((v) => v.name));
  const fullBody = stripDeadVertexVaryingStatements(
    applyIdentRewrites(fnMatch[2] ?? '', identRewrites),
    keepVaryings,
  );
  return /* wgsl */ `fn forgeax_tsl_varyings(
  position: vec3<f32>,
  normal: vec3<f32>,
  uv: vec2<f32>,
  tangent: vec4<f32>,
  color: vec3<f32>,
  instanceIndex: u32,
  vertexIndex: u32,
  world_mat: mat4x4<f32>,
  normal_mat: mat3x3<f32>,
  obj_ref_val: f32,
) -> ForgeaxTslVsVaryings {
  var varyings : ForgeaxTslVsVaryings;
${customAttrPrologue}${vsLoaderBody}
${fullBody}
}`;
}

function resolveVertexPositionDeformBindings(
  deformStmts: string,
  localVarLines: string[],
  usesVaryingsPos: boolean,
  hasPositionLocalVar: boolean,
  hasNormalLocalVar: boolean,
): { readonly initNormal: string; readonly retPos: string; readonly retNormal: string } {
  const usesBarePos = !usesVaryingsPos || /(?<!\.)\bpositionLocal\b/.test(deformStmts);
  const hasLocalPosDecl =
    hasPositionLocalVar || localVarLines.some((l) => /\bvar\s+positionLocal\b/.test(l));
  if (usesBarePos && !hasLocalPosDecl) {
    localVarLines.push('  var positionLocal : vec3<f32>;');
  }
  const usesVaryingsNormal = /\bvaryings\.normalLocal\b/.test(deformStmts);
  const usesBareNormal =
    !usesVaryingsNormal &&
    (hasNormalLocalVar ||
      localVarLines.some((l) => /\bvar\s+normalLocal\b/.test(l)) ||
      /(?<!\.)\bnormalLocal\b/.test(deformStmts));
  const hasLocalNormDecl =
    hasNormalLocalVar || localVarLines.some((l) => /\bvar\s+normalLocal\b/.test(l));
  if (usesBareNormal && !hasLocalNormDecl) {
    localVarLines.push('  var normalLocal : vec3<f32>;');
  }
  const initNormal = usesVaryingsNormal
    ? /\bvaryings\.normalLocal\s*=\s*normal\s*;/.test(deformStmts)
      ? ''
      : '  varyings.normalLocal = normal;\n'
    : usesBareNormal
      ? '  normalLocal = normal;\n'
      : '';
  const retPos = usesVaryingsPos ? 'varyings.positionLocal' : 'positionLocal';
  const retNormal = usesVaryingsNormal
    ? 'varyings.normalLocal'
    : usesBareNormal
      ? 'normalLocal'
      : 'normal';
  return { initNormal, retPos, retNormal };
}

function buildVertexPositionEvalFunction(
  vsWgsl: string,
  vsLoaderBody: string,
  identRewrites: readonly (readonly [string, string])[],
  hasPositionLocalVar: boolean,
  hasNormalLocalVar: boolean,
  hasVsVaryingsStruct: boolean,
  customAttrPrologue = '',
): string | undefined {
  const fnMatch = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->\s*\w+\s*\{([\s\S]*)\}\s*$/.exec(
    vsWgsl,
  );
  if (fnMatch === null) return undefined;
  const fullBody = fnMatch[2] ?? '';
  const varyingsPosIdx = fullBody.indexOf('varyings.positionLocal = position;');
  const barePosIdx = fullBody.indexOf('positionLocal = position;');
  const usesVaryingsPos = varyingsPosIdx >= 0;
  const startIdx = usesVaryingsPos ? varyingsPosIdx : barePosIdx;
  if (startIdx < 0) return undefined;
  const localVarLines: string[] = [];
  if (hasVsVaryingsStruct) {
    localVarLines.push('  var varyings : ForgeaxTslVsVaryings;');
  }
  const headerSlice = fullBody.slice(0, startIdx);
  for (const m of headerSlice.matchAll(/^\s*(var\s+\w+\s*:\s*[^;]+;)/gm)) {
    localVarLines.push(`  ${m[1] as string}`);
  }
  const afterStart = fullBody.slice(startIdx);
  // Never truncate before the final positionLocal/normalLocal deformation statement:
  // when `positionNode` reads `positionWorld`, Three.js emits an intermediate
  // `varyings.v_positionWorld = ...` before writing the displaced `positionLocal`.
  let minEndIdx = 0;
  const assignRe = /(?:varyings\.)?(?:positionLocal|normalLocal)\s*=\s*[^;]+;/g;
  let assignMatch = assignRe.exec(afterStart);
  while (assignMatch !== null) {
    minEndIdx = assignMatch.index + assignMatch[0].length;
    assignMatch = assignRe.exec(afterStart);
  }
  const stopMarkers = [
    'varyings.v_positionWorld',
    'modelViewMatrix =',
    'let VERTEX_nodeConst',
    'varyings.builtinClipSpace',
  ];
  let stopIdx = afterStart.length;
  for (let i = 0; i < stopMarkers.length; i++) {
    const pos = afterStart.indexOf(stopMarkers[i] as string, minEndIdx);
    if (pos >= 0 && pos < stopIdx) stopIdx = pos;
  }
  const deformStmts = applyIdentRewrites(afterStart.slice(0, stopIdx), identRewrites);
  const { initNormal, retPos, retNormal } = resolveVertexPositionDeformBindings(
    deformStmts,
    localVarLines,
    usesVaryingsPos,
    hasPositionLocalVar,
    hasNormalLocalVar,
  );
  const localDeclBlock = localVarLines.length > 0 ? `${localVarLines.join('\n')}\n` : '';
  return /* wgsl */ `struct ForgeaxTslVsPos {
  pos: vec3<f32>,
  normal: vec3<f32>,
};
fn forgeax_tsl_position(
  position: vec3<f32>,
  normal: vec3<f32>,
  uv: vec2<f32>,
  tangent: vec4<f32>,
  color: vec3<f32>,
  instanceIndex: u32,
  vertexIndex: u32,
  world_mat: mat4x4<f32>,
  normal_mat: mat3x3<f32>,
  obj_ref_val: f32,
) -> ForgeaxTslVsPos {
${localDeclBlock}${customAttrPrologue}${vsLoaderBody}
${initNormal}${deformStmts}
  return ForgeaxTslVsPos(${retPos}, ${retNormal});
}`;
}

function buildVertexClipEvalFunction(
  vsWgsl: string,
  vsLoaderBody: string,
  identRewrites: readonly (readonly [string, string])[],
  hasVsVaryingsStruct: boolean,
  customAttrPrologue = '',
): string | undefined {
  const fnMatch = /@vertex\s+fn\s+main\s*\(([\s\S]*?)\)\s*->\s*\w+\s*\{([\s\S]*)\}\s*$/.exec(
    vsWgsl,
  );
  if (!hasVsVaryingsStruct || fnMatch === null) return undefined;
  const rewrittenBody = applyIdentRewrites(fnMatch[2] ?? '', identRewrites).replace(
    /return\s+varyings\s*;/,
    'return varyings.builtinClipSpace;',
  );
  if (!rewrittenBody.includes('varyings.builtinClipSpace')) return undefined;
  return /* wgsl */ `fn forgeax_tsl_vertex_clip(
  position: vec3<f32>,
  normal: vec3<f32>,
  uv: vec2<f32>,
  tangent: vec4<f32>,
  color: vec3<f32>,
  instanceIndex: u32,
  vertexIndex: u32,
  world_mat: mat4x4<f32>,
  normal_mat: mat3x3<f32>,
  obj_ref_val: f32,
) -> vec4<f32> {
  var varyings : ForgeaxTslVsVaryings;
${customAttrPrologue}${vsLoaderBody}
${rewrittenBody}
}`;
}

function buildCustomSurfaceHelperParts(
  slots: AuthoredSlotMap,
  decls: ExtractedDeclarations,
  resMapped: MappedResourcesResult,
  uniforms: UniformPackPlan,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsVaryingsStruct: string | undefined,
  vsPosFn: string | undefined,
  vsClipFn: string | undefined,
  vsVarFn: string | undefined,
  customLighting?: CompiledCustomLightingModel,
): string {
  const rewrittenHelpers = Array.from(decls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, resMapped.identRewrites),
  );
  const helperParts: string[] = [];
  if (slots.iridescenceSlot >= 0) {
    helperParts.push(FORGEAX_IRIDESCENCE_HELPER_WGSL);
  }
  if (fragEval.needsDerivTb || customLighting?.needsDerivTb === true) {
    helperParts.push(FORGEAX_DERIV_TB_HELPER_WGSL);
  }
  if (fragEval.needsViewDir || customLighting?.needsViewDir === true) {
    helperParts.push(FORGEAX_VIEW_DIR_HELPER_WGSL);
  }
  for (const [sName, sDef] of decls.structs) {
    if (!resMapped.hoistedStructNames.has(sName)) {
      helperParts.push(sDef);
    }
  }
  helperParts.push(
    ...uniforms.privateUniformDecls,
    ...decls.privVars.values(),
    ...rewrittenHelpers,
    fragEval.fnWgsl,
  );
  if (customLighting !== undefined && customLighting.helperWgsl.length > 0) {
    helperParts.push(customLighting.helperWgsl);
  }
  if (
    vsVaryingsStruct !== undefined &&
    (vsPosFn !== undefined || vsClipFn !== undefined || vsVarFn !== undefined)
  ) {
    helperParts.push(vsVaryingsStruct);
  }
  if (vsPosFn !== undefined) helperParts.push(vsPosFn);
  if (vsClipFn !== undefined) helperParts.push(vsClipFn);
  if (vsVarFn !== undefined) helperParts.push(vsVarFn);
  return helperParts.join('\n');
}

function buildCustomSurfaceVsHooks(
  skinned: boolean,
  passVertexIndex: boolean,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsPosFn: string | undefined,
  vsClipFn: string | undefined,
  vsVarFn: string | undefined,
  directVaryingExprs?: ReadonlyMap<string, string>,
): {
  readonly vsDeformWgsl?: string;
  readonly vsClipOverrideWgsl?: string;
  readonly vsExtraVaryingsWgsl?: string;
} {
  const vidxExpr = passVertexIndex ? 'vertex_idx' : '0u';
  const transformMat = skinned ? 'skin_mat' : 'obj.world';
  const vsDeformWgsl =
    vsPosFn !== undefined
      ? [
          `  let _tsl_vcol = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, tangent.w > 1.5);`,
          `  let _tsl_nmat = mat3x3<f32>(${transformMat}[0].xyz, ${transformMat}[1].xyz, ${transformMat}[2].xyz);`,
          `  let _tsl_inst = u32(max(obj.params1.x, 0.0) + 0.5);`,
          `  let _tsl_pos_out = forgeax_tsl_position(pos, normal, uv, tangent, _tsl_vcol, _tsl_inst, ${vidxExpr}, ${transformMat}, _tsl_nmat, obj.params1.y);`,
          `  local_pos = _tsl_pos_out.pos;`,
          `  local_n = _tsl_pos_out.normal;`,
        ].join('\n')
      : undefined;
  const vsClipOverrideWgsl =
    vsClipFn !== undefined
      ? [
          `  let _tsl_cvcol = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, tangent.w > 1.5);`,
          `  let _tsl_cnmat = mat3x3<f32>(${transformMat}[0].xyz, ${transformMat}[1].xyz, ${transformMat}[2].xyz);`,
          `  let _tsl_cinst = u32(max(obj.params1.x, 0.0) + 0.5);`,
          `  out.pos = forgeax_tsl_vertex_clip(pos, normal, uv, tangent, _tsl_cvcol, _tsl_cinst, ${vidxExpr}, ${transformMat}, _tsl_cnmat, obj.params1.y);`,
        ].join('\n')
      : undefined;
  let vsExtraVaryingsWgsl: string | undefined;
  if (vsVarFn !== undefined) {
    vsExtraVaryingsWgsl = [
      `  let _tsl_vvcol = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, tangent.w > 1.5);`,
      `  let _tsl_vnmat = mat3x3<f32>(${transformMat}[0].xyz, ${transformMat}[1].xyz, ${transformMat}[2].xyz);`,
      `  let _tsl_vinst = u32(max(obj.params1.x, 0.0) + 0.5);`,
      `  let _tsl_vs_out = forgeax_tsl_varyings(pos, normal, uv, tangent, _tsl_vvcol, _tsl_vinst, ${vidxExpr}, ${transformMat}, _tsl_vnmat, obj.params1.y);`,
      ...fragEval.extraVaryings.map((v) => {
        const directExpr = directVaryingExprs?.get(v.name);
        return directExpr !== undefined
          ? `  out.${v.name} = ${directExpr};`
          : `  out.${v.name} = _tsl_vs_out.${v.name};`;
      }),
    ].join('\n');
  } else if (directVaryingExprs !== undefined && directVaryingExprs.size > 0) {
    const directLines: string[] = [];
    for (let i = 0; i < fragEval.extraVaryings.length; i++) {
      const v = fragEval.extraVaryings[i] as Kernel4BglCustomVarying;
      const directExpr = directVaryingExprs.get(v.name);
      if (directExpr !== undefined) {
        directLines.push(`  out.${v.name} = ${directExpr};`);
      }
    }
    if (directLines.length > 0) {
      vsExtraVaryingsWgsl = directLines.join('\n');
    }
  }
  return {
    ...(vsDeformWgsl === undefined ? {} : { vsDeformWgsl }),
    ...(vsClipOverrideWgsl === undefined ? {} : { vsClipOverrideWgsl }),
    ...(vsExtraVaryingsWgsl === undefined ? {} : { vsExtraVaryingsWgsl }),
  };
}

function buildCustomLightingSurfaceHooks(
  slots: AuthoredSlotMap,
  customLighting: CompiledCustomLightingModel | undefined,
): {
  readonly fsDirectLightingPreLoopWgsl?: string;
  readonly fsDirectLightingDeltaWgsl?: string;
  readonly fsIndirectLightingWgsl?: string;
  readonly fsFinishLightingWgsl?: string;
} {
  const fsIndirectLightingWgsl = buildNodeSlotIndirectLightingWgsl(
    slots,
    customLighting?.fsIndirectLightingWgsl,
  );
  const fsFinishLightingWgsl = buildNodeSlotFinishLightingWgsl(
    slots,
    customLighting?.fsFinishLightingWgsl,
  );
  return {
    ...(customLighting?.fsDirectLightingPreLoopWgsl === undefined
      ? {}
      : { fsDirectLightingPreLoopWgsl: customLighting.fsDirectLightingPreLoopWgsl }),
    ...(customLighting?.fsDirectLightingDeltaWgsl === undefined
      ? {}
      : { fsDirectLightingDeltaWgsl: customLighting.fsDirectLightingDeltaWgsl }),
    ...(fsIndirectLightingWgsl === undefined ? {} : { fsIndirectLightingWgsl }),
    ...(fsFinishLightingWgsl === undefined ? {} : { fsFinishLightingWgsl }),
  };
}

function needsCustomGBufferShader(
  slots: AuthoredSlotMap,
  resMapped: MappedResourcesResult,
  alphaTestActive: boolean,
): boolean {
  return (
    slots.hasColor ||
    slots.normalSlot >= 0 ||
    slots.hasRoughness ||
    slots.hasMetalness ||
    slots.hasAo ||
    slots.hasCustomFrag ||
    slots.hasPosition ||
    slots.hasVertexClip ||
    alphaTestActive ||
    resMapped.hijackedStdSlots.some(Boolean)
  );
}

function applySurfaceReverseZDepthCompat(
  rawHelperWgsl: string,
  resMapped: MappedResourcesResult,
): string {
  const sanitizedWgsl = foldConstantScreenDerivativesInWgsl(rawHelperWgsl);
  const viewportDepthVars = new Set<string>();
  for (let i = 0; i < resMapped.textureBindings.length; i++) {
    const tb = resMapped.textureBindings[i] as DirectNodeSurfaceTextureBinding;
    if (tb.viewportKind === 'depth') viewportDepthVars.add(wgslIdentForSlot(tb.slot));
  }
  const hasCmpSampler =
    resMapped.customMaterialLayout?.some((e) => e.kind === 'sampler-comparison') === true;
  if (viewportDepthVars.size === 0 && !hasCmpSampler) return sanitizedWgsl;
  return restoreStandardZInWgsl(sanitizedWgsl, {
    ...(viewportDepthVars.size > 0 ? { depthValueVars: viewportDepthVars } : {}),
    ...(hasCmpSampler ? { shadowCompareSamplers: DIRECT_TSL_CMP_SAMPLERS } : {}),
  });
}

function adaptDeferredGbufferCustomWgsl(rawWgsl: string): string {
  return rawWgsl
    .replace('  let alpha = clamp(', '  var alpha = clamp(')
    .replace(
      '  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));',
      '  var alpha_cutoff = u_mat.pbr_params.z;\n  var emissive = u_mat.emissive_occ.rgb * emissive_tex;\n  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));',
    )
    .replace('  let emissive = u_mat.emissive_occ.rgb * emissive_tex;\n', '');
}

function isTslForwardOnlyInDeferred(
  slots: AuthoredSlotMap,
  customLighting: CompiledCustomLightingModel | undefined,
  lightsOverrideExtraSlot: number | undefined,
): boolean {
  return (
    slots.unlit ||
    slots.hasCustomFrag ||
    customLighting !== undefined ||
    lightsOverrideExtraSlot !== undefined ||
    slots.envSlot >= 0 ||
    slots.receivedShadowSlot0 >= 0 ||
    slots.sheenSlot >= 0 ||
    slots.iridescenceSlot >= 0 ||
    slots.clearcoatSlot >= 0 ||
    slots.anisoSlot >= 0 ||
    slots.specularSlot >= 0 ||
    slots.hasBackdrop ||
    slots.hasTransmissionNode
  );
}

function buildOptionalTslDepthPrepassWgsl(
  diagPrefix: string,
  skinned: boolean,
  slots: AuthoredSlotMap,
  alphaTestActive: boolean,
  passVertexIndex: boolean,
  extraVec4Count: number,
  extraGroup1BindingsWgsl: string | undefined,
  helperWgsl: string,
  vsDeformWgsl: string | undefined,
): string | undefined {
  if (
    !slots.hasPosition ||
    slots.hasVertexClip ||
    alphaTestActive ||
    passVertexIndex ||
    vsDeformWgsl === undefined ||
    /\bt_(?:normal|metallic_roughness|emissive)\b/.test(helperWgsl) ||
    /\bvertexIndex\b/.test(vsDeformWgsl)
  ) {
    return undefined;
  }
  return `${diagPrefix}${buildForwardDepthPrepassCustomWgsl({
    skinned,
    extraVec4Count,
    ...(extraGroup1BindingsWgsl === undefined ? {} : { extraGroup1BindingsWgsl }),
    helperWgsl,
    vsDeformWgsl,
  })}`;
}

function buildOptionalTslGbufferWgsls(
  diagPrefix: string,
  surfaceOptions: Parameters<typeof buildKernel4BglCustomSurfaceWgsl>[0],
  slots: AuthoredSlotMap,
  resMapped: MappedResourcesResult,
  alphaTestActive: boolean,
  forwardOnlyInDeferred: boolean,
): { readonly gbufferWgsl: string | undefined; readonly deferredGbufferWgsl: string | undefined } {
  if (!needsCustomGBufferShader(slots, resMapped, alphaTestActive)) {
    return { gbufferWgsl: undefined, deferredGbufferWgsl: undefined };
  }
  const gbufferOptions = {
    ...surfaceOptions,
    skipStdSamples: {
      albedo: resMapped.hijackedStdSlots[0],
      normal: resMapped.hijackedStdSlots[1],
      mr: resMapped.hijackedStdSlots[2],
      occlusion: resMapped.hijackedStdSlots[4],
    },
  };
  const gbufferWgsl = `${diagPrefix}${buildKernel4BglCustomGBufferWgsl(gbufferOptions)}`;
  const deferredGbufferWgsl = forwardOnlyInDeferred
    ? undefined
    : adaptDeferredGbufferCustomWgsl(
        `${diagPrefix}${buildKernel4BglCustomDeferredGbufferWgsl(gbufferOptions)}`,
      );
  return { gbufferWgsl, deferredGbufferWgsl };
}

function canEmitTslScreenShadowWgsl(
  skinned: boolean,
  forwardOnlyInDeferred: boolean,
  hasVertexClip: boolean,
  passVertexIndex: boolean,
  extraVaryingCount: number,
  helperWgsl: string,
  vsDeformWgsl: string | undefined,
  fsSurfaceWgsl: string,
): boolean {
  if (
    skinned ||
    forwardOnlyInDeferred ||
    hasVertexClip ||
    passVertexIndex ||
    extraVaryingCount > 0
  ) {
    return false;
  }
  if (vsDeformWgsl !== undefined && /\bvertex_index\b/.test(vsDeformWgsl)) return false;
  return (
    !fsSurfaceWgsl.includes('in.obj_params') &&
    !fsSurfaceWgsl.includes('in.obj_meta.w') &&
    !helperWgsl.includes('in.obj_params') &&
    !helperWgsl.includes('in.obj_meta.w')
  );
}

function buildOptionalTslScreenShadowWgsl(
  diagPrefix: string,
  skinned: boolean,
  forwardOnlyInDeferred: boolean,
  slots: AuthoredSlotMap,
  passVertexIndex: boolean,
  extraVaryingCount: number,
  extraVec4Count: number,
  extraGroup1BindingsWgsl: string | undefined,
  helperWgsl: string,
  vsDeformWgsl: string | undefined,
  fsSurfaceWgsl: string,
): string | undefined {
  if (
    !canEmitTslScreenShadowWgsl(
      skinned,
      forwardOnlyInDeferred,
      slots.hasVertexClip,
      passVertexIndex,
      extraVaryingCount,
      helperWgsl,
      vsDeformWgsl,
      fsSurfaceWgsl,
    )
  ) {
    return undefined;
  }
  return `${diagPrefix}${buildForwardScreenShadowReceiverWgsl({
    extraVec4Count,
    ...(extraGroup1BindingsWgsl === undefined ? {} : { extraGroup1BindingsWgsl }),
    helperWgsl,
    ...(vsDeformWgsl === undefined ? {} : { vsDeformWgsl }),
    fsSurfaceWgsl,
  })}`;
}

function buildCustomSurfaceKernelOptions(
  skinned: boolean,
  passVertexIndex: boolean,
  slots: AuthoredSlotMap,
  resMapped: MappedResourcesResult,
  uniforms: UniformPackPlan,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  helperWgsl: string,
  vsHooks: ReturnType<typeof buildCustomSurfaceVsHooks>,
  fsSurfaceWgsl: string,
  fsSpecularOverrideWgsl: string | undefined,
  customLighting: CompiledCustomLightingModel | undefined,
  lightsOverrideExtraSlot: number | undefined,
): Parameters<typeof buildKernel4BglCustomSurfaceWgsl>[0] {
  return {
    skinned,
    extraVec4Count: uniforms.extraVec4Count,
    ...(resMapped.extraGroup1BindingsWgsl === undefined
      ? {}
      : { extraGroup1BindingsWgsl: resMapped.extraGroup1BindingsWgsl }),
    helperWgsl,
    ...vsHooks,
    ...(fragEval.extraVaryings.length === 0 ? {} : { extraVaryings: fragEval.extraVaryings }),
    fsSurfaceWgsl,
    ...(fsSpecularOverrideWgsl === undefined ? {} : { fsSpecularOverrideWgsl }),
    ...buildCustomLightingSurfaceHooks(slots, customLighting),
    unlit: slots.unlit,
    passLocalPos: fragEval.needsLocalPos || customLighting?.needsLocalPos === true,
    ...(passVertexIndex ? { passVertexIndex: true } : {}),
    customObjectParamsXY: true,
    ...(lightsOverrideExtraSlot === undefined ? {} : { lightsOverrideExtraSlot }),
  };
}

function isTslAlphaTestActive(slots: AuthoredSlotMap, materialAlphaTest: number): boolean {
  if (slots.hasAlphaTest || slots.hasMask || slots.hasCastShadow) return true;
  return materialAlphaTest > 0 && (slots.hasOpacity || slots.hasPosition || slots.hasVertexClip);
}

function buildOptionalTslShadowWgsl(
  diagPrefix: string,
  surfaceOptions: Parameters<typeof buildKernel4BglCustomSurfaceWgsl>[0],
  slots: AuthoredSlotMap,
  alphaTestActive: boolean,
  fsSurfaceWgsl: string,
): string | undefined {
  const needsCustomShadow = slots.hasPosition || slots.hasVertexClip || alphaTestActive;
  if (!needsCustomShadow) return undefined;
  const fsShadowWgsl =
    slots.hasCastShadow && slots.castShadowSlot >= 0
      ? buildCastShadowSlotWgsl(fsSurfaceWgsl, slots.castShadowSlot)
      : fsSurfaceWgsl;
  return `${diagPrefix}${buildKernel4BglCustomShadowWgsl({
    ...surfaceOptions,
    alphaTest: alphaTestActive,
    fsShadowWgsl,
  })}`;
}

function assembleCustomSurfaceWgsl(
  skinned: boolean,
  materialAlphaTest: number,
  materialTransparent: boolean,
  materialAlphaHash: boolean,
  slots: AuthoredSlotMap,
  decls: ExtractedDeclarations,
  resMapped: MappedResourcesResult,
  uniforms: UniformPackPlan,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsVaryingsStruct: string | undefined,
  vsPosFn: string | undefined,
  vsClipFn: string | undefined,
  vsVarFn: string | undefined,
  customLighting?: CompiledCustomLightingModel,
  lightsOverrideExtraSlot?: number,
  directVaryingExprs?: ReadonlyMap<string, string>,
): {
  readonly wgsl: string;
  readonly shadowWgsl?: string | undefined;
  readonly shadowHasFragment: boolean;
  readonly gbufferWgsl?: string | undefined;
  readonly deferredGbufferWgsl?: string | undefined;
  readonly screenShadowWgsl?: string | undefined;
  readonly depthPrepassWgsl?: string | undefined;
  readonly forwardOnlyInDeferred: boolean;
  readonly hasNodeTransmission: boolean;
} {
  const helperWgsl = applySurfaceReverseZDepthCompat(
    buildCustomSurfaceHelperParts(
      slots,
      decls,
      resMapped,
      uniforms,
      fragEval,
      vsVaryingsStruct,
      vsPosFn,
      vsClipFn,
      vsVarFn,
      customLighting,
    ),
    resMapped,
  );
  const passVertexIndex = resMapped.customVertAttrBinding !== undefined;
  const vsHooks = buildCustomSurfaceVsHooks(
    skinned,
    passVertexIndex,
    fragEval,
    vsPosFn,
    vsClipFn,
    vsVarFn,
    directVaryingExprs,
  );
  const seedDiffuseColor = decls.privVars.has('DiffuseColor');
  const fsSurfaceWgsl = buildFsSurfaceAssignments(
    slots,
    fragEval.callArgs,
    resMapped.hijackedStdSlots,
    seedDiffuseColor,
  );
  const fsSpecularOverrideWgsl = buildFsSpecularOverrideWgsl(slots);
  const canDiscardInSurface =
    slots.hasAlphaTest ||
    slots.hasMask ||
    materialAlphaTest > 0 ||
    materialAlphaHash ||
    fsSurfaceWgsl.includes('discard;');
  const surfaceOptions = {
    ...buildCustomSurfaceKernelOptions(
      skinned,
      passVertexIndex,
      slots,
      resMapped,
      uniforms,
      fragEval,
      helperWgsl,
      vsHooks,
      fsSurfaceWgsl,
      fsSpecularOverrideWgsl,
      customLighting,
      lightsOverrideExtraSlot,
    ),
    opaqueNoDiscard: !materialTransparent && !canDiscardInSurface,
    noTransparentAerial: !materialTransparent,
  };
  const diagPrefix =
    decls.hasDerivativeDiag || customLighting?.hasDerivativeDiag === true
      ? 'diagnostic( off, derivative_uniformity );\n'
      : '';
  const wgsl = applyReceivedShadowWgslHook(
    `${diagPrefix}${buildKernel4BglCustomSurfaceWgsl(surfaceOptions)}`,
    slots,
  );
  const alphaTestActive = isTslAlphaTestActive(slots, materialAlphaTest);
  const shadowWgsl = buildOptionalTslShadowWgsl(
    diagPrefix,
    surfaceOptions,
    slots,
    alphaTestActive,
    fsSurfaceWgsl,
  );
  const forwardOnlyInDeferred = isTslForwardOnlyInDeferred(
    slots,
    customLighting,
    lightsOverrideExtraSlot,
  );
  const depthPrepassWgsl = buildOptionalTslDepthPrepassWgsl(
    diagPrefix,
    skinned,
    slots,
    alphaTestActive,
    passVertexIndex,
    uniforms.extraVec4Count,
    resMapped.extraGroup1BindingsWgsl,
    helperWgsl,
    vsHooks.vsDeformWgsl,
  );
  const { gbufferWgsl, deferredGbufferWgsl } = buildOptionalTslGbufferWgsls(
    diagPrefix,
    surfaceOptions,
    slots,
    resMapped,
    alphaTestActive,
    forwardOnlyInDeferred,
  );
  const screenShadowWgsl = buildOptionalTslScreenShadowWgsl(
    diagPrefix,
    skinned,
    forwardOnlyInDeferred,
    slots,
    passVertexIndex,
    fragEval.extraVaryings.length,
    uniforms.extraVec4Count,
    resMapped.extraGroup1BindingsWgsl,
    helperWgsl,
    vsHooks.vsDeformWgsl,
    fsSurfaceWgsl,
  );
  return {
    wgsl,
    shadowWgsl,
    shadowHasFragment: alphaTestActive,
    gbufferWgsl,
    deferredGbufferWgsl,
    screenShadowWgsl,
    depthPrepassWgsl,
    forwardOnlyInDeferred,
    hasNodeTransmission: slots.hasTransmissionNode || slots.hasBackdrop,
  };
}

function shouldSkipSurfaceUpdateNode(n: object, uniforms: UniformPackPlan): boolean {
  if (uniforms.extraUsedNodes.has(n)) return false;
  if (uniforms.skippedDeadNodes.has(n)) return true;
  if (!uniforms.usesCamera && uniforms.kernelOnlyCameraPosNodes.has(n)) return true;
  const uNode = n as ThreeUniformNodeLike & {
    readonly isUniformGroupNode?: boolean;
    readonly isUniformGroup?: boolean;
  };
  if (
    (uNode.isUniformGroupNode === true || uNode.isUniformGroup === true) &&
    typeof uNode.name === 'string' &&
    uniforms.skippedDeadGroupNames.has(uNode.name)
  ) {
    return true;
  }
  return isModelTransformNode(uNode) && uniforms.skippedDeadGroupNames.has('object');
}

export function filterSurfaceUpdateNodes(
  rawNodes: readonly unknown[],
  uniforms: UniformPackPlan,
): unknown[] {
  const updateNodes: unknown[] = [];
  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i];
    if (n === null || typeof n !== 'object') continue;
    if (shouldSkipSurfaceUpdateNode(n, uniforms)) continue;
    updateNodes.push(n);
  }
  return updateNodes;
}

interface FinalizedCompanionKeys {
  readonly shadowShaderKey: string | undefined;
  readonly gbufferShaderKey: string | undefined;
  readonly deferredGbufferShaderKey: string | undefined;
  readonly screenShadowShaderKey: string | undefined;
  readonly depthPrepassShaderKey: string | undefined;
}

function buildFinalizedCompanionShaderFields(
  assembled: ReturnType<typeof assembleCustomSurfaceWgsl>,
  keys: FinalizedCompanionKeys,
): Partial<DirectNodeSurfacePlan> {
  const shadowFields =
    assembled.shadowWgsl === undefined || keys.shadowShaderKey === undefined
      ? {}
      : {
          shadowShaderKey: keys.shadowShaderKey,
          shadowWgsl: assembled.shadowWgsl,
          shadowHasFragment: assembled.shadowHasFragment,
        };
  const gbufFields =
    assembled.gbufferWgsl === undefined || keys.gbufferShaderKey === undefined
      ? {}
      : {
          gbufferShaderKey: keys.gbufferShaderKey,
          gbufferWgsl: assembled.gbufferWgsl,
        };
  return {
    ...shadowFields,
    ...gbufFields,
    ...buildFinalizedWaveEShaderFields(assembled, keys),
  };
}

function buildFinalizedWaveEShaderFields(
  assembled: ReturnType<typeof assembleCustomSurfaceWgsl>,
  keys: FinalizedCompanionKeys,
): Partial<DirectNodeSurfacePlan> {
  return {
    ...(assembled.deferredGbufferWgsl === undefined || keys.deferredGbufferShaderKey === undefined
      ? {}
      : {
          deferredGbufferShaderKey: keys.deferredGbufferShaderKey,
          deferredGbufferWgsl: assembled.deferredGbufferWgsl,
        }),
    ...(assembled.screenShadowWgsl === undefined || keys.screenShadowShaderKey === undefined
      ? {}
      : {
          screenShadowShaderKey: keys.screenShadowShaderKey,
          screenShadowWgsl: assembled.screenShadowWgsl,
        }),
    ...(assembled.depthPrepassWgsl === undefined || keys.depthPrepassShaderKey === undefined
      ? {}
      : {
          depthPrepassShaderKey: keys.depthPrepassShaderKey,
          depthPrepassWgsl: assembled.depthPrepassWgsl,
        }),
    ...(assembled.forwardOnlyInDeferred ? { forwardOnlyInDeferred: true } : {}),
    ...(assembled.hasNodeTransmission ? { hasNodeTransmission: true } : {}),
  };
}

function hashCompanionSlot(
  stage: string,
  skinned: boolean,
  wgsl: string | undefined,
): string | undefined {
  if (wgsl === undefined) return undefined;
  return `three-wgsl-${stage}:${skinned ? 's' : 'r'}:${hashString(wgsl)}`;
}

function computeFinalizedCompanionKeys(
  skinned: boolean,
  assembled: ReturnType<typeof assembleCustomSurfaceWgsl>,
): FinalizedCompanionKeys {
  return {
    shadowShaderKey: hashCompanionSlot('shadow', skinned, assembled.shadowWgsl),
    gbufferShaderKey: hashCompanionSlot('gbuffer', skinned, assembled.gbufferWgsl),
    deferredGbufferShaderKey: hashCompanionSlot('dgbuffer', skinned, assembled.deferredGbufferWgsl),
    screenShadowShaderKey: hashCompanionSlot('fss', skinned, assembled.screenShadowWgsl),
    depthPrepassShaderKey: hashCompanionSlot('prepass', skinned, assembled.depthPrepassWgsl),
  };
}

function buildFinalizedResourceFields(
  resMapped: MappedResourcesResult,
): Partial<DirectNodeSurfacePlan> {
  return {
    ...(resMapped.customMaterialLayout === undefined
      ? {}
      : { customMaterialLayout: resMapped.customMaterialLayout }),
    ...(resMapped.primarySamplerSlot === undefined
      ? {}
      : { primarySamplerSlot: resMapped.primarySamplerSlot }),
    ...(resMapped.extraSamplerBindings === undefined
      ? {}
      : { extraSamplerBindings: resMapped.extraSamplerBindings }),
    ...(resMapped.customInstAttrBinding === undefined
      ? {}
      : { customInstAttrBinding: resMapped.customInstAttrBinding }),
    ...(resMapped.customVertAttrBinding === undefined
      ? {}
      : { customVertAttrBinding: resMapped.customVertAttrBinding }),
    ...(resMapped.textureBindings.some((tb) => tb.viewportKind === 'depth')
      ? { usesViewportDepth: true }
      : {}),
    ...(resMapped.textureBindings.some((tb) => tb.viewportKind === 'color')
      ? { usesViewportColor: true }
      : {}),
  };
}

function finalizeDirectNodeSurfacePlan(params: {
  readonly material: Material;
  readonly bridgeMat: Material;
  readonly skinned: boolean;
  readonly attrSignature: string;
  readonly assembled: ReturnType<typeof assembleCustomSurfaceWgsl>;
  readonly resMapped: MappedResourcesResult;
  readonly uniforms: UniformPackPlan;
  readonly rawUpdateNodes: readonly unknown[];
  readonly host: ThreeWgslBuilderHost;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly mesh: Mesh;
  readonly lightsOverrideExtraSlot?: number | undefined;
}): DirectNodeSurfacePlan {
  const { material, bridgeMat, skinned, assembled, resMapped, uniforms, host } = params;
  const wgsl = assembled.wgsl;
  const companionKeys = computeFinalizedCompanionKeys(skinned, assembled);
  const updateNodes = filterSurfaceUpdateNodes(params.rawUpdateNodes, uniforms);
  const flatUniformPlan = compileFlatUniformPlan(
    updateNodes,
    uniforms.uniformSources,
    uniforms.extraUsedNodes,
    resMapped.textureUniformSources,
    bridgeMat,
    uniforms.extraVec4Count,
    material,
  );
  const frame = new NodeFrame();
  frame.renderer = host.renderer as never;
  frame.scene = params.scene as never;
  frame.camera = params.camera as never;
  frame.object = params.mesh as never;
  frame.material = material as never;

  return {
    shaderKey: `three-wgsl-surface:${skinned ? 's' : 'r'}:${hashString(wgsl)}`,
    attrSignature: params.attrSignature,
    wgsl,
    ...buildFinalizedCompanionShaderFields(assembled, companionKeys),
    ...buildFinalizedResourceFields(resMapped),
    extraVec4Count: uniforms.extraVec4Count,
    textureBindings: resMapped.textureBindings,
    maxTextureSlot: resMapped.maxTextureSlot,
    storageBindings: resMapped.storageBindings,
    reflectors: resMapped.reflectors,
    ...(params.lightsOverrideExtraSlot === undefined
      ? {}
      : { lightsOverrideExtraSlot: params.lightsOverrideExtraSlot }),
    ...(uniforms.objectRefProp === undefined ? {} : { objectRefProp: uniforms.objectRefProp }),
    usesFrameTime: uniforms.usesFrameTime,
    usesCamera: uniforms.usesCamera,
    rootsSnapshot: snapshotSurfaceRoots(material),
    host,
    frame,
    updateNodes,
    uniformSources: uniforms.uniformSources,
    ...(flatUniformPlan === undefined ? {} : { flatUniformPlan }),
  };
}

function buildRawVertexEvalFunctions(
  slots: AuthoredSlotMap,
  vsWgsl: string,
  loaderPlaceholder: string,
  identRewrites: readonly (readonly [string, string])[],
  privVars: { has(key: string): boolean },
  hasVsVaryings: boolean,
  extraVaryings: readonly Kernel4BglCustomVarying[],
  customAttrPrologue: string,
) {
  return {
    vsPosRaw: slots.hasPosition
      ? buildVertexPositionEvalFunction(
          vsWgsl,
          loaderPlaceholder,
          identRewrites,
          privVars.has('positionLocal'),
          privVars.has('normalLocal'),
          hasVsVaryings,
          customAttrPrologue,
        )
      : undefined,
    vsClipRaw: slots.hasVertexClip
      ? buildVertexClipEvalFunction(
          vsWgsl,
          loaderPlaceholder,
          identRewrites,
          hasVsVaryings,
          customAttrPrologue,
        )
      : undefined,
    vsVarRaw:
      extraVaryings.length > 0
        ? buildVertexVaryingsEvalFunction(
            vsWgsl,
            loaderPlaceholder,
            identRewrites,
            hasVsVaryings,
            extraVaryings,
            customAttrPrologue,
          )
        : undefined,
  };
}

function compileSurfaceWithWgslBuilder(
  material: Material,
  skinned: boolean,
  geometry?: BufferGeometry,
  ledger?: DirectCompatibilityLedger,
): DirectNodeSurfacePlan {
  const host = createThreeWgslBuilderHost({ lightingEnabled: false });
  const { scene, camera } = getFallbackSceneAndCamera();
  const bridgeMat = new MeshBasicNodeMaterial();
  copyBaseMaterialProps(material, bridgeMat);

  const slots = buildAuthoredSlotLayout(material);
  if (slots.hasPosition) {
    (bridgeMat as unknown as { positionNode: unknown }).positionNode = slots.effectivePositionNode;
  }
  if (slots.hasVertexClip) {
    (bridgeMat as unknown as { vertexNode: unknown }).vertexNode = (
      material as unknown as { vertexNode: unknown }
    ).vertexNode;
  }
  (bridgeMat as unknown as { fragmentNode: unknown }).fragmentNode = slots.fragmentNode;

  const { signature: attrSignature, proxy: compileGeo } = buildCompileProxyGeometry(geometry);
  const mesh = new Mesh(compileGeo, bridgeMat);
  const builder = createConcreteWgslNodeBuilder(mesh, host.renderer);
  const mainVaryings = trackBuilderVaryingNodes(builder);
  builder.scene = scene as never;
  builder.camera = camera as never;
  builder.build();

  const vsWgsl = builder.vertexShader;
  const fsWgsl = builder.fragmentShader;
  if (typeof fsWgsl !== 'string' || fsWgsl.length === 0) {
    throw new Error('WGSLNodeBuilder produced empty fragmentShader for material');
  }
  const builderBufferAttrs = (
    builder as unknown as { readonly bufferAttributes?: readonly BuilderBufferAttributeLike[] }
  ).bufferAttributes;
  const customAttrs = collectCustomVertexAttributes(vsWgsl, geometry, builderBufferAttrs);
  const customAttrPrologue = buildCustomAttrPrologue(
    customAttrs.instancedAttrs,
    customAttrs.vertexAttrs,
  );

  const bindGroups = builder.getBindings() as unknown as readonly ThreeBindGroupLike[];
  const decls = extractDeclarations(vsWgsl, fsWgsl);
  const materialRefByTexNode = collectMaterialReferenceMap(
    [
      builder.updateNodes,
      (builder as unknown as { readonly updateBeforeNodes?: readonly unknown[] }).updateBeforeNodes,
    ],
    bridgeMat,
  );
  const reservedStdSlots = computeReservedStdTextureSlots(material, slots);
  const resMapped = mapMaterialResources(
    fsWgsl,
    vsWgsl,
    bindGroups,
    decls.structs,
    materialRefByTexNode,
    reservedStdSlots,
    customAttrs.instancedAttrs,
    customAttrs.vertexAttrs,
  );
  const fragEvalRaw = buildFragmentEvalFunction(
    fsWgsl,
    vsWgsl,
    LOADER_PLACEHOLDER,
    resMapped.identRewrites,
  );
  const vsVaryingsStruct = extractVsVaryingsStruct(vsWgsl);
  const { vsPosRaw, vsClipRaw, vsVarRaw } = buildRawVertexEvalFunctions(
    slots,
    vsWgsl,
    LOADER_PLACEHOLDER,
    resMapped.identRewrites,
    decls.privVars,
    vsVaryingsStruct !== undefined,
    fragEvalRaw.extraVaryings,
    customAttrPrologue,
  );
  const rewrittenHelperParts = Array.from(decls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, resMapped.identRewrites),
  );
  const fsCode = [fragEvalRaw.fnWgsl, ...fragEvalRaw.callArgs, ...rewrittenHelperParts].join('\n');
  const activeCode =
    vsPosRaw !== undefined || vsClipRaw !== undefined || vsVarRaw !== undefined
      ? `${fsCode}\n${vsPosRaw ?? ''}\n${vsClipRaw ?? ''}\n${vsVarRaw ?? ''}`
      : fsCode;
  const baseUniforms = buildUniformLoaders(
    vsWgsl,
    fsWgsl,
    activeCode,
    fsCode,
    bindGroups,
    decls.uniformBufferDecls,
    builder.updateNodes,
  );
  const mainExtraVaryings: Kernel4BglCustomVarying[] = [...fragEvalRaw.extraVaryings];
  const mainDeclaredVaryings = extractMainDeclaredVaryings(vsWgsl, vsVaryingsStruct);
  const directVaryingExprs = new Map<string, string>();
  const customLighting = compileCustomLightingModel({
    material,
    host,
    scene,
    camera,
    compileGeo,
    mainTextureBindings: resMapped.textureBindings,
    mainExtraVaryings,
    mainDeclaredVaryings,
    mainVaryings,
    directVaryingExprs,
    initialCursorVec4: baseUniforms.extraVec4Count,
    ledger,
  });
  const vsBuilderVaryings = mainExtraVaryings.filter((v) => !directVaryingExprs.has(v.name));
  const finalVsVarRaw =
    vsBuilderVaryings.length > fragEvalRaw.extraVaryings.length
      ? buildVertexVaryingsEvalFunction(
          vsWgsl,
          LOADER_PLACEHOLDER,
          resMapped.identRewrites,
          vsVaryingsStruct !== undefined,
          vsBuilderVaryings,
          customAttrPrologue,
        )
      : vsVarRaw;
  const mergedUniforms: UniformPackPlan =
    customLighting !== undefined
      ? {
          ...baseUniforms,
          extraVec4Count: Math.max(baseUniforms.extraVec4Count, customLighting.extraVec4Count),
          uniformSources: [...baseUniforms.uniformSources, ...customLighting.uniformSources],
          usesCamera: baseUniforms.usesCamera || customLighting.usesCamera,
          usesFrameTime: baseUniforms.usesFrameTime || customLighting.usesFrameTime,
          extraUsedNodes: new Set([
            ...baseUniforms.extraUsedNodes,
            ...customLighting.extraUsedNodes,
          ]),
        }
      : baseUniforms;
  const rawLightsNode = (
    material as unknown as { readonly lightsNode?: { readonly getLights?: unknown } | null }
  ).lightsNode;
  const hasLightsOverride = rawLightsNode != null && typeof rawLightsNode.getLights === 'function';
  const lightsOverrideExtraSlot = hasLightsOverride ? mergedUniforms.extraVec4Count : undefined;
  const uniforms: UniformPackPlan = hasLightsOverride
    ? { ...mergedUniforms, extraVec4Count: mergedUniforms.extraVec4Count + 3 }
    : mergedUniforms;
  const rawUpdateNodes =
    customLighting !== undefined
      ? [...builder.updateNodes, ...customLighting.updateNodes]
      : builder.updateNodes;
  const fragEval: ExtractedFragmentEval = {
    ...fragEvalRaw,
    extraVaryings: mainExtraVaryings,
    fnWgsl: fragEvalRaw.fnWgsl.replace(LOADER_PLACEHOLDER, uniforms.fsLoaderBody),
  };
  const vsPosFn = vsPosRaw?.replace(LOADER_PLACEHOLDER, uniforms.vsLoaderBody);
  const vsClipFn = vsClipRaw?.replace(LOADER_PLACEHOLDER, uniforms.vsLoaderBody);
  const vsVarFn = finalVsVarRaw?.replace(LOADER_PLACEHOLDER, uniforms.vsLoaderBody);
  const materialTransparent = material.transparent === true;
  const materialAlphaHash =
    (material as Material & { readonly alphaHash?: boolean }).alphaHash === true;
  const assembled = assembleCustomSurfaceWgsl(
    skinned,
    material.alphaTest ?? 0,
    materialTransparent,
    materialAlphaHash,
    slots,
    decls,
    resMapped,
    uniforms,
    fragEval,
    vsVaryingsStruct,
    vsPosFn,
    vsClipFn,
    vsVarFn,
    customLighting,
    lightsOverrideExtraSlot,
    directVaryingExprs,
  );
  return finalizeDirectNodeSurfacePlan({
    material,
    bridgeMat,
    skinned,
    attrSignature,
    assembled,
    resMapped,
    uniforms,
    rawUpdateNodes,
    host,
    scene,
    camera,
    mesh,
    lightsOverrideExtraSlot,
  });
}

export function prepareDirectNodeSurface(
  material: Material,
  skinned: boolean,
  ledger?: DirectCompatibilityLedger,
  geometry?: BufferGeometry,
): DirectNodeSurfacePlan | undefined {
  if (!hasAuthoredSurfaceNodes(material)) return undefined;
  const attrSignature = computeGeometryAttrSignature(geometry);
  const walk = buildTslTemplateWalk(material, skinned, attrSignature);
  if (walk !== undefined) {
    const instantiated = tryInstantiateCachedTslPlan(walk, material);
    if (instantiated !== undefined) return instantiated;
  }
  recordTslTemplateMiss();
  try {
    const plan = compileSurfaceWithWgslBuilder(material, skinned, geometry, ledger);
    if (walk !== undefined) cacheCompiledTslPlan(walk, plan);
    return plan;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.includes('texture slots')
      ? 'texture-slot-limit'
      : msg.includes('vertex attribute')
        ? 'unsupported-vertex-attribute'
        : 'tsl-wgsl-compile-failed';
    ledger?.record({
      severity: 'degraded',
      subsystem: 'tsl-material',
      code,
      detail: msg,
      owner: describeThreeOwner(material),
    });
    return undefined;
  }
}

export {
  createTrackedUniformNode,
  extractFallbackNodeColorTexture,
  findDirectNodeSurfaceTextureRefMismatch,
  packDirectNodeSurfaceAuxParams,
  packDirectNodeSurfaceExtraParams,
  pollTrackedUniformNode,
  readDirectNodeSurfaceTextures,
  readDirectNodeSurfaceTexturesInto,
} from './direct-node-surface-packer';
export {
  clearDirectNodeSurfaceTemplateCache,
  DIRECT_SURFACE_ROOTS,
  type DirectTslTemplateStore,
  flushDirectTslTemplateDiskCache,
  getDirectNodeSurfaceTemplateCacheStats,
  getDirectTslDiskCacheStats,
  setDirectTslTemplateStore,
  snapshotSurfaceRoots,
};
