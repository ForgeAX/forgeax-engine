// Isomorphic TSL material template-walk, in-memory cache, and disk-cache instantiation
// for DirectNodeSurface compilation.

import type { KernelCustomMaterialLayoutEntry } from '@forgeax/engine-render-kernel';
import {
  modelNormalMatrix as tslModelNormalMatrix,
  modelWorldMatrixInverse as tslModelWorldMatrixInverse,
} from 'three/src/nodes/accessors/ModelNode.js';
import NodeFrame from 'three/src/nodes/core/NodeFrame.js';
import {
  screenDPR as tslScreenDPR,
  screenSize as tslScreenSize,
  viewport as tslViewport,
} from 'three/src/nodes/display/ScreenNode.js';
import { type Material, Mesh, type Texture } from 'three/src/Three.Core.js';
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
import { finalizeFlatUniformPlan } from './direct-node-surface-packer';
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
  type PersistedBuiltinUniformKind,
  type PersistedBuiltinUpdateNodeKind,
  type PersistedTslPlanTemplate,
  type PersistedUpdateNodeSpec,
  serializePersistableTslTemplate,
  storePersistedTslTemplate,
} from './direct-tsl-disk-cache';
import {
  createThreeWgslBuilderHost,
  type ThreeStorageAttributeLike,
  type ThreeWgslBuilderHost,
} from './direct-tsl-wgsl-host';

const MAX_TSL_PLAN_TEMPLATES = 1024;
const MAX_TSL_TEMPLATE_DEPTH = 256;
const MAX_TSL_TEMPLATE_NODES = 8192;
const DIRECT_SURFACE_ROOT_SET = new Set<string>(DIRECT_SURFACE_ROOTS);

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
  readonly fnHashes: string[];
  diskEligible: boolean;
  readonly leaves: TslTemplateLeaves;
  // Unified 128-bit streaming AST hash shared by both in-memory and disk keys.
  h0: number;
  h1: number;
  h2: number;
  h3: number;
  // Position-bound 64-bit sidebands updated only at function nodes (0-3 per material):
  // in-memory uses process-local function identity IDs; disk uses source hashes.
  fnM0: number;
  fnM1: number;
  fnD0: number;
  fnD1: number;
}

const HASH_F64_BUF = new Float64Array(1);
const HASH_U32_VIEW = new Uint32Array(HASH_F64_BUF.buffer);

interface CachedCtorKeyOrder {
  readonly raw: readonly string[];
  readonly sortedFiltered: readonly string[];
  readonly keyH0: readonly number[];
  readonly keyH1: readonly number[];
}

const nodeCtorKeyOrderCache = new WeakMap<object, CachedCtorKeyOrder>();

function hashStringPair(str: string): readonly [number, number] {
  const len = str.length;
  let s0 = (0x811c9dc5 ^ len) | 0;
  let s1 = (0x9e3779b9 + len) | 0;
  let i = 0;
  for (; i + 1 < len; i += 2) {
    const w = str.charCodeAt(i) | (str.charCodeAt(i + 1) << 16);
    s0 = Math.imul(s0 ^ w, 0x01000193);
    s1 = ((s1 + s0) ^ (w >>> 7)) | 0;
  }
  if (i < len) {
    const w = str.charCodeAt(i);
    s0 = Math.imul(s0 ^ w, 0x01000193);
    s1 = ((s1 + s0) ^ (w >>> 7)) | 0;
  }
  return [s0, s1];
}

function buildKeyOrderEntry(
  raw: readonly string[],
  sortedFiltered: readonly string[],
): CachedCtorKeyOrder {
  const keyH0: number[] = new Array(sortedFiltered.length);
  const keyH1: number[] = new Array(sortedFiltered.length);
  for (let i = 0; i < sortedFiltered.length; i++) {
    const [h0, h1] = hashStringPair(sortedFiltered[i] as string);
    keyH0[i] = h0;
    keyH1[i] = h1;
  }
  return { raw, sortedFiltered, keyH0, keyH1 };
}

function getSortedFilteredNodeKeys(node: Record<string, unknown>): CachedCtorKeyOrder {
  const raw = Object.keys(node);
  const ctor = node.constructor;
  if (typeof ctor === 'function') {
    const cached = nodeCtorKeyOrderCache.get(ctor);
    if (cached !== undefined && cached.raw.length === raw.length) {
      let match = true;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== cached.raw[i]) {
          match = false;
          break;
        }
      }
      if (match) return cached;
    }
    const filtered: string[] = [];
    for (let i = 0; i < raw.length; i++) {
      const k = raw[i] as string;
      if (!TSL_SKIP_NODE_KEYS.has(k)) filtered.push(k);
    }
    filtered.sort();
    const entry = buildKeyOrderEntry(raw, filtered);
    if (cached === undefined) {
      nodeCtorKeyOrderCache.set(ctor, entry);
    }
    return entry;
  }
  const filtered: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const k = raw[i] as string;
    if (!TSL_SKIP_NODE_KEYS.has(k)) filtered.push(k);
  }
  filtered.sort();
  return buildKeyOrderEntry(raw, filtered);
}

function hashFeedU32Both(ctx: TslTemplateWalkCtx, v: number): void {
  const u = v | 0;
  const h0 = Math.imul(ctx.h0 ^ u, 0x01000193);
  const h1 = Math.imul(ctx.h1 ^ (u + h0), 0x85ebca6b);
  ctx.h0 = h0;
  ctx.h1 = h1;
  const h2 = ((ctx.h2 + h0) ^ (h1 >>> 11)) | 0;
  ctx.h2 = h2;
  ctx.h3 = ((ctx.h3 ^ h1) + (h2 >>> 13)) | 0;
}

