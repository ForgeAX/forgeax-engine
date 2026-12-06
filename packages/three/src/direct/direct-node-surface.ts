// Compiles Three.js r187 TSL materials (NodeMaterial subclasses AND standard materials with
// authored TSL roots) into 4-BGL WGSL shaders for RenderKernel's `KernelStandardSceneRenderer`
// using Three.js's official `WGSLNodeBuilder` as the single TSL -> WGSL authority.

import {
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  type Kernel4BglCustomVarying,
  type KernelCustomMaterialLayoutEntry,
} from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import {
  type BufferGeometry,
  type Material,
  Mesh,
  type Object3D,
  PerspectiveCamera,
  Scene,
  type Texture,
  Vector3,
} from 'three/src/Three.Core.js';
import {
  Fn,
  outputStruct,
  diffuseColor as tslDiffuseColor,
  metalness as tslMetalness,
  property as tslProperty,
  roughness as tslRoughness,
  uniform as tslUniform,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import { compileFlatUniformPlan } from './direct-node-surface-packer';
import {
  type AuthoredSlotMap,
  buildAuthoredSlotLayout,
  buildFsSpecularOverrideWgsl,
  buildFsSurfaceAssignments,
  copyBaseMaterialProps,
  detectCustomMaterialHooks,
} from './direct-node-surface-slots';
import {
  type DirectTslTemplateStore,
  evictPersistedTemplatesForFnHash,
  flushDirectTslTemplateDiskCache,
  getDirectTslDiskCacheStats,
  hashTslString64,
  lookupPersistedTslTemplate,
  type PersistedTslPlanTemplate,
  serializePersistableTslTemplate,
  setDirectTslTemplateStore,
  storePersistedTslTemplate,
} from './direct-tsl-disk-cache';
import {
  buildCompileProxyGeometry,
  computeGeometryAttrSignature,
  createConcreteWgslNodeBuilder,
  createThreeWgslBuilderHost,
  splitTopLevelWgslDecls,
  type ThreeBindGroupLike,
  type ThreeBindingLike,
  type ThreeStorageAttributeLike,
  type ThreeWgslBuilderHost,
} from './direct-tsl-wgsl-host';

export type DirectTextureSlotIndex = number;

const SLOT_TEXTURE_IDENTS = [
  't_albedo',
  't_normal',
  't_metallic_roughness',
  't_emissive',
  't_occlusion',
] as const;

const STANDARD_SLOT_BINDINGS = [1, 3, 4, 5, 6] as const;
const MAX_CUSTOM_TEXTURE_SLOTS = 14;

export const DIRECT_SURFACE_ROOTS = [
  'colorNode',
  'opacityNode',
  'alphaTestNode',
  'maskNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'emissiveNode',
  'aoNode',
  'positionNode',
  'castShadowNode',
  'mrtNode',
  'fragmentNode',
  'outputNode',
] as const;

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

export interface FlatUniformPlan {
  readonly updateNodes: readonly unknown[];
  readonly readers: readonly FlatUniformReader[];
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

let sharedFallbackScene: Scene | undefined;
let sharedFallbackCamera: PerspectiveCamera | undefined;

function getFallbackSceneAndCamera(): {
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
} {
  if (sharedFallbackScene === undefined) sharedFallbackScene = new Scene();
  if (sharedFallbackCamera === undefined) {
    sharedFallbackCamera = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    sharedFallbackCamera.updateMatrixWorld();
  }
  return { scene: sharedFallbackScene, camera: sharedFallbackCamera };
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
    const val = rec[DIRECT_SURFACE_ROOTS[i] as string];
    if (val !== null && val !== undefined) return true;
  }
  const hooks = detectCustomMaterialHooks(material);
  return hooks.hasCustomSpecular || hooks.hasCustomVariants || hooks.hasCustomLightingModel;
}

export function snapshotSurfaceRoots(material: Material): readonly unknown[] {
  const rec = material as unknown as Record<string, unknown>;
  return DIRECT_SURFACE_ROOTS.map((r) => rec[r]);
}

export function surfaceRootsMatchSnapshot(
  material: Material,
  snapshot: readonly unknown[],
): boolean {
  const rec = material as unknown as Record<string, unknown>;
  for (let i = 0; i < DIRECT_SURFACE_ROOTS.length; i++) {
    if (rec[DIRECT_SURFACE_ROOTS[i] as string] !== snapshot[i]) return false;
  }
  return true;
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

function extractDeclarations(vsWgsl: string, fsWgsl: string): ExtractedDeclarations {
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

function applyIdentRewrites(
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

const LOADER_PLACEHOLDER = '__FORGEAX_UNIFORM_LOADER__';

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

function collectObjectReferenceMap(updateNodes: readonly unknown[]): Map<object, string> {
  const out = new Map<object, string>();
  for (let i = 0; i < updateNodes.length; i++) {
    const n = updateNodes[i] as ThreeUniformNodeLike | null | undefined;
    if (
      n != null &&
      n.object === null &&
      typeof n.property === 'string' &&
      typeof n.uniformType === 'string' &&
      n.node !== null &&
      n.node !== undefined &&
      typeof n.node === 'object'
    ) {
      out.set(n.node, n.property);
    }
  }
  return out;
}

function emitObjectRefRead(t: string): string | undefined {
  if (t === 'uint') return 'u32(max(obj_ref_val, 0.0) + 0.5)';
  if (t === 'int') return 'i32(round(obj_ref_val))';
  if (t === 'float') return 'obj_ref_val';
  if (t === 'bool') return '(obj_ref_val != 0.0)';
  return undefined;
}

function emitUniformItemLoad(
  gName: string,
  baseVec4: number,
  item: ThreeUniformItemLike,
  acc: UniformLoaderAccumulator,
): void {
  const node = item.node ?? item.nodeUniform?.node;
  const sentinelExpr =
    node !== undefined ? acc.sentinelExprByNode?.get(node as unknown as object) : undefined;
  if (sentinelExpr !== undefined) {
    acc.fsStmts.push(`  ${gName}.${item.name} = ${sentinelExpr};`);
    return;
  }
  if (item.name === 'cameraPosition') {
    acc.fsStmts.push(`  ${gName}.${item.name} = u_view.camera_pos_exposure.xyz;`);
    acc.vsStmts.push(`  ${gName}.${item.name} = u_view.camera_pos_exposure.xyz;`);
    return;
  }
  if (item.name === 'cameraViewMatrix') {
    acc.fsStmts.push(`  ${gName}.${item.name} = u_view.view_mat;`);
    acc.vsStmts.push(`  ${gName}.${item.name} = u_view.view_mat;`);
    return;
  }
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
  const readExpr = emitUniformItemRead(baseVec4, item);
  const refProp =
    node !== undefined ? acc.objectRefByUniformNode.get(node as unknown as object) : undefined;
  const refExpr = refProp !== undefined ? emitObjectRefRead(item.getType()) : undefined;
  if (refProp !== undefined && refExpr !== undefined && acc.objectRefProp === undefined) {
    acc.objectRefProp = refProp;
    acc.vsStmts.push(`  ${gName}.${item.name} = ${refExpr};`);
    acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  } else if (node?.isModelNode === true && node.scope === 'worldMatrix') {
    acc.vsStmts.push(`  ${gName}.${item.name} = world_mat;`);
    acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  } else if (node?.isModelNode === true && node.scope === 'normalMatrix') {
    acc.vsStmts.push(`  ${gName}.${item.name} = normal_mat;`);
    acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  } else {
    acc.fsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
    acc.vsStmts.push(`  ${gName}.${item.name} = ${readExpr};`);
  }
}

function buildActiveFloatRanges(
  floatLength: number,
  skipped: readonly (readonly [number, number])[],
): readonly number[] | undefined {
  if (skipped.length === 0) return undefined;
  const sorted = [...skipped].sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  let cursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const [start, end] = sorted[i] as readonly [number, number];
    if (start > cursor) out.push(cursor, Math.min(start, floatLength));
    if (end > cursor) cursor = end;
  }
  if (cursor < floatLength) out.push(cursor, floatLength);
  return out;
}

function isKernelProvidedVsOnlyItem(
  item: ThreeUniformItemLike,
  node: ThreeUniformNodeLike | undefined,
  usedInFs: boolean,
  acc: UniformLoaderAccumulator,
): boolean {
  if (usedInFs) return false;
  if (
    node?.isModelNode === true &&
    (node.scope === 'worldMatrix' || node.scope === 'normalMatrix')
  ) {
    return true;
  }
  const refProp =
    node !== undefined ? acc.objectRefByUniformNode.get(node as unknown as object) : undefined;
  return refProp !== undefined && emitObjectRefRead(item.getType()) !== undefined;
}

function uniformSmallFloatCount(t: string): number {
  if (t === 'float' || t === 'int' || t === 'uint' || t === 'bool') return 1;
  if (t === 'vec2' || t === 'ivec2' || t === 'uvec2' || t === 'bvec2') return 2;
  return 0;
}

function uniformWideFloatCount(t: string): number {
  if (t === 'vec3' || t === 'ivec3' || t === 'uvec3' || t === 'bvec3' || t === 'color') return 3;
  if (t === 'vec4' || t === 'ivec4' || t === 'uvec4' || t === 'bvec4') return 4;
  return 0;
}

function uniformItemFloatCount(t: string): number {
  if (t === 'mat2') return 8;
  if (t === 'mat3') return 12;
  if (t === 'mat4') return 16;
  return uniformSmallFloatCount(t) || uniformWideFloatCount(t);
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
  readonly skippedRanges: readonly (readonly [number, number])[];
  readonly extraItemCount: number;
} {
  const liveItems: ThreeUniformItemLike[] = [];
  const liveExtraItems: ThreeUniformItemLike[] = [];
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
    } else if (isKernelProvidedVsOnlyItem(item, node, itemRe.test(fsCode), acc)) {
      if (node !== undefined) acc.skippedDeadNodes.add(node as unknown as object);
      if (fCount > 0) skippedRanges.push([item.offset, item.offset + fCount]);
    } else {
      extraItemCount += 1;
      liveExtraItems.push(item);
      if (node !== undefined) acc.extraUsedNodes.add(node as unknown as object);
    }
  }
  return { liveItems, liveExtraItems, skippedRanges, extraItemCount };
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
  const { liveItems, liveExtraItems, skippedRanges, extraItemCount } = collectLiveUniformGroupItems(
    gName,
    items,
    activeCode,
    fsCode,
    acc,
  );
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
    emitUniformItemLoad(gName, baseVec4, liveItems[ui] as ThreeUniformItemLike, acc);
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

function buildUniformLoaders(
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

function mapBuiltinVaryingExpr(
  paramName: string,
  needsLocalPos: { value: boolean },
  needsDerivTb?: { value: boolean },
): string | undefined {
  if (paramName === 'v_positionWorld') return 'in.world_pos';
  if (paramName === 'v_positionView') {
    return '(u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz';
  }
  if (paramName === 'v_positionViewDirection') {
    return '(-(u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz)';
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
  if (rhs === 'normal') return 'raw_n';
  if (rhs === 'position' || rhs === 'positionLocal') {
    needsLocalPos.value = true;
    return 'in.local_pos';
  }
  if (rhs === 'tangent') return 'in.world_t';
  return undefined;
}

interface ExtractedFragmentEval {
  readonly fnWgsl: string;
  readonly callArgs: readonly string[];
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly extraVaryings: readonly Kernel4BglCustomVarying[];
}

function buildFragmentEvalFunction(
  fsWgsl: string,
  vsWgsl: string,
  fsLoaderBody: string,
  identRewrites: readonly (readonly [string, string])[],
  fnName = 'forgeax_tsl_eval',
  outStructName = 'ForgeaxTslOut',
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
        mapBuiltinVaryingExpr(pName, needsLocalPos, needsDerivTb) ??
        mapSimpleNodeVaryingExpr(pName, pType, vsWgsl, needsLocalPos);
      if (mapped !== undefined) {
        callArgs.push(mapped);
      } else {
        if (extraVaryings.length >= 8) {
          throw new Error(`exceeded 8 custom vertex varyings (${pName})`);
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
  const stopMarkers = [
    'varyings.v_positionWorld',
    'modelViewMatrix =',
    'let VERTEX_nodeConst',
    'varyings.builtinClipSpace',
  ];
  let stopIdx = afterStart.length;
  for (let i = 0; i < stopMarkers.length; i++) {
    const pos = afterStart.indexOf(stopMarkers[i] as string);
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

interface CompiledCustomLightingModel {
  readonly helperWgsl: string;
  readonly fsDirectLightingDeltaWgsl?: string | undefined;
  readonly fsIndirectLightingWgsl?: string | undefined;
  readonly fsFinishLightingWgsl?: string | undefined;
  readonly extraVec4Count: number;
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly updateNodes: readonly unknown[];
  readonly extraUsedNodes: ReadonlySet<object>;
  readonly usesCamera: boolean;
  readonly usesFrameTime: boolean;
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly hasDerivativeDiag: boolean;
}

function buildLightingStageTextureRewrites(
  stageFs: string,
  stageBindGroups: readonly ThreeBindGroupLike[],
  mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[],
  material: Material,
): readonly (readonly [string, string])[] {
  const rewrites: [string, string][] = [];
  const mainMatRec = material as unknown as Record<string, unknown>;
  const wgslIdentForSlot = (slot: number): string =>
    slot < 5 ? (SLOT_TEXTURE_IDENTS[slot] as string) : `t_tsl_${slot}`;
  const findExistingTexIdent = (tex: unknown): string | undefined => {
    if (tex == null || typeof tex !== 'object') return undefined;
    for (let i = 0; i < mainTextureBindings.length; i++) {
      const tb = mainTextureBindings[i] as DirectNodeSurfaceTextureBinding;
      if (tb.texture === tex || tb.textureNode?.value === tex) return wgslIdentForSlot(tb.slot);
    }
    if (tex === mainMatRec.map) return 't_albedo';
    if (tex === mainMatRec.normalMap) return 't_normal';
    if (tex === mainMatRec.roughnessMap || tex === mainMatRec.metalnessMap) {
      return 't_metallic_roughness';
    }
    if (tex === mainMatRec.emissiveMap) return 't_emissive';
    if (tex === mainMatRec.aoMap) return 't_occlusion';
    return undefined;
  };
  const declRe =
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const m of stageFs.matchAll(declRe)) {
    const raw = stageBindGroups[Number(m[2])]?.bindings[Number(m[1])];
    if (raw === undefined) continue;
    const varName = m[3] as string;
    const wgslDeclType = m[4] as string;
    if (wgslDeclType === 'sampler') {
      rewrites.push([varName, 's_albedo']);
    } else if (wgslDeclType === 'sampler_comparison') {
      rewrites.push([varName, 's_tsl_cmp']);
    } else if (wgslDeclType.startsWith('texture_')) {
      const texVal = raw.texture ?? (raw.textureNode as { value?: unknown } | undefined)?.value;
      const targetIdent = findExistingTexIdent(texVal);
      if (targetIdent === undefined) {
        throw new Error(`custom lightingModel references unbound texture (${varName})`);
      }
      rewrites.push([varName, targetIdent]);
    }
  }
  return rewrites;
}

function compileLightingModelStage(params: {
  readonly prefix: string;
  readonly fnName: string;
  readonly outStructName: string;
  readonly fragmentNode: unknown;
  readonly normalViewNode: unknown;
  readonly sentinelParams: readonly {
    readonly node: object;
    readonly paramName: string;
    readonly wgslType: string;
    readonly argExpr: string;
  }[];
  readonly material: Material;
  readonly host: ThreeWgslBuilderHost;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly compileGeo: BufferGeometry;
  readonly mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly initialCursorVec4: number;
}): {
  readonly helperWgsl: string;
  readonly callExpr: string;
  readonly extraVec4Count: number;
  readonly uniformSources: readonly MaterialUniformSource[];
  readonly updateNodes: readonly unknown[];
  readonly extraUsedNodes: ReadonlySet<object>;
  readonly usesCamera: boolean;
  readonly usesFrameTime: boolean;
  readonly needsLocalPos: boolean;
  readonly needsDerivTb: boolean;
  readonly hasDerivativeDiag: boolean;
} {
  const { prefix, fnName, outStructName, material, host, scene, camera, compileGeo } = params;
  const stageMat = new MeshBasicNodeMaterial();
  copyBaseMaterialProps(material, stageMat);
  (stageMat as unknown as { setupNormal: () => unknown }).setupNormal = () => params.normalViewNode;
  (stageMat as unknown as { fragmentNode: unknown }).fragmentNode = params.fragmentNode;
  const stageMesh = new Mesh(compileGeo, stageMat);
  const stageBuilder = createConcreteWgslNodeBuilder(stageMesh, host.renderer);
  stageBuilder.scene = scene as never;
  stageBuilder.camera = camera as never;
  stageBuilder.build();
  const stageVs = stageBuilder.vertexShader;
  const stageFs = stageBuilder.fragmentShader;
  if (typeof stageFs !== 'string' || stageFs.length === 0) {
    throw new Error(`custom lightingModel stage ${prefix} produced empty fragmentShader`);
  }
  const stageBindGroups = stageBuilder.getBindings() as unknown as readonly ThreeBindGroupLike[];
  const stageDecls = extractDeclarations(stageVs, stageFs);
  const identRewrites: (readonly [string, string])[] = [
    ...buildLightingStageTextureRewrites(
      stageFs,
      stageBindGroups,
      params.mainTextureBindings,
      material,
    ),
    ['ForgeaxTslOut', outStructName],
  ];
  const renamedStructs = new Map<string, string>();
  for (const [sName, sDef] of stageDecls.structs) {
    const mappedName = sName === 'ForgeaxTslOut' ? outStructName : `${prefix}${sName}`;
    if (sName !== 'ForgeaxTslOut') identRewrites.push([sName, mappedName]);
    renamedStructs.set(mappedName, sDef);
  }
  for (const pvName of stageDecls.privVars.keys()) {
    identRewrites.push([pvName, `${prefix}${pvName}`]);
  }
  for (const fnKey of stageDecls.helperFns.keys()) {
    identRewrites.push([fnKey, `${prefix}${fnKey}`]);
  }
  for (let gi = 0; gi < stageBindGroups.length; gi++) {
    const bg = stageBindGroups[gi] as ThreeBindGroupLike;
    for (let bi = 0; bi < bg.bindings.length; bi++) {
      const raw = bg.bindings[bi] as ThreeBindingLike;
      if (raw.isUniformsGroup === true && typeof raw.name === 'string' && raw.name.length > 0) {
        identRewrites.push([raw.name, `${prefix}${raw.name}`]);
      }
    }
  }

  const fragEvalRaw = buildFragmentEvalFunction(
    stageFs,
    stageVs,
    LOADER_PLACEHOLDER,
    identRewrites,
    fnName,
    outStructName,
  );
  if (fragEvalRaw.extraVaryings.length > 0) {
    throw new Error(
      `custom lightingModel stage ${prefix} requires unsupported varying (${fragEvalRaw.extraVaryings[0]?.name})`,
    );
  }

  const sentinelExprByNode = new Map<object, string>();
  for (const sp of params.sentinelParams) {
    sentinelExprByNode.set(sp.node, sp.paramName);
  }

  const prefixedFs = applyIdentRewrites(stageFs, identRewrites);
  const prefixedVs = applyIdentRewrites(stageVs, identRewrites);
  const rewrittenHelperFns = Array.from(stageDecls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, identRewrites),
  );
  const stageFsCode = [fragEvalRaw.fnWgsl, ...fragEvalRaw.callArgs, ...rewrittenHelperFns].join(
    '\n',
  );
  const stageUniforms = buildUniformLoaders(
    prefixedVs,
    prefixedFs,
    stageFsCode,
    stageFsCode,
    stageBindGroups,
    stageDecls.uniformBufferDecls,
    stageBuilder.updateNodes,
    params.initialCursorVec4,
    sentinelExprByNode,
    prefix,
  );

  // Append only sentinel parameters actually referenced by `stageUniforms.fsLoaderBody`.
  const usedSentinelFormals: string[] = [];
  const usedSentinelArgs: string[] = [];
  for (const sp of params.sentinelParams) {
    if (new RegExp(`\\b${sp.paramName}\\b`).test(stageUniforms.fsLoaderBody)) {
      usedSentinelFormals.push(`${sp.paramName}: ${sp.wgslType}`);
      usedSentinelArgs.push(sp.argExpr);
    }
  }
  const combinedCallArgs = [...fragEvalRaw.callArgs, ...usedSentinelArgs];
  let finalFnWgsl = fragEvalRaw.fnWgsl.replace(LOADER_PLACEHOLDER, stageUniforms.fsLoaderBody);
  if (usedSentinelFormals.length > 0) {
    finalFnWgsl = finalFnWgsl.replace(
      new RegExp(`fn ${fnName}\\(([^)]*)\\)`),
      (_m, existing: string) => {
        const trimmed = existing.trim();
        const joined =
          trimmed.length > 0
            ? `${trimmed}, ${usedSentinelFormals.join(', ')}`
            : usedSentinelFormals.join(', ');
        return `fn ${fnName}(${joined})`;
      },
    );
  }
  const helperParts: string[] = [];
  for (const sDef of renamedStructs.values()) {
    helperParts.push(applyIdentRewrites(sDef, identRewrites));
  }
  helperParts.push(
    ...stageUniforms.privateUniformDecls.map((d) => applyIdentRewrites(d, identRewrites)),
    ...Array.from(stageDecls.privVars.values()).map((v) => applyIdentRewrites(v, identRewrites)),
    ...rewrittenHelperFns,
    finalFnWgsl,
  );
  return {
    helperWgsl: helperParts.join('\n'),
    callExpr: `${fnName}(${combinedCallArgs.join(', ')})`,
    extraVec4Count: stageUniforms.extraVec4Count,
    uniformSources: stageUniforms.uniformSources,
    updateNodes: filterSurfaceUpdateNodes(stageBuilder.updateNodes, stageUniforms),
    extraUsedNodes: stageUniforms.extraUsedNodes,
    usesCamera: stageUniforms.usesCamera,
    usesFrameTime: stageUniforms.usesFrameTime,
    needsLocalPos: fragEvalRaw.needsLocalPos,
    needsDerivTb: fragEvalRaw.needsDerivTb,
    hasDerivativeDiag: stageDecls.hasDerivativeDiag,
  };
}

interface CustomLightingCompileContext {
  readonly material: Material;
  readonly host: ThreeWgslBuilderHost;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly compileGeo: BufferGeometry;
  readonly mainTextureBindings: readonly DirectNodeSurfaceTextureBinding[];
  readonly initialCursorVec4: number;
  readonly ledger?: DirectCompatibilityLedger | undefined;
}

function compileCustomDirectLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pLightDir = tslUniform(new Vector3(0, 1, 0), 'vec3');
  const pLightCol = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pBaseRgb = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pMetalness = tslUniform(0.5, 'float');
  const pRoughness = tslUniform(0.5, 'float');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pLightDir as unknown as object,
      paramName: '_p_l_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(l, 0.0)).xyz)',
    },
    {
      node: pLightCol as unknown as object,
      paramName: '_p_l_col',
      wgslType: 'vec3<f32>',
      argExpr: 'radiance',
    },
    {
      node: pBaseRgb as unknown as object,
      paramName: '_p_base',
      wgslType: 'vec3<f32>',
      argExpr: 'base',
    },
    {
      node: pMetalness as unknown as object,
      paramName: '_p_metalness',
      wgslType: 'f32',
      argExpr: 'metallic',
    },
    {
      node: pRoughness as unknown as object,
      paramName: '_p_roughness',
      wgslType: 'f32',
      argExpr: 'roughness',
    },
  ] as const;
  const origDirect = physProto.direct;
  const directDeltaNode = Fn(() => {
    tslDiffuseColor.assign(vec4(pBaseRgb, 1.0));
    tslMetalness.assign(pMetalness);
    tslRoughness.assign(pRoughness);
    const directDiffuse = vec3(0.0, 0.0, 0.0).toVar();
    const directSpecular = vec3(0.0, 0.0, 0.0).toVar();
    const input = {
      lightDirection: pLightDir,
      lightColor: pLightCol,
      // The kernel applies shadowing to radiance before invoking this hook.
      lightNode: { light: { userData: {} }, shadowNode: null },
      reflectedLight: { directDiffuse, directSpecular },
    };
    physProto.direct = () => {};
    try {
      (lm.direct as (inp: unknown, b: unknown) => void)(input, {
        material: params.material,
        context: {},
      });
    } finally {
      physProto.direct = origDirect;
    }
    return vec4(directDiffuse.add(directSpecular), 0.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmd_',
    fnName: 'forgeax_tsl_lm_direct',
    outStructName: 'ForgeaxLmDirectOut',
    fragmentNode: outputStruct(directDeltaNode as never),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    initialCursorVec4: cursorVec4,
  });
}

function compileCustomIndirectLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pIndDiff = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pIndSpec = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pIrr = tslUniform(new Vector3(0.5, 0.5, 0.5), 'vec3');
  const pIblIrr = tslUniform(new Vector3(0.5, 0.5, 0.5), 'vec3');
  const pAo = tslUniform(1.0, 'float');
  const pBaseRgb = tslUniform(new Vector3(1, 1, 1), 'vec3');
  const pMetalness = tslUniform(0.5, 'float');
  const pRoughness = tslUniform(0.5, 'float');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pIndDiff as unknown as object,
      paramName: '_p_ind_diff',
      wgslType: 'vec3<f32>',
      argExpr: 'indirect_diffuse',
    },
    {
      node: pIndSpec as unknown as object,
      paramName: '_p_ind_spec',
      wgslType: 'vec3<f32>',
      argExpr: 'indirect_specular',
    },
    {
      node: pIrr as unknown as object,
      paramName: '_p_irr',
      wgslType: 'vec3<f32>',
      argExpr: '(hemi * u_view.sky_color_intensity.w * PI)',
    },
    {
      node: pIblIrr as unknown as object,
      paramName: '_p_ibl_irr',
      wgslType: 'vec3<f32>',
      argExpr: 'select(vec3<f32>(0.0), env_irr_out * PI, has_env)',
    },
    {
      node: pAo as unknown as object,
      paramName: '_p_ao',
      wgslType: 'f32',
      argExpr: 'ao',
    },
    {
      node: pBaseRgb as unknown as object,
      paramName: '_p_base_diff',
      wgslType: 'vec3<f32>',
      argExpr: 'base_diff',
    },
    {
      node: pMetalness as unknown as object,
      paramName: '_p_metalness',
      wgslType: 'f32',
      argExpr: 'metallic',
    },
    {
      node: pRoughness as unknown as object,
      paramName: '_p_roughness',
      wgslType: 'f32',
      argExpr: 'roughness',
    },
  ] as const;
  const origIndirect = physProto.indirect;
  const indSpecOutProp = tslProperty('vec3', 'lmIndSpecOut');
  const indDiffRunNode = Fn(() => {
    tslDiffuseColor.assign(vec4(pBaseRgb, 1.0));
    tslMetalness.assign(pMetalness);
    tslRoughness.assign(pRoughness);
    const indirectDiffuse = pIndDiff.toVar();
    const indirectSpecular = pIndSpec.toVar();
    const fakeBuilder = {
      material: params.material,
      context: {
        ambientOcclusion: pAo,
        irradiance: pIrr,
        iblIrradiance: pIblIrr,
        reflectedLight: { indirectDiffuse, indirectSpecular },
      },
    };
    physProto.indirect = () => {};
    try {
      (lm.indirect as (b: unknown) => void)(fakeBuilder);
    } finally {
      physProto.indirect = origIndirect;
    }
    indSpecOutProp.assign(indirectSpecular);
    return vec4(indirectDiffuse, 1.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmi_',
    fnName: 'forgeax_tsl_lm_indirect',
    outStructName: 'ForgeaxLmIndirectOut',
    fragmentNode: outputStruct(indDiffRunNode as never, vec4(indSpecOutProp as never, 1.0)),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    initialCursorVec4: cursorVec4,
  });
}

function compileCustomFinishLightingStage(
  lm: Record<string, unknown>,
  physProto: Record<string, unknown>,
  params: CustomLightingCompileContext,
  cursorVec4: number,
) {
  const pNormalView = tslUniform(new Vector3(0, 0, 1), 'vec3');
  const pSheenDir = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pSheenInd = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const pOutgoing = tslUniform(new Vector3(0.1, 0.1, 0.1), 'vec3');
  const sentinelParams = [
    {
      node: pNormalView as unknown as object,
      paramName: '_p_n_view',
      wgslType: 'vec3<f32>',
      argExpr: 'normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz)',
    },
    {
      node: pSheenDir as unknown as object,
      paramName: '_p_sheen_dir',
      wgslType: 'vec3<f32>',
      argExpr: 'sheen_direct',
    },
    {
      node: pSheenInd as unknown as object,
      paramName: '_p_sheen_ind',
      wgslType: 'vec3<f32>',
      argExpr: 'sheen_indirect',
    },
    {
      node: pOutgoing as unknown as object,
      paramName: '_p_outgoing',
      wgslType: 'vec3<f32>',
      argExpr: 'outgoing_lit',
    },
  ] as const;
  const origFinish = physProto.finish;
  const origSheenDir = lm.sheenSpecularDirect;
  const origSheenInd = lm.sheenSpecularIndirect;
  const sheenIndOutProp = tslProperty('vec3', 'lmSheenIndOut');
  const outgoingOutProp = tslProperty('vec3', 'lmOutgoingOut');
  const sheenDirRunNode = Fn(() => {
    const sheenDir = pSheenDir.toVar();
    const sheenInd = pSheenInd.toVar();
    const outgoing = pOutgoing.toVar();
    lm.sheenSpecularDirect = sheenDir;
    lm.sheenSpecularIndirect = sheenInd;
    physProto.finish = () => {};
    try {
      (lm.finish as (b: unknown) => void)({
        material: params.material,
        context: { outgoingLight: outgoing },
      });
    } finally {
      physProto.finish = origFinish;
      lm.sheenSpecularDirect = origSheenDir;
      lm.sheenSpecularIndirect = origSheenInd;
    }
    sheenIndOutProp.assign(sheenInd);
    outgoingOutProp.assign(outgoing);
    return vec4(sheenDir, 1.0);
  })();

  return compileLightingModelStage({
    prefix: '_fxlmf_',
    fnName: 'forgeax_tsl_lm_finish',
    outStructName: 'ForgeaxLmFinishOut',
    fragmentNode: outputStruct(
      sheenDirRunNode as never,
      vec4(sheenIndOutProp as never, 1.0),
      vec4(outgoingOutProp as never, 1.0),
    ),
    normalViewNode: pNormalView,
    sentinelParams,
    material: params.material,
    host: params.host,
    scene: params.scene,
    camera: params.camera,
    compileGeo: params.compileGeo,
    mainTextureBindings: params.mainTextureBindings,
    initialCursorVec4: cursorVec4,
  });
}

function resolveCustomLightingModelInstance(
  material: Material,
  ledger?: DirectCompatibilityLedger,
):
  | {
      readonly lm: Record<string, unknown>;
      readonly lmName: string;
      readonly physProto: Record<string, unknown>;
      readonly hasCustomDirect: boolean;
      readonly hasCustomIndirect: boolean;
      readonly hasCustomFinish: boolean;
    }
  | undefined {
  const hooks = detectCustomMaterialHooks(material);
  if (!hooks.hasCustomLightingModel) return undefined;
  const rec = material as unknown as Record<string, unknown>;
  let lm: Record<string, unknown> | null | undefined;
  try {
    lm = (rec.setupLightingModel as () => unknown).call(material) as
      | Record<string, unknown>
      | null
      | undefined;
  } catch (err: unknown) {
    ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-unsupported',
      detail: `setupLightingModel() threw: ${err instanceof Error ? err.message : String(err)}`,
      owner: describeThreeOwner(material),
    });
    return undefined;
  }
  if (lm == null || typeof lm !== 'object') return undefined;
  const lmName =
    (lm.constructor as { readonly name?: string } | undefined)?.name || 'CustomLightingModel';
  let physProto = PhysicalLightingModel.prototype as unknown as Record<string, unknown>;
  let curProto = Object.getPrototypeOf(lm) as Record<string, unknown> | null;
  while (curProto != null && curProto !== Object.prototype) {
    const ctorName = (curProto.constructor as { readonly name?: string } | undefined)?.name;
    if (
      curProto === (PhysicalLightingModel.prototype as unknown as Record<string, unknown>) ||
      ctorName === 'PhysicalLightingModel' ||
      ctorName === 'LightingModel'
    ) {
      physProto = curProto;
      break;
    }
    curProto = Object.getPrototypeOf(curProto) as Record<string, unknown> | null;
  }
  const hasCustomDirect = typeof lm.direct === 'function' && lm.direct !== physProto.direct;
  const hasCustomIndirect = typeof lm.indirect === 'function' && lm.indirect !== physProto.indirect;
  const hasCustomFinish = typeof lm.finish === 'function' && lm.finish !== physProto.finish;
  const hasUnsupportedLifecycle = typeof lm.start === 'function' && lm.start !== physProto.start;
  if (hasUnsupportedLifecycle) {
    ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-hook-unsupported',
      detail: `Custom lightingModel (${lmName}) overrides start hook which is not executed on direct-kernel`,
      owner: describeThreeOwner(material),
    });
  }
  if (!hasCustomDirect && !hasCustomIndirect && !hasCustomFinish) return undefined;
  return { lm, lmName, physProto, hasCustomDirect, hasCustomIndirect, hasCustomFinish };
}

