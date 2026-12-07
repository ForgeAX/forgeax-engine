// Isomorphic TSL material template-walk, in-memory cache, and disk-cache instantiation
// for DirectNodeSurface compilation.

import type { KernelCustomMaterialLayoutEntry } from '@forgeax/engine-render-kernel';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import type { Material, Texture } from 'three/src/Three.Core.js';
import type {
  DirectCustomAttrBinding,
  DirectNodeSurfacePlan,
  DirectNodeSurfaceSamplerBinding,
  DirectNodeSurfaceStorageBinding,
  DirectNodeSurfaceTextureBinding,
  FlatUniformReader,
  FlatUniformSource,
  FlatUniformValueKind,
} from './direct-node-surface';
import {
  DIRECT_SURFACE_ROOTS,
  detectCustomMaterialHooks,
  getFallbackSceneAndCamera,
  snapshotSurfaceRoots,
} from './direct-node-surface-slots';
import {
  evictPersistedTemplatesForFnHash,
  getDirectTslDiskCacheStats,
  hashTslString64,
  lookupPersistedTslTemplate,
  type PersistedTslPlanTemplate,
  serializePersistableTslTemplate,
  storePersistedTslTemplate,
} from './direct-tsl-disk-cache';
import {
  createThreeWgslBuilderHost,
  type ThreeStorageAttributeLike,
  type ThreeWgslBuilderHost,
} from './direct-tsl-wgsl-host';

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

export function buildTslTemplateWalk(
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
  if (
    flatPlan === undefined ||
    flatPlan.updateNodes.length > 0 ||
    plan.reflectors.length > 0 ||
    plan.usesViewportDepth === true ||
    plan.usesViewportColor === true ||
    plan.lightsOverrideExtraSlot !== undefined
  ) {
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

export function tryInstantiateCachedTslPlan(
  walk: TslTemplateWalkResult,
  material: Material,
): DirectNodeSurfacePlan | undefined {
  let cached = tslPlanTemplates.get(walk.key);
  if (cached === undefined && walk.diskKey !== undefined) {
    const fromDisk = lookupPersistedTslTemplate(walk.diskKey, taintedTslFnHashes);
    if (fromDisk !== undefined) {
      cached = fromPersistedTslTemplate(fromDisk);
      storeTslPlanTemplate(walk.key, cached);
    }
  }
  if (cached === undefined) return undefined;
  const instantiated = instantiatePlanFromTemplate(cached, material, walk.leaves);
  if (instantiated !== undefined) {
    tslTemplateHits += 1;
    return instantiated;
  }
  return undefined;
}

export function recordTslTemplateMiss(): void {
  tslTemplateMisses += 1;
}

export function cacheCompiledTslPlan(
  walk: TslTemplateWalkResult,
  plan: DirectNodeSurfacePlan,
): void {
  const tmpl = compileTemplateFromPlan(plan, walk.leaves);
  if (tmpl === undefined) return;
  storeTslPlanTemplate(walk.key, tmpl);
  if (walk.diskKey !== undefined) {
    const persisted = serializePersistableTslTemplate(tmpl, walk.fnHashes);
    if (persisted !== undefined) {
      storePersistedTslTemplate(walk.diskKey, persisted);
    }
  }
}