function hashFeedStrBoth(ctx: TslTemplateWalkCtx, str: string): void {
  const len = str.length;
  let s0 = (0x811c9dc5 ^ len) | 0;
  let s1 = (0x9e3779b9 + len) | 0;
  let i = 0;
  for (; i + 1 < len; i += 2) {
    const w = str.charCodeAt(i) | (str.charCodeAt(i + 1) << 16);
    s0 = Math.imul(s0 ^ w, 0x01000193);
    s1 = ((s1 + s0) ^ (w >>> 7)) | 0;
  }
  if (i < len) {
    const w = str.charCodeAt(i);
    s0 = Math.imul(s0 ^ w, 0x01000193);
    s1 = ((s1 + s0) ^ (w >>> 7)) | 0;
  }
  hashFeedU32Both(ctx, s0);
  hashFeedU32Both(ctx, s1);
}

function hashFeedF64Both(ctx: TslTemplateWalkCtx, v: number): void {
  // Canonicalize NaN bit patterns while preserving -0 vs +0 via IEEE-754 sign bit.
  HASH_F64_BUF[0] = Number.isNaN(v) ? Number.NaN : v;
  hashFeedU32Both(ctx, HASH_U32_VIEW[0] as number);
  hashFeedU32Both(ctx, HASH_U32_VIEW[1] as number);
}

function fmix32(h: number): number {
  let x = h | 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

function formatHex128(
  h0: number,
  h1: number,
  h2: number,
  h3: number,
  s0: number,
  s1: number,
): string {
  const a0 = fmix32(h0 ^ s0 ^ (h3 >>> 11));
  const a1 = fmix32(h1 ^ s1 ^ (a0 >>> 7));
  const a2 = fmix32(h2 ^ (s0 + a1));
  const a3 = fmix32(h3 ^ (s1 + a2));
  return `${a0.toString(16).padStart(8, '0')}${a1.toString(16).padStart(8, '0')}${a2.toString(16).padStart(8, '0')}${a3.toString(16).padStart(8, '0')}`;
}

const TAG_NULL = 0x01;
const TAG_UNDEF = 0x02;
const TAG_NUM = 0x03;
const TAG_STR = 0x04;
const TAG_BOOL = 0x05;
const TAG_FN = 0x06;
const TAG_SELF_MAT = 0x07;
const TAG_ARR_START = 0x08;
const TAG_ARR_END = 0x09;
const TAG_OBJ_START = 0x0a;
const TAG_OBJ_END = 0x0b;
const TAG_NODE_REF = 0x0c;
const TAG_NODE_START = 0x0d;
const TAG_NODE_END = 0x0e;
const TAG_V2 = 0x0f;
const TAG_V3 = 0x10;
const TAG_V4 = 0x11;
const TAG_COLOR = 0x12;
const TAG_MAT = 0x13;
const TAG_BA = 0x14;
const TAG_BM = 0x15;
const TAG_MR_TEX = 0x16;
const TAG_MR_VAL = 0x17;
const TAG_TEX_NODE = 0x18;
const TAG_STORAGE_NODE = 0x19;
const TAG_UNIFORM_NODE = 0x1a;
const TAG_PROP = 0x1b;
const TAG_ROOT = 0x1c;
const TAG_HOOKS = 0x1d;
const TAG_TEX_SIG = 0x1e;
const TAG_VAL_KIND = 0x1f;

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
      readonly textureNodeRef: WeakRef<{ readonly value?: unknown }>;
      readonly textureRef?: WeakRef<Texture> | undefined;
    }
  | {
      readonly kind: 'texture-node';
      readonly leafIndex: number;
      readonly useBase: boolean;
      readonly base: DirectNodeSurfaceTextureBinding;
    };

type TslTemplateUpdateNodeSpec =
  | PersistedUpdateNodeSpec
  | { readonly kind: 'shared-update-node'; readonly nodeRef: WeakRef<object> };

type TslTemplateFlatSourceSpec =
  | { readonly kind: 'uniform-leaf'; readonly leafIndex: number }
  | { readonly kind: 'builtin-uniform'; readonly builtin: PersistedBuiltinUniformKind }
  | { readonly kind: 'texture-matrix'; readonly tbIndex: number }
  | { readonly kind: 'texture-flipy'; readonly tbIndex: number }
  | {
      readonly kind: 'shared-uniform-node';
      readonly nodeRef: WeakRef<{ readonly value?: unknown }>;
    }
  | { readonly kind: 'static'; readonly source: FlatUniformSource };

interface TslTemplateFlatReaderSpec {
  readonly dstOffset: number;
  readonly endOffset: number;
  readonly valueKind: FlatUniformValueKind;
  readonly source: TslTemplateFlatSourceSpec;
}

interface TslTemplateStorageBindingSpec {
  readonly leafIndex: number;
  readonly base: {
    readonly name: string;
    readonly group1Binding: number;
    readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  };
}