function compileCustomLightingModel(
  params: CustomLightingCompileContext,
): CompiledCustomLightingModel | undefined {
  const resolved = resolveCustomLightingModelInstance(params.material, params.ledger);
  if (resolved === undefined) return undefined;
  const { lm, lmName, physProto, hasCustomDirect, hasCustomIndirect, hasCustomFinish } = resolved;

  const helperParts: string[] = [];
  const allUniformSources: MaterialUniformSource[] = [];
  const allUpdateNodes: unknown[] = [];
  const allExtraUsedNodes = new Set<object>();
  let cursorVec4 = params.initialCursorVec4;
  let usesCamera = false;
  let usesFrameTime = false;
  let needsLocalPos = false;
  let needsDerivTb = false;
  let hasDerivativeDiag = false;
  let fsDirectLightingDeltaWgsl: string | undefined;
  let fsIndirectLightingWgsl: string | undefined;
  let fsFinishLightingWgsl: string | undefined;

  const mergeStage = (stage: ReturnType<typeof compileLightingModelStage>): void => {
    helperParts.push(stage.helperWgsl);
    cursorVec4 = Math.max(cursorVec4, stage.extraVec4Count);
    allUniformSources.push(...stage.uniformSources);
    allUpdateNodes.push(...stage.updateNodes);
    for (const n of stage.extraUsedNodes) allExtraUsedNodes.add(n);
    usesCamera = usesCamera || stage.usesCamera;
    usesFrameTime = usesFrameTime || stage.usesFrameTime;
    needsLocalPos = needsLocalPos || stage.needsLocalPos;
    needsDerivTb = needsDerivTb || stage.needsDerivTb;
    hasDerivativeDiag = hasDerivativeDiag || stage.hasDerivativeDiag;
  };

  try {
    if (hasCustomDirect) {
      const compiledDir = compileCustomDirectLightingStage(lm, physProto, params, cursorVec4);
      mergeStage(compiledDir);
      fsDirectLightingDeltaWgsl = `      direct = direct + ${compiledDir.callExpr}.m0.rgb;`;
    }
    if (hasCustomIndirect) {
      const compiledInd = compileCustomIndirectLightingStage(lm, physProto, params, cursorVec4);
      mergeStage(compiledInd);
      fsIndirectLightingWgsl = [
        `    let _lm_ind_out = ${compiledInd.callExpr};`,
        '    indirect_diffuse = _lm_ind_out.m0.rgb;',
        '    indirect_specular = _lm_ind_out.m1.rgb;',
      ].join('\n');
    }
    if (hasCustomFinish) {
      const compiledFin = compileCustomFinishLightingStage(lm, physProto, params, cursorVec4);
      mergeStage(compiledFin);
      fsFinishLightingWgsl = [
        `  let _lm_fin_out = ${compiledFin.callExpr};`,
        '  sheen_direct = _lm_fin_out.m0.rgb;',
        '  sheen_indirect = _lm_fin_out.m1.rgb;',
        '  outgoing_lit = _lm_fin_out.m2.rgb;',
      ].join('\n');
    }
  } catch (err: unknown) {
    params.ledger?.record({
      severity: 'approximated',
      subsystem: 'tsl-material',
      code: 'custom-lighting-model-unsupported',
      detail: `Custom lightingModel (${lmName}) fell back to standard PBR: ${err instanceof Error ? err.message : String(err)}`,
      owner: describeThreeOwner(params.material),
    });
    return undefined;
  }

  return {
    helperWgsl: helperParts.join('\n'),
    ...(fsDirectLightingDeltaWgsl === undefined ? {} : { fsDirectLightingDeltaWgsl }),
    ...(fsIndirectLightingWgsl === undefined ? {} : { fsIndirectLightingWgsl }),
    ...(fsFinishLightingWgsl === undefined ? {} : { fsFinishLightingWgsl }),
    extraVec4Count: cursorVec4,
    uniformSources: allUniformSources,
    updateNodes: allUpdateNodes,
    extraUsedNodes: allExtraUsedNodes,
    usesCamera,
    usesFrameTime,
    needsLocalPos,
    needsDerivTb,
    hasDerivativeDiag,
  };
}