interface TslPlanTemplate {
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
  readonly updateNodeSpecs?: readonly TslTemplateUpdateNodeSpec[] | undefined;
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

function isTemplateWeakRefExpired(tmpl: TslPlanTemplate): boolean {
  for (let i = 0; i < tmpl.textureSpecs.length; i++) {
    const spec = tmpl.textureSpecs[i];
    if (spec?.kind === 'shared-texture-node') {
      if (spec.textureNodeRef.deref() === undefined) return true;
      if (spec.textureRef !== undefined && spec.textureRef.deref() === undefined) return true;
    }
  }
  for (let i = 0; i < tmpl.readerSpecs.length; i++) {
    const src = tmpl.readerSpecs[i]?.source;
    if (src?.kind === 'shared-uniform-node' && src.nodeRef.deref() === undefined) {
      return true;
    }
  }
  if (tmpl.updateNodeSpecs !== undefined) {
    for (let i = 0; i < tmpl.updateNodeSpecs.length; i++) {
      const spec = tmpl.updateNodeSpecs[i];
      if (spec?.kind === 'shared-update-node' && spec.nodeRef.deref() === undefined) {
        return true;
      }
    }
  }
  return false;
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
    frame.object = new Mesh() as never;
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

function hashFeedTextureSignature(val: unknown, ctx: TslTemplateWalkCtx): void {
  hashFeedU32Both(ctx, TAG_TEX_SIG);
  if (val === null || val === undefined || typeof val !== 'object') {
    hashFeedU32Both(ctx, 0);
    return;
  }
  const t = val as Record<string, unknown>;
  if (t.isTexture !== true) {
    hashFeedU32Both(ctx, 1);
    return;
  }
  const kindCode =
    t.isCubeTexture === true
      ? 2
      : t.isDataArrayTexture === true || t.isCompressedArrayTexture === true
        ? 3
        : t.isDepthTexture === true
          ? 4
          : t.isVideoTexture === true || t.isExternalTexture === true
            ? 5
            : 6;
  const rt = t.isRenderTargetTexture === true || t.isFramebufferTexture === true ? 1 : 0;
  const fy = t.flipY === false ? 0 : 1;
  const ch = typeof t.channel === 'number' ? t.channel | 0 : 0;
  hashFeedU32Both(ctx, (kindCode << 8) | (rt << 2) | fy);
  hashFeedU32Both(ctx, ch);
  hashFeedStrBoth(ctx, typeof t.colorSpace === 'string' ? t.colorSpace : '');
}

function hashFeedUniformValueKind(val: unknown, ctx: TslTemplateWalkCtx): void {
  hashFeedU32Both(ctx, TAG_VAL_KIND);
  if (val === null) {
    hashFeedU32Both(ctx, 0);
    return;
  }
  const t = typeof val;
  if (t !== 'object') {
    hashFeedStrBoth(ctx, t);
    return;
  }
  const r = val as Record<string, unknown>;
  if (r.isColor === true) {
    hashFeedU32Both(ctx, 1);
    return;
  }
  if (r.isVector2 === true) {
    hashFeedU32Both(ctx, 2);
    return;
  }
  if (r.isVector3 === true) {
    hashFeedU32Both(ctx, 3);
    return;
  }
  if (r.isVector4 === true) {
    hashFeedU32Both(ctx, 4);
    return;
  }
  if (r.isMatrix3 === true) {
    hashFeedU32Both(ctx, 5);
    return;
  }
  if (r.isMatrix4 === true) {
    hashFeedU32Both(ctx, 6);
    return;
  }
  if (r.isTexture === true) {
    hashFeedU32Both(ctx, 7);
    hashFeedTextureSignature(val, ctx);
    return;
  }
  hashFeedU32Both(ctx, 8);
  hashFeedStrBoth(ctx, (r.constructor as { readonly name?: string } | undefined)?.name ?? 'obj');
}

function appendMathValueSignature(r: Record<string, unknown>, ctx: TslTemplateWalkCtx): boolean {
  if (r.isVector2 === true) {
    hashFeedU32Both(ctx, TAG_V2);
    hashFeedF64Both(ctx, Number(r.x));
    hashFeedF64Both(ctx, Number(r.y));
    return true;
  }
  if (r.isVector3 === true) {
    hashFeedU32Both(ctx, TAG_V3);
    hashFeedF64Both(ctx, Number(r.x));
    hashFeedF64Both(ctx, Number(r.y));
    hashFeedF64Both(ctx, Number(r.z));
    return true;
  }
  if (r.isVector4 === true) {
    hashFeedU32Both(ctx, TAG_V4);
    hashFeedF64Both(ctx, Number(r.x));
    hashFeedF64Both(ctx, Number(r.y));
    hashFeedF64Both(ctx, Number(r.z));
    hashFeedF64Both(ctx, Number(r.w));
    return true;
  }
  if (r.isColor === true) {
    hashFeedU32Both(ctx, TAG_COLOR);
    hashFeedF64Both(ctx, Number(r.r));
    hashFeedF64Both(ctx, Number(r.g));
    hashFeedF64Both(ctx, Number(r.b));
    return true;
  }
  if ((r.isMatrix3 === true || r.isMatrix4 === true) && Array.isArray(r.elements)) {
    const elems = r.elements as readonly number[];
    hashFeedU32Both(ctx, TAG_MAT);
    hashFeedU32Both(ctx, elems.length);
    for (let i = 0; i < elems.length; i++) {
      hashFeedF64Both(ctx, elems[i] as number);
    }
    return true;
  }
  return false;
}

function appendPlainObjectSignature(
  obj: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  const keys = Object.keys(obj);
  if (keys.length > 1) {
    let sorted = true;
    for (let i = 1; i < keys.length; i++) {
      if ((keys[i - 1] as string) > (keys[i] as string)) {
        sorted = false;
        break;
      }
    }
    if (!sorted) keys.sort();
  }
  hashFeedU32Both(ctx, TAG_OBJ_START);
  hashFeedU32Both(ctx, keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    hashFeedStrBoth(ctx, k);
    if (!appendTslValueSignature(obj[k], ctx, depth + 1)) return false;
  }
  hashFeedU32Both(ctx, TAG_OBJ_END);
  return true;
}

function appendExtraValueObjectSignature(
  r: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
): boolean {
  if (r.isBufferAttribute === true) {
    const arrName = (r.array as { readonly constructor?: { readonly name?: string } } | undefined)
      ?.constructor?.name;
    const meshPerAttr = typeof r.meshPerAttribute === 'number' ? r.meshPerAttribute : 0;
    hashFeedU32Both(ctx, TAG_BA);
    hashFeedU32Both(ctx, Number(r.itemSize ?? 0) | 0);
    hashFeedU32Both(ctx, r.normalized === true ? 1 : 0);
    hashFeedU32Both(ctx, meshPerAttr | 0);
    hashFeedStrBoth(ctx, arrName ?? '');
    return true;
  }
  if (
    typeof r.blending === 'number' &&
    typeof r.blendSrc === 'number' &&
    typeof r.blendDst === 'number' &&
    typeof r.blendEquation === 'number'
  ) {
    hashFeedU32Both(ctx, TAG_BM);
    hashFeedU32Both(ctx, r.blending | 0);
    hashFeedU32Both(ctx, r.blendSrc | 0);
    hashFeedU32Both(ctx, r.blendDst | 0);
    hashFeedU32Both(ctx, r.blendEquation | 0);
    hashFeedU32Both(ctx, typeof r.blendSrcAlpha === 'number' ? r.blendSrcAlpha | 0 : -1);
    hashFeedU32Both(ctx, typeof r.blendDstAlpha === 'number' ? r.blendDstAlpha | 0 : -1);
    hashFeedU32Both(ctx, typeof r.blendEquationAlpha === 'number' ? r.blendEquationAlpha | 0 : -1);
    hashFeedU32Both(ctx, r.premultiplyAlpha === true ? 1 : 0);
    return true;
  }
  return false;
}

function resolveMaterialRefPropertyValue(
  material: Material,
  node: Record<string, unknown>,
): unknown {
  const props =
    Array.isArray(node.properties) && node.properties.length > 0
      ? (node.properties as readonly string[])
      : typeof node.property === 'string' && node.property.length > 0
        ? node.property.split('.')
        : undefined;
  if (props === undefined) return undefined;
  let cur: unknown = material;
  for (let i = 0; i < props.length; i++) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[props[i] as string];
  }
  return cur;
}

function appendTslFunctionSignature(fnObj: object, ctx: TslTemplateWalkCtx): void {
  hashFeedU32Both(ctx, TAG_FN);
  const fnId = getTslFunctionId(fnObj);
  ctx.fnM0 = Math.imul(ctx.fnM0 ^ (fnId + ctx.h0), 0x01000193);
  ctx.fnM1 = Math.imul(ctx.fnM1 ^ (fnId ^ ctx.h1), 0x85ebca6b);
  const fnHash = getTslFunctionDiskHash(fnObj);
  if (fnHash === undefined) {
    ctx.diskEligible = false;
    return;
  }
  if (ctx.diskEligible) {
    const [fh0, fh1] = hashStringPair(fnHash);
    ctx.fnD0 = Math.imul(ctx.fnD0 ^ (fh0 + ctx.h0), 0x01000193);
    ctx.fnD1 = Math.imul(ctx.fnD1 ^ (fh1 ^ ctx.h1), 0x85ebca6b);
  }
  if (!ctx.fnHashes.includes(fnHash)) ctx.fnHashes.push(fnHash);
}

function appendTslArraySignature(
  arr: readonly unknown[],
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  hashFeedU32Both(ctx, TAG_ARR_START);
  hashFeedU32Both(ctx, arr.length);
  for (let i = 0; i < arr.length; i++) {
    if (!appendTslValueSignature(arr[i], ctx, depth + 1)) return false;
  }
  hashFeedU32Both(ctx, TAG_ARR_END);
  return true;
}

function appendTslValueSignature(val: unknown, ctx: TslTemplateWalkCtx, depth: number): boolean {
  if (depth > MAX_TSL_TEMPLATE_DEPTH) return false;
  if (val === null) {
    hashFeedU32Both(ctx, TAG_NULL);
    return true;
  }
  const t = typeof val;
  if (t === 'undefined') {
    hashFeedU32Both(ctx, TAG_UNDEF);
    return true;
  }
  if (t === 'number') {
    hashFeedU32Both(ctx, TAG_NUM);
    hashFeedF64Both(ctx, val as number);
    return true;
  }
  if (t === 'string') {
    hashFeedU32Both(ctx, TAG_STR);
    hashFeedStrBoth(ctx, val as string);
    return true;
  }
  if (t === 'boolean') {
    hashFeedU32Both(ctx, TAG_BOOL);
    hashFeedU32Both(ctx, val ? 1 : 0);
    return true;
  }
  if (t === 'function') {
    appendTslFunctionSignature(val as object, ctx);
    return true;
  }
  if (t !== 'object') return false;
  if (val === ctx.material) {
    hashFeedU32Both(ctx, TAG_SELF_MAT);
    return true;
  }
  if (Array.isArray(val)) return appendTslArraySignature(val, ctx, depth);
  const r = val as Record<string, unknown>;
  if (r.isNode === true) return appendTslNodeSignature(r, ctx, depth);
  if (appendMathValueSignature(r, ctx)) return true;
  if (appendExtraValueObjectSignature(r, ctx)) return true;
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
  const keyOrder = getSortedFilteredNodeKeys(node);
  const keys = keyOrder.sortedFiltered;
  const keyH0 = keyOrder.keyH0;
  const keyH1 = keyOrder.keyH1;
  const isMatRef = node.isMaterialReferenceNode === true;
  hashFeedU32Both(ctx, TAG_PROP);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    if (skipValue && (k === 'value' || k === '_value')) continue;
    if (isMatRef && (k === 'material' || k === 'reference' || k === 'object' || k === 'node')) {
      continue;
    }
    hashFeedU32Both(ctx, keyH0[i] as number);
    hashFeedU32Both(ctx, keyH1[i] as number);
    if (!appendTslValueSignature(node[k], ctx, depth + 1)) return false;
  }
  hashFeedU32Both(ctx, TAG_NODE_END);
  return true;
}