function buildCustomSurfaceHelperParts(
  decls: ExtractedDeclarations,
  resMapped: MappedResourcesResult,
  uniforms: UniformPackPlan,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsVaryingsStruct: string | undefined,
  vsPosFn: string | undefined,
  vsVarFn: string | undefined,
  customLighting?: CompiledCustomLightingModel,
): string {
  const rewrittenHelpers = Array.from(decls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, resMapped.identRewrites),
  );
  const helperParts: string[] = [];
  if (fragEval.needsDerivTb || customLighting?.needsDerivTb === true) {
    helperParts.push(FORGEAX_DERIV_TB_HELPER_WGSL);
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
  if (vsVaryingsStruct !== undefined && (vsPosFn !== undefined || vsVarFn !== undefined)) {
    helperParts.push(vsVaryingsStruct);
  }
  if (vsPosFn !== undefined) helperParts.push(vsPosFn);
  if (vsVarFn !== undefined) helperParts.push(vsVarFn);
  return helperParts.join('\n');
}

function buildCustomSurfaceVsHooks(
  skinned: boolean,
  passVertexIndex: boolean,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsPosFn: string | undefined,
  vsVarFn: string | undefined,
): { readonly vsDeformWgsl?: string; readonly vsExtraVaryingsWgsl?: string } {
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
  const vsExtraVaryingsWgsl =
    vsVarFn !== undefined
      ? [
          `  let _tsl_vvcol = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, tangent.w > 1.5);`,
          `  let _tsl_vnmat = mat3x3<f32>(${transformMat}[0].xyz, ${transformMat}[1].xyz, ${transformMat}[2].xyz);`,
          `  let _tsl_vinst = u32(max(obj.params1.x, 0.0) + 0.5);`,
          `  let _tsl_vs_out = forgeax_tsl_varyings(pos, normal, uv, tangent, _tsl_vvcol, _tsl_vinst, ${vidxExpr}, ${transformMat}, _tsl_vnmat, obj.params1.y);`,
          ...fragEval.extraVaryings.map((v) => `  out.${v.name} = _tsl_vs_out.${v.name};`),
        ].join('\n')
      : undefined;
  return {
    ...(vsDeformWgsl === undefined ? {} : { vsDeformWgsl }),
    ...(vsExtraVaryingsWgsl === undefined ? {} : { vsExtraVaryingsWgsl }),
  };
}

function assembleCustomSurfaceWgsl(
  skinned: boolean,
  materialAlphaTest: number,
  slots: AuthoredSlotMap,
  decls: ExtractedDeclarations,
  resMapped: MappedResourcesResult,
  uniforms: UniformPackPlan,
  fragEval: ReturnType<typeof buildFragmentEvalFunction>,
  vsVaryingsStruct: string | undefined,
  vsPosFn: string | undefined,
  vsVarFn: string | undefined,
  customLighting?: CompiledCustomLightingModel,
): {
  readonly wgsl: string;
  readonly shadowWgsl?: string | undefined;
  readonly shadowHasFragment: boolean;
} {
  const helperWgsl = buildCustomSurfaceHelperParts(
    decls,
    resMapped,
    uniforms,
    fragEval,
    vsVaryingsStruct,
    vsPosFn,
    vsVarFn,
    customLighting,
  );
  const passVertexIndex = resMapped.customVertAttrBinding !== undefined;
  const vsHooks = buildCustomSurfaceVsHooks(skinned, passVertexIndex, fragEval, vsPosFn, vsVarFn);
  const fsSurfaceWgsl = buildFsSurfaceAssignments(
    slots,
    fragEval.callArgs,
    resMapped.hijackedStdSlots,
  );
  const fsSpecularOverrideWgsl = buildFsSpecularOverrideWgsl(slots);
  const surfaceOptions = {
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
    ...(customLighting?.fsDirectLightingDeltaWgsl === undefined
      ? {}
      : { fsDirectLightingDeltaWgsl: customLighting.fsDirectLightingDeltaWgsl }),
    ...(customLighting?.fsIndirectLightingWgsl === undefined
      ? {}
      : { fsIndirectLightingWgsl: customLighting.fsIndirectLightingWgsl }),
    ...(customLighting?.fsFinishLightingWgsl === undefined
      ? {}
      : { fsFinishLightingWgsl: customLighting.fsFinishLightingWgsl }),
    unlit: slots.unlit,
    passLocalPos: fragEval.needsLocalPos || customLighting?.needsLocalPos === true,
    ...(passVertexIndex ? { passVertexIndex: true } : {}),
    customObjectParamsXY: true,
  };
  const diagPrefix =
    decls.hasDerivativeDiag || customLighting?.hasDerivativeDiag === true
      ? 'diagnostic( off, derivative_uniformity );\n'
      : '';
  const wgsl = `${diagPrefix}${buildKernel4BglCustomSurfaceWgsl(surfaceOptions)}`;
  const alphaTestActive =
    slots.hasAlphaTest ||
    slots.hasMask ||
    slots.hasCastShadow ||
    (materialAlphaTest > 0 && (slots.hasOpacity || slots.hasPosition));
  const needsCustomShadow = slots.hasPosition || alphaTestActive;
  const fsShadowWgsl =
    slots.hasCastShadow && slots.castShadowSlot >= 0
      ? `${fsSurfaceWgsl}\n  let _tsl_cs = tsl_out.m${slots.castShadowSlot};\n  alpha = clamp(_tsl_cs.a, 0.0, 1.0);\n  alpha_cutoff = max(alpha_cutoff, 0.5);`
      : fsSurfaceWgsl;
  const shadowWgsl = needsCustomShadow
    ? `${diagPrefix}${buildKernel4BglCustomShadowWgsl({
        ...surfaceOptions,
        alphaTest: alphaTestActive,
        fsShadowWgsl,
      })}`
    : undefined;
  return { wgsl, shadowWgsl, shadowHasFragment: alphaTestActive };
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
  return uNode.isModelNode === true && uniforms.skippedDeadGroupNames.has('object');
}