function isDisallowedTemplateNode(node: Record<string, unknown>, material: Material): boolean {
  if (Object.hasOwn(node, 'update') && matchBuiltinUpdateNode(node) === undefined) return true;
  if (node.target != null && typeof node.updateBefore === 'function') return true;
  if (node.isMaterialReferenceNode === true) {
    return node.material != null && node.material !== material;
  }
  return node.isReferenceNode === true || node.isReferenceBaseNode === true;
}

function appendMaterialRefNodeSignature(
  node: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  const resolved = resolveMaterialRefPropertyValue(ctx.material, node);
  const isTex =
    node.uniformType === 'texture' ||
    (resolved !== null &&
      resolved !== undefined &&
      typeof resolved === 'object' &&
      (resolved as { readonly isTexture?: boolean }).isTexture === true);
  if (isTex) {
    hashFeedU32Both(ctx, TAG_MR_TEX);
    hashFeedTextureSignature(resolved, ctx);
  } else {
    hashFeedU32Both(ctx, TAG_MR_VAL);
    hashFeedUniformValueKind(resolved, ctx);
  }
  return appendNodePropertiesSignature(node, true, ctx, depth);
}

function appendStorageBufferNodeSignature(
  node: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  const attr = node.value as ThreeStorageAttributeLike | undefined;
  if (attr == null || typeof attr !== 'object') return false;
  ctx.leaves.storageAttrs.push(attr);
  const arrName = (attr.array as { readonly constructor?: { readonly name?: string } } | undefined)
    ?.constructor?.name;
  hashFeedU32Both(ctx, TAG_STORAGE_NODE);
  hashFeedU32Both(ctx, Number(attr.itemSize ?? 0) | 0);
  hashFeedStrBoth(ctx, arrName ?? '');
  return appendNodePropertiesSignature(node, true, ctx, depth);
}