function filterSurfaceUpdateNodes(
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
}): DirectNodeSurfacePlan {
  const { material, bridgeMat, skinned, assembled, resMapped, uniforms, host } = params;
  const wgsl = assembled.wgsl;
  const shadowWgsl = assembled.shadowWgsl;
  const shadowShaderKey =
    shadowWgsl !== undefined
      ? `three-wgsl-shadow:${skinned ? 's' : 'r'}:${hashString(shadowWgsl)}`
      : undefined;
  const updateNodes = filterSurfaceUpdateNodes(params.rawUpdateNodes, uniforms);
  const flatUniformPlan = compileFlatUniformPlan(
    updateNodes,
    uniforms.uniformSources,
    uniforms.extraUsedNodes,
    resMapped.textureUniformSources,
    bridgeMat,
    uniforms.extraVec4Count,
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
    ...(shadowShaderKey === undefined ? {} : { shadowShaderKey }),
    ...(shadowWgsl === undefined
      ? {}
      : { shadowWgsl, shadowHasFragment: assembled.shadowHasFragment }),
    extraVec4Count: uniforms.extraVec4Count,
    ...(resMapped.customMaterialLayout === undefined
      ? {}
      : { customMaterialLayout: resMapped.customMaterialLayout }),
    textureBindings: resMapped.textureBindings,
    maxTextureSlot: resMapped.maxTextureSlot,
    ...(resMapped.primarySamplerSlot === undefined
      ? {}
      : { primarySamplerSlot: resMapped.primarySamplerSlot }),
    ...(resMapped.extraSamplerBindings === undefined
      ? {}
      : { extraSamplerBindings: resMapped.extraSamplerBindings }),
    storageBindings: resMapped.storageBindings,
    ...(resMapped.customInstAttrBinding === undefined
      ? {}
      : { customInstAttrBinding: resMapped.customInstAttrBinding }),
    ...(resMapped.customVertAttrBinding === undefined
      ? {}
      : { customVertAttrBinding: resMapped.customVertAttrBinding }),
    reflectors: resMapped.reflectors,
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
    (bridgeMat as unknown as { positionNode: unknown }).positionNode = (
      material as unknown as { positionNode: unknown }
    ).positionNode;
  }
  (bridgeMat as unknown as { fragmentNode: unknown }).fragmentNode = slots.fragmentNode;

  const { signature: attrSignature, proxy: compileGeo } = buildCompileProxyGeometry(geometry);
  const mesh = new Mesh(compileGeo, bridgeMat);
  const builder = createConcreteWgslNodeBuilder(mesh, host.renderer);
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
  const vsPosRaw = slots.hasPosition
    ? buildVertexPositionEvalFunction(
        vsWgsl,
        LOADER_PLACEHOLDER,
        resMapped.identRewrites,
        decls.privVars.has('positionLocal'),
        decls.privVars.has('normalLocal'),
        vsVaryingsStruct !== undefined,
        customAttrPrologue,
      )
    : undefined;
  const vsVarRaw =
    fragEvalRaw.extraVaryings.length > 0
      ? buildVertexVaryingsEvalFunction(
          vsWgsl,
          LOADER_PLACEHOLDER,
          resMapped.identRewrites,
          vsVaryingsStruct !== undefined,
          fragEvalRaw.extraVaryings,
          customAttrPrologue,
        )
      : undefined;
  const rewrittenHelperParts = Array.from(decls.helperFns.values()).map((fn) =>
    applyIdentRewrites(fn, resMapped.identRewrites),
  );
  const fsCode = [fragEvalRaw.fnWgsl, ...fragEvalRaw.callArgs, ...rewrittenHelperParts].join('\n');
  const activeCode =
    vsPosRaw !== undefined || vsVarRaw !== undefined
      ? `${fsCode}\n${vsPosRaw ?? ''}\n${vsVarRaw ?? ''}`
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
  const customLighting = compileCustomLightingModel({
    material,
    host,
    scene,
    camera,
    compileGeo,
    mainTextureBindings: resMapped.textureBindings,
    initialCursorVec4: baseUniforms.extraVec4Count,
    ledger,
  });
  const uniforms: UniformPackPlan =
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
  const rawUpdateNodes =
    customLighting !== undefined
      ? [...builder.updateNodes, ...customLighting.updateNodes]
      : builder.updateNodes;
  const fragEval: ExtractedFragmentEval = {
    ...fragEvalRaw,
    fnWgsl: fragEvalRaw.fnWgsl.replace(LOADER_PLACEHOLDER, uniforms.fsLoaderBody),
  };
  const vsPosFn = vsPosRaw?.replace(LOADER_PLACEHOLDER, uniforms.vsLoaderBody);
  const vsVarFn = vsVarRaw?.replace(LOADER_PLACEHOLDER, uniforms.vsLoaderBody);
  const assembled = assembleCustomSurfaceWgsl(
    skinned,
    material.alphaTest ?? 0,
    slots,
    decls,
    resMapped,
    uniforms,
    fragEval,
    vsVaryingsStruct,
    vsPosFn,
    vsVarFn,
    customLighting,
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
  });
}

const MAX_TSL_PLAN_TEMPLATES = 512;
const MAX_TSL_TEMPLATE_DEPTH = 64;
const MAX_TSL_TEMPLATE_NODES = 2048;

const TSL_SKIP_NODE_KEYS = new Set<string>([
  'id',
  'uuid',
  '_uuid',
  '_cacheKey',
  '_cacheKeyVersion',
  '_inspectorNode',
  '_matrixUniform',
  '_flipYUniform',
  '_samplerComparison',
  '_mergeable',
  'version',
  'updateType',
  'updateBeforeType',
  'updateAfterType',
  'global',
  'stackTrace',
  'parents',
  'isNode',
]);

interface TslTemplateLeaves {
  readonly uniformNodes: object[];
  readonly textureNodes: object[];
  readonly storageAttrs: ThreeStorageAttributeLike[];
}

interface TslTemplateWalkCtx {
  readonly material: Material;
  readonly visited: Map<object, number>;
  readonly parts: string[];
  readonly fnTokenMap: Map<string, string>;
  readonly fnHashes: string[];
  diskEligible: boolean;
  readonly leaves: TslTemplateLeaves;
}

interface TslTemplateWalkResult {
  readonly key: string;
  readonly diskKey: string | undefined;
  readonly fnHashes: readonly string[];
  readonly leaves: TslTemplateLeaves;
}

type TslTemplateTextureBindingSpec =
  | {
      readonly kind: 'material-ref';
      readonly base: DirectNodeSurfaceTextureBinding;
    }
  | {
      readonly kind: 'shared-texture-node';
      readonly base: DirectNodeSurfaceTextureBinding;
    }
  | {
      readonly kind: 'texture-node';
      readonly leafIndex: number;
      readonly useBase: boolean;
      readonly base: DirectNodeSurfaceTextureBinding;
    };

type TslTemplateFlatSourceSpec =
  | { readonly kind: 'uniform-leaf'; readonly leafIndex: number }
  | { readonly kind: 'texture-matrix'; readonly tbIndex: number }
  | { readonly kind: 'texture-flipy'; readonly tbIndex: number }
  | { readonly kind: 'static'; readonly source: FlatUniformSource };

interface TslTemplateFlatReaderSpec {
  readonly dstOffset: number;
  readonly endOffset: number;
  readonly valueKind: FlatUniformValueKind;
  readonly source: TslTemplateFlatSourceSpec;
}

interface TslTemplateStorageBindingSpec {
  readonly leafIndex: number;
  readonly base: DirectNodeSurfaceStorageBinding;
}

interface TslPlanTemplate {
  readonly shaderKey: string;
  readonly attrSignature: string;
  readonly wgsl: string;
  readonly shadowShaderKey?: string | undefined;
  readonly shadowWgsl?: string | undefined;
  readonly shadowHasFragment?: boolean | undefined;
  readonly extraVec4Count: number;
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly maxTextureSlot: number;
  readonly primarySamplerSlot?: number | undefined;
  readonly extraSamplerBindings?: readonly DirectNodeSurfaceSamplerBinding[] | undefined;
  readonly customInstAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: DirectCustomAttrBinding | undefined;
  readonly objectRefProp?: string | undefined;
  readonly usesFrameTime: boolean;
  readonly usesCamera: boolean;
  readonly uniformCount: number;
  readonly textureCount: number;
  readonly storageCount: number;
  readonly textureSpecs: readonly TslTemplateTextureBindingSpec[];
  readonly storageSpecs: readonly TslTemplateStorageBindingSpec[];
  readonly readerSpecs: readonly TslTemplateFlatReaderSpec[];
}

const tslFnIds = new WeakMap<object, number>();
const tslFnSourceHashes = new WeakMap<object, string>();
const tslFnFirstInstance = new Map<string, WeakRef<object>>();
const taintedTslFnHashes = new Set<string>();
let nextTslFnId = 1;
const tslPlanTemplates = new Map<string, TslPlanTemplate>();
let tslTemplateHits = 0;
let tslTemplateMisses = 0;
let sharedTemplateHost: ThreeWgslBuilderHost | undefined;
let sharedTemplateFrame: NodeFrame | undefined;

export function getDirectNodeSurfaceTemplateCacheStats(): {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly diskHits: number;
  readonly aotSeedHits: number;
  readonly aotSeedEntries: number;
  readonly diskStores: number;
  readonly diskEntries: number;
} {
  const disk = getDirectTslDiskCacheStats();
  return {
    size: tslPlanTemplates.size,
    hits: tslTemplateHits,
    misses: tslTemplateMisses,
    diskHits: disk.diskHits,
    aotSeedHits: disk.aotSeedHits,
    aotSeedEntries: disk.aotSeedEntries,
    diskStores: disk.diskStores,
    diskEntries: disk.diskEntries,
  };
}

/** Clears the in-memory TSL plan template cache (used in tests or forced warm-reload verification). */
export function clearDirectNodeSurfaceTemplateCache(): void {
  tslPlanTemplates.clear();
  tslTemplateHits = 0;
  tslTemplateMisses = 0;
}

function getTslFunctionDiskHash(fn: object): string | undefined {
  let hash = tslFnSourceHashes.get(fn);
  if (hash === undefined) {
    let source = '';
    try {
      source = Function.prototype.toString.call(fn);
    } catch {
      return undefined;
    }
    hash = `${hashTslString64(source)}:${source.length}`;
    tslFnSourceHashes.set(fn, hash);
  }
  if (taintedTslFnHashes.has(hash)) return undefined;
  const firstRef = tslFnFirstInstance.get(hash);
  const first = firstRef?.deref();
  if (first === undefined) {
    tslFnFirstInstance.set(hash, new WeakRef(fn));
  } else if (first !== fn) {
    // Two distinct JS Function instances share identical source text (closure factory):
    // taint this source hash so per-material closures never collide across launches.
    taintedTslFnHashes.add(hash);
    tslFnFirstInstance.delete(hash);
    evictPersistedTemplatesForFnHash(hash);
    return undefined;
  }
  return hash;
}

function getSharedTemplateRuntime(): {
  readonly host: ThreeWgslBuilderHost;
  readonly frame: NodeFrame;
} {
  if (sharedTemplateHost === undefined || sharedTemplateFrame === undefined) {
    const host = createThreeWgslBuilderHost({ lightingEnabled: false });
    const { scene, camera } = getFallbackSceneAndCamera();
    const frame = new NodeFrame();
    frame.renderer = host.renderer as never;
    frame.scene = scene as never;
    frame.camera = camera as never;
    sharedTemplateHost = host;
    sharedTemplateFrame = frame;
  }
  return { host: sharedTemplateHost, frame: sharedTemplateFrame };
}

function getTslFunctionId(fn: object): number {
  const existing = tslFnIds.get(fn);
  if (existing !== undefined) return existing;
  const id = nextTslFnId++;
  tslFnIds.set(fn, id);
  return id;
}

function describeTslTextureSignature(val: unknown): string {
  if (val === null || val === undefined || typeof val !== 'object') return 'none';
  const t = val as Record<string, unknown>;
  if (t.isTexture !== true) return 'other';
  const kind =
    t.isCubeTexture === true
      ? 'cube'
      : t.isDataArrayTexture === true || t.isCompressedArrayTexture === true
        ? 'arr'
        : t.isDepthTexture === true
          ? 'depth'
          : t.isVideoTexture === true || t.isExternalTexture === true
            ? 'ext'
            : '2d';
  const rt = t.isRenderTargetTexture === true || t.isFramebufferTexture === true ? 1 : 0;
  const cs = typeof t.colorSpace === 'string' ? t.colorSpace : '';
  const fy = t.flipY === false ? 0 : 1;
  const ch = typeof t.channel === 'number' ? t.channel : 0;
  return `${kind}:${rt}:${cs}:${fy}:${ch}`;
}

function describeUniformValueKind(val: unknown): string {
  if (val === null) return 'null';
  const t = typeof val;
  if (t !== 'object') return t;
  const r = val as Record<string, unknown>;
  if (r.isColor === true) return 'color';
  if (r.isVector2 === true) return 'vec2';
  if (r.isVector3 === true) return 'vec3';
  if (r.isVector4 === true) return 'vec4';
  if (r.isMatrix3 === true) return 'mat3';
  if (r.isMatrix4 === true) return 'mat4';
  if (r.isTexture === true) return `tex(${describeTslTextureSignature(val)})`;
  return (r.constructor as { readonly name?: string } | undefined)?.name ?? 'obj';
}

function appendMathValueSignature(r: Record<string, unknown>, parts: string[]): boolean {
  if (r.isVector2 === true) {
    parts.push(`v2(${String(r.x)},${String(r.y)})`);
    return true;
  }
  if (r.isVector3 === true) {
    parts.push(`v3(${String(r.x)},${String(r.y)},${String(r.z)})`);
    return true;
  }
  if (r.isVector4 === true) {
    parts.push(`v4(${String(r.x)},${String(r.y)},${String(r.z)},${String(r.w)})`);
    return true;
  }
  if (r.isColor === true) {
    parts.push(`c(${String(r.r)},${String(r.g)},${String(r.b)})`);
    return true;
  }
  if ((r.isMatrix3 === true || r.isMatrix4 === true) && Array.isArray(r.elements)) {
    parts.push(`m(${(r.elements as readonly number[]).join(',')})`);
    return true;
  }
  return false;
}

function appendPlainObjectSignature(
  obj: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  const keys = Object.keys(obj).sort();
  ctx.parts.push('{');
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    ctx.parts.push(`${k}=`);
    if (!appendTslValueSignature(obj[k], ctx, depth + 1)) return false;
    ctx.parts.push(',');
  }
  ctx.parts.push('}');
  return true;
}

function appendTslValueSignature(val: unknown, ctx: TslTemplateWalkCtx, depth: number): boolean {
  if (depth > MAX_TSL_TEMPLATE_DEPTH) return false;
  if (val === null) {
    ctx.parts.push('null');
    return true;
  }
  const t = typeof val;
  if (t === 'undefined') {
    ctx.parts.push('undef');
    return true;
  }
  if (t === 'number') {
    ctx.parts.push(Object.is(val, -0) ? '-0' : String(val));
    return true;
  }
  if (t === 'string' || t === 'boolean') {
    ctx.parts.push(`${t[0]}:${String(val)}`);
    return true;
  }
  if (t === 'function') {
    const fnObj = val as object;
    const fnToken = `fn#${getTslFunctionId(fnObj)}`;
    ctx.parts.push(fnToken);
    const fnHash = getTslFunctionDiskHash(fnObj);
    if (fnHash === undefined) {
      ctx.diskEligible = false;
    } else {
      ctx.fnTokenMap.set(fnToken, `fnSrc#${fnHash}`);
      if (!ctx.fnHashes.includes(fnHash)) ctx.fnHashes.push(fnHash);
    }
    return true;
  }
  if (t !== 'object') return false;
  if (Array.isArray(val)) {
    ctx.parts.push('[');
    for (let i = 0; i < val.length; i++) {
      if (!appendTslValueSignature(val[i], ctx, depth + 1)) return false;
      ctx.parts.push(',');
    }
    ctx.parts.push(']');
    return true;
  }
  const r = val as Record<string, unknown>;
  if (r.isNode === true) return appendTslNodeSignature(r, ctx, depth + 1);
  if (appendMathValueSignature(r, ctx.parts)) return true;
  const proto = Object.getPrototypeOf(val);
  if (proto === Object.prototype || proto === null) {
    return appendPlainObjectSignature(r, ctx, depth);
  }
  return false;
}