function appendTslNodeSignature(
  node: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
  depth: number,
): boolean {
  if (depth > MAX_TSL_TEMPLATE_DEPTH || ctx.visited.size >= MAX_TSL_TEMPLATE_NODES) return false;
  const prevId = ctx.visited.get(node);
  if (prevId !== undefined) {
    hashFeedU32Both(ctx, TAG_NODE_REF);
    hashFeedU32Both(ctx, prevId);
    return true;
  }
  if (isDisallowedTemplateNode(node, ctx.material)) return false;
  const id = ctx.visited.size;
  ctx.visited.set(node, id);
  const ctor = node.constructor as { readonly type?: string; readonly name?: string } | undefined;
  hashFeedU32Both(ctx, TAG_NODE_START);
  hashFeedU32Both(ctx, id);
  hashFeedStrBoth(ctx, ctor?.type ?? ctor?.name ?? '');
  hashFeedStrBoth(ctx, typeof node.nodeType === 'string' ? node.nodeType : '');

  if (node.isMaterialReferenceNode === true) {
    return appendMaterialRefNodeSignature(node, ctx, depth);
  }
  if (node.isTextureNode === true) {
    ctx.leaves.textureNodes.push(node);
    hashFeedU32Both(ctx, TAG_TEX_NODE);
    hashFeedTextureSignature(node.value, ctx);
    return appendNodePropertiesSignature(node, true, ctx, depth);
  }
  if (node.isStorageBufferNode === true) {
    return appendStorageBufferNodeSignature(node, ctx, depth);
  }
  if (node.isUniformNode === true && node.isConstNode !== true) {
    ctx.leaves.uniformNodes.push(node);
    hashFeedU32Both(ctx, TAG_UNIFORM_NODE);
    hashFeedUniformValueKind(node.value, ctx);
    return appendNodePropertiesSignature(node, true, ctx, depth);
  }
  return appendNodePropertiesSignature(node, false, ctx, depth);
}

function finalizeWalkDiskKey(ctx: TslTemplateWalkCtx, material: Material): string | undefined {
  if (!ctx.diskEligible) return undefined;
  // Only include an explicit per-material override of customProgramCacheKey;
  // NodeMaterial.prototype.customProgramCacheKey() hashes per-instance Node IDs.
  const customCacheKey =
    Object.hasOwn(material, 'customProgramCacheKey') &&
    typeof material.customProgramCacheKey === 'function'
      ? String(material.customProgramCacheKey() ?? '')
      : '';
  const [ck0, ck1] = hashStringPair(customCacheKey);
  const s0 = Math.imul(ctx.fnD0 ^ ck0, 0x01000193);
  const s1 = Math.imul(ctx.fnD1 ^ ck1, 0x85ebca6b);
  return formatHex128(ctx.h0, ctx.h1, ctx.h2, ctx.h3, s0, s1);
}

function appendCustomLightingModelSignature(
  material: Material,
  m: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
): boolean {
  hashFeedU32Both(ctx, 3);
  if (!appendTslValueSignature(m.setupLightingModel, ctx, 0)) return false;
  let lm: unknown;
  try {
    lm = (m.setupLightingModel as () => unknown).call(material);
  } catch {
    return false;
  }
  if (lm === null || lm === undefined || typeof lm !== 'object') return true;
  const lr = lm as Record<string, unknown>;
  const lmCtor = (lr.constructor as { readonly name?: string } | undefined)?.name ?? '';
  hashFeedStrBoth(ctx, lmCtor);
  for (const methodName of ['start', 'direct', 'indirect', 'finish'] as const) {
    if (typeof lr[methodName] === 'function') {
      hashFeedStrBoth(ctx, methodName);
      if (!appendTslValueSignature(lr[methodName], ctx, 0)) return false;
    }
  }
  const lmKeys = Object.keys(lr).sort();
  for (let i = 0; i < lmKeys.length; i++) {
    const k = lmKeys[i] as string;
    const v = lr[k];
    if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
      hashFeedStrBoth(ctx, k);
      if (!appendTslValueSignature(v, ctx, 0)) return false;
    }
  }
  return true;
}

function appendCustomMaterialExtraPropsSignature(
  m: Record<string, unknown>,
  ctx: TslTemplateWalkCtx,
): boolean {
  // Walk any custom subclass `*Node` properties and `use*` feature flags on the material.
  const matKeys = Object.keys(m).sort();
  for (let i = 0; i < matKeys.length; i++) {
    const k = matKeys[i] as string;
    if (DIRECT_SURFACE_ROOT_SET.has(k)) continue;
    const v = m[k];
    if (k.startsWith('use') && typeof v === 'boolean') {
      hashFeedU32Both(ctx, 4);
      hashFeedStrBoth(ctx, k);
      hashFeedU32Both(ctx, v ? 1 : 0);
    } else if (
      k.endsWith('Node') &&
      v !== null &&
      v !== undefined &&
      typeof v === 'object' &&
      (v as { readonly isNode?: boolean }).isNode === true
    ) {
      hashFeedU32Both(ctx, 5);
      hashFeedStrBoth(ctx, k);
      if (!appendTslValueSignature(v, ctx, 0)) return false;
    }
  }
  return true;
}

function appendCustomHooksSignature(
  material: Material,
  m: Record<string, unknown>,
  customHooks: ReturnType<typeof detectCustomMaterialHooks>,
  ctx: TslTemplateWalkCtx,
): boolean {
  if (
    !customHooks.hasCustomSpecular &&
    !customHooks.hasCustomVariants &&
    !customHooks.hasCustomLightingModel
  ) {
    return true;
  }
  hashFeedU32Both(ctx, TAG_HOOKS);
  if (customHooks.hasCustomSpecular) {
    hashFeedU32Both(ctx, 1);
    if (!appendTslValueSignature(m.setupSpecular, ctx, 0)) return false;
  }
  if (customHooks.hasCustomVariants) {
    hashFeedU32Both(ctx, 2);
    if (!appendTslValueSignature(m.setupVariants, ctx, 0)) return false;
  }
  if (customHooks.hasCustomLightingModel && !appendCustomLightingModelSignature(material, m, ctx)) {
    return false;
  }
  return appendCustomMaterialExtraPropsSignature(m, ctx);
}