function appendNodePropertiesSignature(
  node: Record<string, unknown>,
  skipValue: boolean,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  const keys = Object.keys(node).sort();
  ctx.parts.push('(');
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    if (TSL_SKIP_NODE_KEYS.has(k)) continue;
    if (skipValue && (k === 'value' || k === '_value')) continue;
    if (k === 'material' && node.isMaterialReferenceNode === true) continue;
    ctx.parts.push(`${k}:`);
    if (!appendTslValueSignature(node[k], ctx, depth + 1)) return false;
    ctx.parts.push(';');
  }
  ctx.parts.push(')');
  return true;
}

function isDisallowedTemplateNode(node: Record<string, unknown>, material: Material): boolean {
  if (Object.hasOwn(node, 'update')) return true;
  if (node.target != null && typeof node.updateBefore === 'function') return true;
  if (node.isMaterialReferenceNode === true) {
    return node.material != null && node.material !== material;
  }
  return node.isReferenceNode === true || node.isReferenceBaseNode === true;
}

function appendTslNodeSignature(
  node: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  if (depth > MAX_TSL_TEMPLATE_DEPTH || ctx.visited.size >= MAX_TSL_TEMPLATE_NODES) return false;
  const prevId = ctx.visited.get(node);
  if (prevId !== undefined) {
    ctx.parts.push(`#${prevId}`);
    return true;
  }
  if (isDisallowedTemplateNode(node, ctx.material)) return false;
  const id = ctx.visited.size;
  ctx.visited.set(node, id);
  const ctor = node.constructor as { readonly type?: string; readonly name?: string } | undefined;
  ctx.parts.push(`N${id}<${ctor?.type ?? ctor?.name ?? ''}|${String(node.nodeType ?? '')}>`);

  if (node.isTextureNode === true) {
    ctx.leaves.textureNodes.push(node);
    ctx.parts.push(`T[${describeTslTextureSignature(node.value)}]`);
    return appendNodePropertiesSignature(node, true, ctx, depth);
  }
  if (node.isStorageBufferNode === true) {
    const attr = node.value as ThreeStorageAttributeLike | undefined;
    if (attr == null || typeof attr !== 'object') return false;
    ctx.leaves.storageAttrs.push(attr);
    const arrName = (
      attr.array as { readonly constructor?: { readonly name?: string } } | undefined
    )?.constructor?.name;
    ctx.parts.push(`S[${String(attr.itemSize ?? 0)}:${arrName ?? ''}]`);
    return appendNodePropertiesSignature(node, true, ctx, depth);
  }
  if (node.isUniformNode === true && node.isConstNode !== true) {
    ctx.leaves.uniformNodes.push(node);
    ctx.parts.push(`U[${describeUniformValueKind(node.value)}]`);
    return appendNodePropertiesSignature(node, true, ctx, depth);
  }
  return appendNodePropertiesSignature(node, false, ctx, depth);
}

function computeWalkDiskKey(ctx: TslTemplateWalkCtx, material: Material): string | undefined {
  if (!ctx.diskEligible) return undefined;
  // Only include an explicit per-material override of customProgramCacheKey;
  // NodeMaterial.prototype.customProgramCacheKey() hashes per-instance Node IDs.
  const customCacheKey =
    Object.hasOwn(material, 'customProgramCacheKey') &&
    typeof material.customProgramCacheKey === 'function'
      ? String(material.customProgramCacheKey() ?? '')
      : '';
  const diskParts =
    ctx.fnTokenMap.size === 0 ? ctx.parts : ctx.parts.map((seg) => ctx.fnTokenMap.get(seg) ?? seg);
  return hashTslString64(`${customCacheKey}|${diskParts.join('')}`);
}

function buildTslTemplateWalk(
  material: Material,
  skinned: boolean,
  attrSignature: string,
): TslTemplateWalkResult | undefined {
  const customHooks = detectCustomMaterialHooks(material);
  if (
    customHooks.hasCustomSpecular ||
    customHooks.hasCustomVariants ||
    customHooks.hasCustomLightingModel
  ) {
    return undefined;
  }
  const m = material as unknown as Record<string, unknown>;
  const isBasic = m.isMeshBasicMaterial === true || m.isMeshBasicNodeMaterial === true;
  const alphaTestPos = Number(m.alphaTest ?? 0) > 0;
  const header = [
    skinned ? 's' : 'r',
    attrSignature,
    String(m.type ?? ''),
    isBasic ? '1' : '0',
    alphaTestPos ? '1' : '0',
    m.vertexColors === true ? '1' : '0',
    m.transparent === true ? '1' : '0',
    m.fog === false ? '0' : '1',
    String(m.side ?? 0),
    describeTslTextureSignature(m.map),
    describeTslTextureSignature(m.normalMap),
    describeTslTextureSignature(m.roughnessMap),
    describeTslTextureSignature(m.metalnessMap),
    describeTslTextureSignature(m.emissiveMap),
    describeTslTextureSignature(m.aoMap),
  ].join('|');
  const ctx: TslTemplateWalkCtx = {
    material,
    visited: new Map(),
    parts: [header, '||'],
    fnTokenMap: new Map(),
    fnHashes: [],
    diskEligible: true,
    leaves: { uniformNodes: [], textureNodes: [], storageAttrs: [] },
  };
  for (let i = 0; i < DIRECT_SURFACE_ROOTS.length; i++) {
    const key = DIRECT_SURFACE_ROOTS[i] as string;
    const root = m[key];
    if (root == null) continue;
    ctx.parts.push(`${key}=`);
    if (!appendTslValueSignature(root, ctx, 0)) return undefined;
    ctx.parts.push('|');
  }
  return {
    key: ctx.parts.join(''),
    diskKey: computeWalkDiskKey(ctx, material),
    fnHashes: ctx.fnHashes,
    leaves: ctx.leaves,
  };
}

function findTextureLeafMatch(
  target: object,
  textureNodes: readonly object[],
): { readonly leafIndex: number; readonly useBase: boolean } | undefined {
  for (let i = 0; i < textureNodes.length; i++) {
    const leaf = textureNodes[i] as { getBase?: () => unknown };
    if (leaf === target) return { leafIndex: i, useBase: false };
    if (typeof leaf.getBase === 'function' && leaf.getBase() === target) {
      return { leafIndex: i, useBase: true };
    }
  }
  return undefined;
}

function mapTemplateTextureSpecs(
  bindings: readonly DirectNodeSurfaceTextureBinding[],
  leaves: TslTemplateLeaves,
): TslTemplateTextureBindingSpec[] | undefined {
  const specs: TslTemplateTextureBindingSpec[] = [];
  for (let i = 0; i < bindings.length; i++) {
    const tb = bindings[i] as DirectNodeSurfaceTextureBinding;
    if (tb.reflectorBase !== undefined) return undefined;
    if (tb.materialRef !== undefined) {
      if (tb.materialRef.explicitMaterial !== undefined) return undefined;
      specs.push({
        kind: 'material-ref',
        base: {
          name: tb.name,
          slot: tb.slot,
          group1Binding: tb.group1Binding,
          wgslType: tb.wgslType,
          visibility: tb.visibility,
          materialRef: tb.materialRef,
        },
      });
      continue;
    }
    if (tb.textureNode === undefined) return undefined;
    const match = findTextureLeafMatch(tb.textureNode, leaves.textureNodes);
    if (match === undefined) {
      // TextureNode captured inside a shared-identity Fn closure (same JS Function object => same node).
      specs.push({ kind: 'shared-texture-node', base: tb });
      continue;
    }
    specs.push({
      kind: 'texture-node',
      leafIndex: match.leafIndex,
      useBase: match.useBase,
      base: {
        name: tb.name,
        slot: tb.slot,
        group1Binding: tb.group1Binding,
        wgslType: tb.wgslType,
        visibility: tb.visibility,
      },
    });
  }
  return specs;
}

function mapTemplateFlatSource(
  source: FlatUniformSource,
  leaves: TslTemplateLeaves,
  textureBindings: readonly DirectNodeSurfaceTextureBinding[],
): TslTemplateFlatSourceSpec | undefined {
  if (source.kind === 'uniform-node') {
    const leafIndex = leaves.uniformNodes.indexOf(source.node);
    // Unmatched UniformNode inside a shared-identity Fn closure is shared across all callers of that Fn.
    return leafIndex >= 0 ? { kind: 'uniform-leaf', leafIndex } : { kind: 'static', source };
  }
  if (source.kind === 'frame-time' || source.kind === 'camera-matrix') {
    return { kind: 'static', source };
  }
  if (source.kind === 'material-ref') {
    return source.explicitMaterial === undefined ? { kind: 'static', source } : undefined;
  }
  if (source.kind === 'texture-matrix' || source.kind === 'texture-flipy') {
    const tbIndex = textureBindings.indexOf(source.binding);
    return tbIndex >= 0 ? { kind: source.kind, tbIndex } : undefined;
  }
  return undefined;
}

function hasInlineCustomAttrs(binding: DirectCustomAttrBinding | undefined): boolean {
  if (binding === undefined) return false;
  for (let i = 0; i < binding.slots.length; i++) {
    if (binding.slots[i]?.inlineAttribute !== undefined) return true;
  }
  return false;
}