export function buildTslTemplateWalk(
  material: Material,
  skinned: boolean,
  attrSignature: string,
): TslTemplateWalkResult | undefined {
  const customHooks = detectCustomMaterialHooks(material);
  const m = material as unknown as Record<string, unknown>;
  const isBasic = m.isMeshBasicMaterial === true || m.isMeshBasicNodeMaterial === true;
  const alphaTestPos = Number(m.alphaTest ?? 0) > 0;
  const ctx: TslTemplateWalkCtx = {
    material,
    visited: new Map(),
    fnHashes: [],
    diskEligible: true,
    leaves: { uniformNodes: [], textureNodes: [], storageAttrs: [] },
    h0: 0x811c9dc5 | 0,
    h1: 0x9e3779b9 | 0,
    h2: 0x85ebca6b | 0,
    h3: 0xc2b2ae35 | 0,
    fnM0: 0x27d4eb2d | 0,
    fnM1: 0x165667b1 | 0,
    fnD0: 0x27d4eb2d | 0,
    fnD1: 0x165667b1 | 0,
  };
  const headerFlags =
    (skinned ? 1 : 0) |
    (isBasic ? 2 : 0) |
    (alphaTestPos ? 4 : 0) |
    (m.vertexColors === true ? 8 : 0) |
    (m.transparent === true ? 16 : 0) |
    (m.fog === false ? 0 : 32) |
    ((Number(m.side ?? 0) & 3) << 6) |
    (m.alphaHash === true ? 2048 : 0);
  hashFeedU32Both(ctx, headerFlags);
  hashFeedStrBoth(ctx, attrSignature);
  hashFeedStrBoth(ctx, typeof m.type === 'string' ? m.type : '');
  hashFeedTextureSignature(m.map, ctx);
  hashFeedTextureSignature(m.normalMap, ctx);
  hashFeedTextureSignature(m.roughnessMap, ctx);
  hashFeedTextureSignature(m.metalnessMap, ctx);
  hashFeedTextureSignature(m.emissiveMap, ctx);
  hashFeedTextureSignature(m.aoMap, ctx);

  if (!appendCustomHooksSignature(material, m, customHooks, ctx)) return undefined;
  for (let i = 0; i < DIRECT_SURFACE_ROOTS.length; i++) {
    const key = DIRECT_SURFACE_ROOTS[i] as string;
    const root = m[key];
    if (root == null) continue;
    hashFeedU32Both(ctx, TAG_ROOT);
    hashFeedU32Both(ctx, i);
    if (!appendTslValueSignature(root, ctx, 0)) return undefined;
  }
  hashFeedU32Both(ctx, ctx.visited.size);
  hashFeedU32Both(ctx, ctx.leaves.uniformNodes.length);
  hashFeedU32Both(ctx, ctx.leaves.textureNodes.length);
  return {
    key: formatHex128(ctx.h0, ctx.h1, ctx.h2, ctx.h3, ctx.fnM0, ctx.fnM1),
    diskKey: finalizeWalkDiskKey(ctx, material),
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
      // TextureNode captured inside a shared-identity Fn closure: hold WeakRefs so disposed
      // per-scene Fn closures and their captured Textures/DataArrayTextures can be GC'd cleanly.
      const base: DirectNodeSurfaceTextureBinding = {
        name: tb.name,
        slot: tb.slot,
        group1Binding: tb.group1Binding,
        wgslType: tb.wgslType,
        visibility: tb.visibility,
        ...(tb.viewportKind === undefined ? {} : { viewportKind: tb.viewportKind }),
      };
      specs.push({
        kind: 'shared-texture-node',
        base,
        textureNodeRef: new WeakRef(tb.textureNode),
        ...(tb.texture === undefined ? {} : { textureRef: new WeakRef(tb.texture) }),
      });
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

function unwrapTslSingleton(nodeObj: unknown): object {
  if (nodeObj !== null && typeof nodeObj === 'object') {
    const inner = (nodeObj as { readonly node?: unknown }).node;
    if (inner !== null && inner !== undefined && typeof inner === 'object') return inner;
    return nodeObj;
  }
  return {};
}

const BUILTIN_SINGLETON_SCREEN_SIZE = unwrapTslSingleton(tslScreenSize);
const BUILTIN_SINGLETON_VIEWPORT = unwrapTslSingleton(tslViewport);
const BUILTIN_SINGLETON_SCREEN_DPR = unwrapTslSingleton(tslScreenDPR);
const BUILTIN_SINGLETON_MODEL_NORMAL_MATRIX = unwrapTslSingleton(tslModelNormalMatrix);
const BUILTIN_SINGLETON_MODEL_WORLD_INVERSE = unwrapTslSingleton(tslModelWorldMatrixInverse);
let cachedScreenSizeUniform: { readonly value?: unknown } | undefined;
let cachedViewportUniform: { readonly value?: unknown } | undefined;

function getBuiltinScreenSizeUniform(): { readonly value?: unknown } | undefined {
  if (cachedScreenSizeUniform === undefined) {
    const setupFn = (BUILTIN_SINGLETON_SCREEN_SIZE as { setup?: () => unknown }).setup;
    if (typeof setupFn === 'function') {
      const out = setupFn.call(BUILTIN_SINGLETON_SCREEN_SIZE);
      if (out !== null && out !== undefined && typeof out === 'object') {
        cachedScreenSizeUniform = out as { readonly value?: unknown };
      }
    }
  }
  return cachedScreenSizeUniform;
}

function getBuiltinViewportUniform(): { readonly value?: unknown } | undefined {
  if (cachedViewportUniform === undefined) {
    const setupFn = (BUILTIN_SINGLETON_VIEWPORT as { setup?: () => unknown }).setup;
    if (typeof setupFn === 'function') {
      const out = setupFn.call(BUILTIN_SINGLETON_VIEWPORT);
      if (out !== null && out !== undefined && typeof out === 'object') {
        cachedViewportUniform = out as { readonly value?: unknown };
      }
    }
  }
  return cachedViewportUniform;
}

function matchBuiltinUniformNode(n: object): PersistedBuiltinUniformKind | undefined {
  const direct = matchBuiltinUpdateNode(n);
  if (direct !== undefined) return direct;
  const val = (n as { readonly value?: unknown }).value;
  if (val !== null && val !== undefined && typeof val === 'object') {
    const ssU = getBuiltinScreenSizeUniform();
    if (ssU !== undefined && val === ssU.value) return 'screen-size-uniform';
    const vpU = getBuiltinViewportUniform();
    if (vpU !== undefined && val === vpU.value) return 'screen-viewport-uniform';
  }
  return undefined;
}

function resolveBuiltinUniformNode(kind: PersistedBuiltinUniformKind): {
  readonly value?: unknown;
} {
  if (kind === 'screen-size-uniform') {
    return getBuiltinScreenSizeUniform() ?? {};
  }
  if (kind === 'screen-viewport-uniform') {
    return getBuiltinViewportUniform() ?? {};
  }
  return resolveBuiltinUpdateNode(kind) as { readonly value?: unknown };
}

function matchBuiltinUpdateNode(n: object): PersistedBuiltinUpdateNodeKind | undefined {
  if (n === BUILTIN_SINGLETON_MODEL_NORMAL_MATRIX || n === (tslModelNormalMatrix as unknown)) {
    return 'model-normal-matrix';
  }
  if (
    n === BUILTIN_SINGLETON_MODEL_WORLD_INVERSE ||
    n === (tslModelWorldMatrixInverse as unknown)
  ) {
    return 'model-world-matrix-inverse';
  }
  if (n === BUILTIN_SINGLETON_SCREEN_DPR || n === (tslScreenDPR as unknown)) {
    return 'screen-dpr';
  }
  if (n === BUILTIN_SINGLETON_SCREEN_SIZE || n === (tslScreenSize as unknown)) {
    return 'screen-size';
  }
  if (n === BUILTIN_SINGLETON_VIEWPORT || n === (tslViewport as unknown)) {
    return 'screen-viewport';
  }
  const rec = n as {
    readonly constructor?: { readonly type?: string };
    readonly scope?: string;
  };
  if (rec.constructor?.type === 'ScreenNode') {
    if (rec.scope === 'size') return 'screen-size';
    if (rec.scope === 'viewport') return 'screen-viewport';
  }
  return undefined;
}

function resolveBuiltinUpdateNode(kind: PersistedBuiltinUpdateNodeKind): object {
  switch (kind) {
    case 'screen-size':
      return BUILTIN_SINGLETON_SCREEN_SIZE;
    case 'screen-viewport':
      return BUILTIN_SINGLETON_VIEWPORT;
    case 'screen-dpr':
      return BUILTIN_SINGLETON_SCREEN_DPR;
    case 'model-normal-matrix':
      return BUILTIN_SINGLETON_MODEL_NORMAL_MATRIX;
    case 'model-world-matrix-inverse':
      return BUILTIN_SINGLETON_MODEL_WORLD_INVERSE;
  }
}

function mapTemplateUpdateNodeSpecs(
  updateNodes: readonly unknown[],
  leaves: TslTemplateLeaves,
): readonly TslTemplateUpdateNodeSpec[] | undefined {
  if (updateNodes.length === 0) return [];
  const specs: TslTemplateUpdateNodeSpec[] = [];
  for (let i = 0; i < updateNodes.length; i++) {
    const n = updateNodes[i];
    if (n === null || typeof n !== 'object') return undefined;
    const builtin = matchBuiltinUpdateNode(n);
    if (builtin !== undefined) {
      specs.push({ kind: 'builtin', builtin });
      continue;
    }
    const leafIndex = leaves.uniformNodes.indexOf(n);
    if (leafIndex >= 0) {
      specs.push({ kind: 'uniform-leaf', leafIndex });
      continue;
    }
    const u = n as {
      readonly isUniformNode?: boolean;
      readonly isReferenceNode?: boolean;
      readonly isMaterialReferenceNode?: boolean;
    };
    if (
      u.isUniformNode === true &&
      u.isReferenceNode !== true &&
      u.isMaterialReferenceNode !== true
    ) {
      // Shared UniformNode (e.g. highpModelViewMatrix or Fn closure uniform().onObjectUpdate):
      // hold a WeakRef so per-scene closures never pin scene graphs inside the global template map.
      specs.push({ kind: 'shared-update-node', nodeRef: new WeakRef(n) });
      continue;
    }
    return undefined;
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
    if (leafIndex >= 0) return { kind: 'uniform-leaf', leafIndex };
    const builtin = matchBuiltinUniformNode(source.node);
    if (builtin !== undefined) return { kind: 'builtin-uniform', builtin };
    // Unmatched UniformNode inside a Fn closure: hold WeakRef so scene-scoped uniforms/closures
    // are never retained by the global template cache after the owning Fn is garbage collected.
    return { kind: 'shared-uniform-node', nodeRef: new WeakRef(source.node) };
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
    plan.reflectors.length > 0 ||
    plan.usesViewportDepth === true ||
    plan.usesViewportColor === true ||
    plan.lightsOverrideExtraSlot !== undefined
  ) {
    return undefined;
  }
  const updateNodeSpecs = mapTemplateUpdateNodeSpecs(flatPlan.updateNodes, leaves);
  if (updateNodeSpecs === undefined) return undefined;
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
    storageSpecs.push({
      leafIndex,
      base: {
        name: sb.name,
        group1Binding: sb.group1Binding,
        visibility: sb.visibility,
      },
    });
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
    gbufferShaderKey: plan.gbufferShaderKey,
    gbufferWgsl: plan.gbufferWgsl,
    deferredGbufferShaderKey: plan.deferredGbufferShaderKey,
    deferredGbufferWgsl: plan.deferredGbufferWgsl,
    screenShadowShaderKey: plan.screenShadowShaderKey,
    screenShadowWgsl: plan.screenShadowWgsl,
    depthPrepassShaderKey: plan.depthPrepassShaderKey,
    depthPrepassWgsl: plan.depthPrepassWgsl,
    forwardOnlyInDeferred: plan.forwardOnlyInDeferred,
    hasNodeTransmission: plan.hasNodeTransmission,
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
    ...(updateNodeSpecs.length > 0 ? { updateNodeSpecs } : {}),
  };
}

function rebindTemplateTextureBindings(
  specs: readonly TslTemplateTextureBindingSpec[],
  textureNodes: readonly object[],
): DirectNodeSurfaceTextureBinding[] | undefined {
  const textureBindings: DirectNodeSurfaceTextureBinding[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i] as TslTemplateTextureBindingSpec;
    if (spec.kind === 'material-ref') {
      textureBindings.push(spec.base);
      continue;
    }
    if (spec.kind === 'shared-texture-node') {
      const liveNode = spec.textureNodeRef.deref();
      if (liveNode === undefined) return undefined;
      const liveTex = spec.textureRef !== undefined ? spec.textureRef.deref() : undefined;
      if (spec.textureRef !== undefined && liveTex === undefined) return undefined;
      const texVal = liveTex ?? (liveNode.value as Texture | undefined);
      textureBindings.push({
        ...spec.base,
        textureNode: liveNode,
        ...(texVal != null && typeof texVal === 'object' ? { texture: texVal } : {}),
      });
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
): FlatUniformReader[] | undefined {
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
    } else if (src.kind === 'shared-uniform-node') {
      const liveNode = src.nodeRef.deref();
      if (liveNode === undefined) return undefined;
      boundSource = {
        kind: 'uniform-node',
        node: liveNode,
      };
    } else if (src.kind === 'builtin-uniform') {
      boundSource = {
        kind: 'uniform-node',
        node: resolveBuiltinUniformNode(src.builtin),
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

function rebindTemplateUpdateNodes(
  specs: readonly TslTemplateUpdateNodeSpec[] | undefined,
  uniformNodes: readonly object[],
): unknown[] | undefined {
  const nodes: unknown[] = [];
  if (specs === undefined) return nodes;
  for (const spec of specs) {
    if (spec.kind === 'builtin') {
      nodes.push(resolveBuiltinUpdateNode(spec.builtin));
    } else if (spec.kind === 'uniform-leaf') {
      nodes.push(uniformNodes[spec.leafIndex]);
    } else {
      const liveNode = spec.nodeRef.deref();
      if (liveNode === undefined) return undefined;
      nodes.push(liveNode);
    }
  }
  return nodes;
}

function instantiateTemplateCompanionFields(tmpl: TslPlanTemplate): Partial<DirectNodeSurfacePlan> {
  return {
    ...(tmpl.shadowShaderKey === undefined ? {} : { shadowShaderKey: tmpl.shadowShaderKey }),
    ...(tmpl.shadowWgsl === undefined
      ? {}
      : { shadowWgsl: tmpl.shadowWgsl, shadowHasFragment: tmpl.shadowHasFragment }),
    ...(tmpl.gbufferShaderKey === undefined ? {} : { gbufferShaderKey: tmpl.gbufferShaderKey }),
    ...(tmpl.gbufferWgsl === undefined ? {} : { gbufferWgsl: tmpl.gbufferWgsl }),
    ...instantiateTemplateWaveECompanionFields(tmpl),
  };
}

function instantiateTemplateWaveECompanionFields(
  tmpl: TslPlanTemplate,
): Partial<DirectNodeSurfacePlan> {
  return {
    ...(tmpl.deferredGbufferShaderKey === undefined
      ? {}
      : {
          deferredGbufferShaderKey: tmpl.deferredGbufferShaderKey,
          deferredGbufferWgsl: tmpl.deferredGbufferWgsl,
        }),
    ...(tmpl.screenShadowShaderKey === undefined
      ? {}
      : {
          screenShadowShaderKey: tmpl.screenShadowShaderKey,
          screenShadowWgsl: tmpl.screenShadowWgsl,
        }),
    ...(tmpl.depthPrepassShaderKey === undefined
      ? {}
      : {
          depthPrepassShaderKey: tmpl.depthPrepassShaderKey,
          depthPrepassWgsl: tmpl.depthPrepassWgsl,
        }),
    ...(tmpl.forwardOnlyInDeferred === true ? { forwardOnlyInDeferred: true } : {}),
    ...(tmpl.hasNodeTransmission === true ? { hasNodeTransmission: true } : {}),
  };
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
  if (textureBindings === undefined) return undefined;
  const storageBindings: DirectNodeSurfaceStorageBinding[] = tmpl.storageSpecs.map((spec) => ({
    name: spec.base.name,
    group1Binding: spec.base.group1Binding,
    visibility: spec.base.visibility,
    attribute: leaves.storageAttrs[spec.leafIndex] as ThreeStorageAttributeLike,
  }));
  const readers = rebindTemplateFlatReaders(tmpl.readerSpecs, leaves.uniformNodes, textureBindings);
  if (readers === undefined) return undefined;
  const reboundUpdateNodes = rebindTemplateUpdateNodes(tmpl.updateNodeSpecs, leaves.uniformNodes);
  if (reboundUpdateNodes === undefined) return undefined;
  const { host, frame } = getSharedTemplateRuntime();
  return {
    shaderKey: tmpl.shaderKey,
    attrSignature: tmpl.attrSignature,
    wgsl: tmpl.wgsl,
    ...instantiateTemplateCompanionFields(tmpl),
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
    updateNodes: reboundUpdateNodes,
    uniformSources: [],
    flatUniformPlan: finalizeFlatUniformPlan(reboundUpdateNodes, readers),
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
        name: s.base.name,
        group1Binding: s.base.group1Binding,
        visibility: s.base.visibility,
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
  if (isTemplateWeakRefExpired(cached)) {
    tslPlanTemplates.delete(walk.key);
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