function compileTemplateFromPlan(
  plan: DirectNodeSurfacePlan,
  leaves: TslTemplateLeaves,
): TslPlanTemplate | undefined {
  const flatPlan = plan.flatUniformPlan;
  if (flatPlan === undefined || flatPlan.updateNodes.length > 0 || plan.reflectors.length > 0) {
    return undefined;
  }
  if (
    hasInlineCustomAttrs(plan.customInstAttrBinding) ||
    hasInlineCustomAttrs(plan.customVertAttrBinding)
  ) {
    return undefined;
  }
  const textureSpecs = mapTemplateTextureSpecs(plan.textureBindings, leaves);
  if (textureSpecs === undefined) return undefined;
  const storageSpecs: TslTemplateStorageBindingSpec[] = [];
  for (let i = 0; i < plan.storageBindings.length; i++) {
    const sb = plan.storageBindings[i] as DirectNodeSurfaceStorageBinding;
    const leafIndex = leaves.storageAttrs.indexOf(sb.attribute);
    if (leafIndex < 0) return undefined;
    storageSpecs.push({ leafIndex, base: sb });
  }
  const readerSpecs: TslTemplateFlatReaderSpec[] = [];
  for (let i = 0; i < flatPlan.readers.length; i++) {
    const r = flatPlan.readers[i] as FlatUniformReader;
    const mapped = mapTemplateFlatSource(r.source, leaves, plan.textureBindings);
    if (mapped === undefined) return undefined;
    readerSpecs.push({
      dstOffset: r.dstOffset,
      endOffset: r.endOffset,
      valueKind: r.valueKind,
      source: mapped,
    });
  }
  return {
    shaderKey: plan.shaderKey,
    attrSignature: plan.attrSignature,
    wgsl: plan.wgsl,
    shadowShaderKey: plan.shadowShaderKey,
    shadowWgsl: plan.shadowWgsl,
    shadowHasFragment: plan.shadowHasFragment,
    extraVec4Count: plan.extraVec4Count,
    customMaterialLayout: plan.customMaterialLayout,
    maxTextureSlot: plan.maxTextureSlot,
    primarySamplerSlot: plan.primarySamplerSlot,
    extraSamplerBindings: plan.extraSamplerBindings,
    customInstAttrBinding: plan.customInstAttrBinding,
    customVertAttrBinding: plan.customVertAttrBinding,
    objectRefProp: plan.objectRefProp,
    usesFrameTime: plan.usesFrameTime,
    usesCamera: plan.usesCamera,
    uniformCount: leaves.uniformNodes.length,
    textureCount: leaves.textureNodes.length,
    storageCount: leaves.storageAttrs.length,
    textureSpecs,
    storageSpecs,
    readerSpecs,
  };
}

function rebindTemplateTextureBindings(
  specs: readonly TslTemplateTextureBindingSpec[],
  textureNodes: readonly object[],
): DirectNodeSurfaceTextureBinding[] {
  const textureBindings: DirectNodeSurfaceTextureBinding[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i] as TslTemplateTextureBindingSpec;
    if (spec.kind === 'material-ref' || spec.kind === 'shared-texture-node') {
      textureBindings.push(spec.base);
      continue;
    }
    const rawLeaf = textureNodes[spec.leafIndex] as {
      readonly value?: unknown;
      getBase?: () => unknown;
    };
    const targetNode = (
      spec.useBase && typeof rawLeaf.getBase === 'function' ? rawLeaf.getBase() : rawLeaf
    ) as { readonly value?: unknown };
    const texVal = targetNode?.value;
    textureBindings.push({
      ...spec.base,
      textureNode: targetNode,
      ...(texVal != null && typeof texVal === 'object' ? { texture: texVal as Texture } : {}),
    });
  }
  return textureBindings;
}

function rebindTemplateFlatReaders(
  specs: readonly TslTemplateFlatReaderSpec[],
  uniformNodes: readonly object[],
  textureBindings: readonly DirectNodeSurfaceTextureBinding[],
): FlatUniformReader[] {
  const readers: FlatUniformReader[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i] as TslTemplateFlatReaderSpec;
    const src = spec.source;
    let boundSource: FlatUniformSource;
    if (src.kind === 'uniform-leaf') {
      boundSource = {
        kind: 'uniform-node',
        node: uniformNodes[src.leafIndex] as { readonly value?: unknown },
      };
    } else if (src.kind === 'texture-matrix') {
      boundSource = {
        kind: 'texture-matrix',
        binding: textureBindings[src.tbIndex] as DirectNodeSurfaceTextureBinding,
      };
    } else if (src.kind === 'texture-flipy') {
      boundSource = {
        kind: 'texture-flipy',
        binding: textureBindings[src.tbIndex] as DirectNodeSurfaceTextureBinding,
      };
    } else {
      boundSource = src.source;
    }
    readers.push({
      dstOffset: spec.dstOffset,
      endOffset: spec.endOffset,
      valueKind: spec.valueKind,
      source: boundSource,
    });
  }
  return readers;
}

function instantiatePlanFromTemplate(
  tmpl: TslPlanTemplate,
  material: Material,
  leaves: TslTemplateLeaves,
): DirectNodeSurfacePlan | undefined {
  if (
    leaves.uniformNodes.length !== tmpl.uniformCount ||
    leaves.textureNodes.length !== tmpl.textureCount ||
    leaves.storageAttrs.length !== tmpl.storageCount
  ) {
    return undefined;
  }
  const textureBindings = rebindTemplateTextureBindings(tmpl.textureSpecs, leaves.textureNodes);
  const storageBindings: DirectNodeSurfaceStorageBinding[] = tmpl.storageSpecs.map((spec) => ({
    name: spec.base.name,
    group1Binding: spec.base.group1Binding,
    visibility: spec.base.visibility,
    attribute: leaves.storageAttrs[spec.leafIndex] as ThreeStorageAttributeLike,
  }));
  const readers = rebindTemplateFlatReaders(tmpl.readerSpecs, leaves.uniformNodes, textureBindings);
  const { host, frame } = getSharedTemplateRuntime();
  return {
    shaderKey: tmpl.shaderKey,
    attrSignature: tmpl.attrSignature,
    wgsl: tmpl.wgsl,
    ...(tmpl.shadowShaderKey === undefined ? {} : { shadowShaderKey: tmpl.shadowShaderKey }),
    ...(tmpl.shadowWgsl === undefined
      ? {}
      : { shadowWgsl: tmpl.shadowWgsl, shadowHasFragment: tmpl.shadowHasFragment }),
    extraVec4Count: tmpl.extraVec4Count,
    ...(tmpl.customMaterialLayout === undefined
      ? {}
      : { customMaterialLayout: tmpl.customMaterialLayout }),
    textureBindings,
    maxTextureSlot: tmpl.maxTextureSlot,
    ...(tmpl.primarySamplerSlot === undefined
      ? {}
      : { primarySamplerSlot: tmpl.primarySamplerSlot }),
    ...(tmpl.extraSamplerBindings === undefined
      ? {}
      : { extraSamplerBindings: tmpl.extraSamplerBindings }),
    storageBindings,
    ...(tmpl.customInstAttrBinding === undefined
      ? {}
      : { customInstAttrBinding: tmpl.customInstAttrBinding }),
    ...(tmpl.customVertAttrBinding === undefined
      ? {}
      : { customVertAttrBinding: tmpl.customVertAttrBinding }),
    reflectors: [],
    ...(tmpl.objectRefProp === undefined ? {} : { objectRefProp: tmpl.objectRefProp }),
    usesFrameTime: tmpl.usesFrameTime,
    usesCamera: tmpl.usesCamera,
    rootsSnapshot: snapshotSurfaceRoots(material),
    host,
    frame,
    updateNodes: [],
    uniformSources: [],
    flatUniformPlan: { updateNodes: [], readers },
  };
}

function storeTslPlanTemplate(key: string, tmpl: TslPlanTemplate): void {
  if (tslPlanTemplates.size >= MAX_TSL_PLAN_TEMPLATES) {
    const oldest = tslPlanTemplates.keys().next().value;
    if (oldest !== undefined) tslPlanTemplates.delete(oldest);
  }
  tslPlanTemplates.set(key, tmpl);
}

function fromPersistedTslTemplate(persisted: PersistedTslPlanTemplate): TslPlanTemplate {
  return {
    ...persisted,
    storageSpecs: persisted.storageSpecs.map((s) => ({
      leafIndex: s.leafIndex,
      base: {
        ...s.base,
        attribute: undefined as unknown as ThreeStorageAttributeLike,
      },
    })),
  };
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
    let cached = tslPlanTemplates.get(walk.key);
    if (cached === undefined && walk.diskKey !== undefined) {
      const fromDisk = lookupPersistedTslTemplate(walk.diskKey, taintedTslFnHashes);
      if (fromDisk !== undefined) {
        cached = fromPersistedTslTemplate(fromDisk);
        storeTslPlanTemplate(walk.key, cached);
      }
    }
    if (cached !== undefined) {
      const instantiated = instantiatePlanFromTemplate(cached, material, walk.leaves);
      if (instantiated !== undefined) {
        tslTemplateHits += 1;
        return instantiated;
      }
    }
  }
  tslTemplateMisses += 1;
  try {
    const plan = compileSurfaceWithWgslBuilder(material, skinned, geometry, ledger);
    if (walk !== undefined) {
      const tmpl = compileTemplateFromPlan(plan, walk.leaves);
      if (tmpl !== undefined) {
        storeTslPlanTemplate(walk.key, tmpl);
        if (walk.diskKey !== undefined) {
          const persisted = serializePersistableTslTemplate(tmpl, walk.fnHashes);
          if (persisted !== undefined) {
            storePersistedTslTemplate(walk.diskKey, persisted);
          }
        }
      }
    }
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
  directNodeSurfaceTexturesMatchInline,
  extractFallbackNodeColorTexture,
  packDirectNodeSurfaceExtraParams,
  readDirectNodeSurfaceTextures,
  readDirectNodeSurfaceTexturesInto,
} from './direct-node-surface-packer';
export {
  type DirectTslTemplateStore,
  flushDirectTslTemplateDiskCache,
  getDirectTslDiskCacheStats,
  setDirectTslTemplateStore,
};
