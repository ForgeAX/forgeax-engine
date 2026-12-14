// Persistent disk/host cache for compiled DirectNodeSurface TslPlanTemplates.
// Eliminates repeated JS NodeBuilder TSL->WGSL compilation across launches on native hosts
// while strictly rejecting templates that hold live closure-captured JS object references or
// tainted per-material closure factories.

import {
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
} from '@forgeax/engine-render-kernel';
import type {
  DirectCustomAttrBinding,
  DirectMaterialRefBinding,
  DirectNodeSurfaceSamplerBinding,
  FlatUniformValueKind,
} from './direct-node-surface';

export const TSL_TEMPLATE_DISK_CACHE_VERSION = 21;
const MAX_PERSISTED_TSL_TEMPLATES = 512;
const MAX_PERSISTED_PAYLOAD_CHARS = 16 * 1024 * 1024;
const FLUSH_DEBOUNCE_MS = 2000;

export interface DirectTslTemplateStore {
  /** Optional build-time read-only AOT seed payload (e.g. `shaders/tsl-plan-templates-v1.json`). */
  loadReadOnlySeed?(): string | null;
  load(): string | null;
  save(payload: string): void;
}

export interface PersistedTextureBindingBase {
  readonly name: string;
  readonly slot: number;
  readonly group1Binding: number;
  readonly wgslType:
    | 'texture_2d<f32>'
    | 'texture_cube<f32>'
    | 'texture_2d_array<f32>'
    | 'texture_depth_2d';
  readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  readonly materialRef?: DirectMaterialRefBinding | undefined;
}

export type PersistedTextureBindingSpec =
  | { readonly kind: 'material-ref'; readonly base: PersistedTextureBindingBase }
  | {
      readonly kind: 'texture-node';
      readonly leafIndex: number;
      readonly useBase: boolean;
      readonly base: PersistedTextureBindingBase;
    };

export interface PersistedStorageBindingSpec {
  readonly leafIndex: number;
  readonly base: {
    readonly name: string;
    readonly group1Binding: number;
    readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  };
}

export type PersistedBuiltinUpdateNodeKind =
  | 'screen-size'
  | 'screen-viewport'
  | 'screen-dpr'
  | 'model-normal-matrix'
  | 'model-world-matrix-inverse';

export type PersistedBuiltinUniformKind =
  | PersistedBuiltinUpdateNodeKind
  | 'screen-size-uniform'
  | 'screen-viewport-uniform';

export type PersistedUpdateNodeSpec =
  | { readonly kind: 'builtin'; readonly builtin: PersistedBuiltinUpdateNodeKind }
  | { readonly kind: 'uniform-leaf'; readonly leafIndex: number };

export type PersistedFlatSourceSpec =
  | { readonly kind: 'uniform-leaf'; readonly leafIndex: number }
  | { readonly kind: 'builtin-uniform'; readonly builtin: PersistedBuiltinUniformKind }
  | { readonly kind: 'texture-matrix'; readonly tbIndex: number }
  | { readonly kind: 'texture-flipy'; readonly tbIndex: number }
  | {
      readonly kind: 'static';
      readonly source:
        | { readonly kind: 'frame-time' }
        | {
            readonly kind: 'camera-matrix';
            readonly prop: 'matrixWorldInverse' | 'projectionMatrix' | 'matrixWorld';
          }
        | {
            readonly kind: 'material-ref';
            readonly prop0: string;
            readonly properties: readonly string[];
          };
    };

export interface PersistedFlatReaderSpec {
  readonly dstOffset: number;
  readonly endOffset: number;
  readonly valueKind: FlatUniformValueKind;
  readonly source: PersistedFlatSourceSpec;
}

export interface PersistedTslPlanTemplate {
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
  readonly textureSpecs: readonly PersistedTextureBindingSpec[];
  readonly storageSpecs: readonly PersistedStorageBindingSpec[];
  readonly readerSpecs: readonly PersistedFlatReaderSpec[];
  readonly updateNodeSpecs?: readonly PersistedUpdateNodeSpec[] | undefined;
  readonly fnHashes?: readonly string[] | undefined;
}

interface PersistedEnvelope {
  readonly v: number;
  readonly kernelShaderHash: string;
  readonly entries: Record<string, PersistedTslPlanTemplate>;
}

const HOST_STORE_GLOBAL_KEY = '__FORGEAX_TSL_TEMPLATE_STORE__';

let explicitStore: DirectTslTemplateStore | null | undefined;
let hydrated = false;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let diskHits = 0;
let aotSeedHits = 0;
let diskStores = 0;
const aotSeedEntries = new Map<string, PersistedTslPlanTemplate>();
const writableEntries = new Map<string, PersistedTslPlanTemplate>();

/** Computes a deterministic 64-bit FNV-1a hex digest for a string. */
export function hashTslString64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c >>> 8) ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

let cachedKernelShaderFingerprint: string | undefined;

/**
 * Deterministic fingerprint of the render-kernel custom surface and shadow WGSL templates.
 * Persisted TSL disk caches and AOT seeds automatically invalidate whenever kernel lighting,
 * shadow, IBL, or surface shader templates change across engine builds.
 */
export function getKernelCustomSurfaceShaderFingerprint(): string {
  if (cachedKernelShaderFingerprint === undefined) {
    const surfaceProbe = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    const skinnedUnlitProbe = buildKernel4BglCustomSurfaceWgsl({
      skinned: true,
      extraVec4Count: 0,
      unlit: true,
      fsSurfaceWgsl: '',
    });
    const shadowProbe = buildKernel4BglCustomShadowWgsl({
      skinned: false,
      extraVec4Count: 0,
      alphaTest: true,
      fsSurfaceWgsl: '',
      fsShadowWgsl: '',
    });
    const gbufferProbe = buildKernel4BglCustomGBufferWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    cachedKernelShaderFingerprint = hashTslString64(
      `${surfaceProbe}\n---\n${skinnedUnlitProbe}\n---\n${shadowProbe}\n---\n${gbufferProbe}`,
    );
  }
  return cachedKernelShaderFingerprint;
}

function resolveActiveStore(): DirectTslTemplateStore | null {
  if (explicitStore !== undefined) return explicitStore;
  const g = globalThis as Record<string, unknown>;
  const hostStore = g[HOST_STORE_GLOBAL_KEY] as DirectTslTemplateStore | undefined;
  if (
    hostStore != null &&
    typeof hostStore.load === 'function' &&
    typeof hostStore.save === 'function'
  ) {
    return hostStore;
  }
  return null;
}

/** Installs (or disables via `null`) an explicit persistent store for compiled TSL templates. */
export function setDirectTslTemplateStore(store: DirectTslTemplateStore | null): void {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  explicitStore = store;
  hydrated = false;
  dirty = false;
  aotSeedEntries.clear();
  writableEntries.clear();
  diskHits = 0;
  aotSeedHits = 0;
  diskStores = 0;
}

export function getDirectTslDiskCacheStats(): {
  readonly diskHits: number;
  readonly aotSeedHits: number;
  readonly aotSeedEntries: number;
  readonly diskStores: number;
  readonly diskEntries: number;
} {
  let totalEntries = writableEntries.size;
  for (const key of aotSeedEntries.keys()) {
    if (!writableEntries.has(key)) totalEntries += 1;
  }
  return {
    diskHits,
    aotSeedHits,
    aotSeedEntries: aotSeedEntries.size,
    diskStores,
    diskEntries: totalEntries,
  };
}

function isValidPersistedTemplate(value: unknown): value is PersistedTslPlanTemplate {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.shaderKey === 'string' &&
    typeof v.attrSignature === 'string' &&
    typeof v.wgsl === 'string' &&
    v.wgsl.length > 0 &&
    typeof v.extraVec4Count === 'number' &&
    typeof v.maxTextureSlot === 'number' &&
    typeof v.uniformCount === 'number' &&
    typeof v.textureCount === 'number' &&
    typeof v.storageCount === 'number' &&
    Array.isArray(v.textureSpecs) &&
    Array.isArray(v.storageSpecs) &&
    Array.isArray(v.readerSpecs)
  );
}

function hydrateIntoMap(
  raw: string | null | undefined,
  target: Map<string, PersistedTslPlanTemplate>,
): void {
  if (!raw || raw.length === 0 || raw.length > MAX_PERSISTED_PAYLOAD_CHARS) return;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedEnvelope>;
    if (
      parsed?.v !== TSL_TEMPLATE_DISK_CACHE_VERSION ||
      parsed?.kernelShaderHash !== getKernelCustomSurfaceShaderFingerprint() ||
      !parsed.entries
    ) {
      return;
    }
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (target.size >= MAX_PERSISTED_TSL_TEMPLATES) break;
      if (isValidPersistedTemplate(entry)) {
        target.set(key, entry);
      }
    }
  } catch {
    target.clear();
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  const store = resolveActiveStore();
  if (store === null) return;
  if (typeof store.loadReadOnlySeed === 'function') {
    try {
      hydrateIntoMap(store.loadReadOnlySeed(), aotSeedEntries);
    } catch {
      aotSeedEntries.clear();
    }
  }
  try {
    hydrateIntoMap(store.load(), writableEntries);
  } catch {
    writableEntries.clear();
  }
}

/**
 * Merges and validates one or more persisted TSL template cache payloads into a single
 * deterministic read-only AOT seed JSON payload (used by offline build-time shader baking).
 */
export function mergePersistedTslCachePayloads(payloads: readonly string[]): {
  readonly payload: string;
  readonly entryCount: number;
  readonly skippedInvalid: number;
} {
  const merged = new Map<string, PersistedTslPlanTemplate>();
  let skippedInvalid = 0;
  for (let i = 0; i < payloads.length; i++) {
    const raw = payloads[i];
    if (!raw || raw.length === 0) continue;
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedEnvelope>;
      if (
        parsed?.v !== TSL_TEMPLATE_DISK_CACHE_VERSION ||
        parsed?.kernelShaderHash !== getKernelCustomSurfaceShaderFingerprint() ||
        !parsed.entries
      ) {
        skippedInvalid += 1;
        continue;
      }
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!isValidPersistedTemplate(entry)) {
          skippedInvalid += 1;
          continue;
        }
        if (merged.size >= MAX_PERSISTED_TSL_TEMPLATES && !merged.has(key)) continue;
        merged.set(key, entry);
      }
    } catch {
      skippedInvalid += 1;
    }
  }
  const sortedKeys = Array.from(merged.keys()).sort();
  const entries: Record<string, PersistedTslPlanTemplate> = {};
  for (let i = 0; i < sortedKeys.length; i++) {
    const k = sortedKeys[i] as string;
    const v = merged.get(k);
    if (v !== undefined) entries[k] = v;
  }
  const payload = JSON.stringify({
    v: TSL_TEMPLATE_DISK_CACHE_VERSION,
    kernelShaderHash: getKernelCustomSurfaceShaderFingerprint(),
    entries,
  } satisfies PersistedEnvelope);
  return { payload, entryCount: sortedKeys.length, skippedInvalid };
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    flushDirectTslTemplateDiskCache();
  }, FLUSH_DEBOUNCE_MS);
}

/** Immediately writes any dirty device-local persisted TSL templates to the active host store. */
export function flushDirectTslTemplateDiskCache(): void {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!dirty) return;
  dirty = false;
  const store = resolveActiveStore();
  if (store === null) return;
  try {
    const entries: Record<string, PersistedTslPlanTemplate> = {};
    for (const [k, v] of writableEntries) {
      entries[k] = v;
    }
    const payload = JSON.stringify({
      v: TSL_TEMPLATE_DISK_CACHE_VERSION,
      kernelShaderHash: getKernelCustomSurfaceShaderFingerprint(),
      entries,
    } satisfies PersistedEnvelope);
    if (payload.length <= MAX_PERSISTED_PAYLOAD_CHARS) {
      store.save(payload);
    }
  } catch {
    // Persistence failure is non-fatal; in-memory compilation remains authoritative.
  }
}

export function lookupPersistedTslTemplate(
  diskKey: string,
  taintedFnHashes: ReadonlySet<string>,
): PersistedTslPlanTemplate | undefined {
  ensureHydrated();
  let fromSeed = false;
  let entry = writableEntries.get(diskKey);
  if (entry === undefined) {
    entry = aotSeedEntries.get(diskKey);
    fromSeed = entry !== undefined;
  }
  if (entry === undefined) return undefined;
  if (entry.fnHashes !== undefined) {
    for (let i = 0; i < entry.fnHashes.length; i++) {
      if (taintedFnHashes.has(entry.fnHashes[i] as string)) {
        if (fromSeed) {
          aotSeedEntries.delete(diskKey);
        } else {
          writableEntries.delete(diskKey);
          scheduleFlush();
        }
        return undefined;
      }
    }
  }
  diskHits += 1;
  if (fromSeed) aotSeedHits += 1;
  return entry;
}

export function storePersistedTslTemplate(diskKey: string, entry: PersistedTslPlanTemplate): void {
  ensureHydrated();
  if (resolveActiveStore() === null) return;
  if (writableEntries.size >= MAX_PERSISTED_TSL_TEMPLATES && !writableEntries.has(diskKey)) {
    const oldest = writableEntries.keys().next().value;
    if (oldest !== undefined) writableEntries.delete(oldest);
  }
  writableEntries.set(diskKey, entry);
  diskStores += 1;
  scheduleFlush();
}

export function serializePersistableTslTemplate(
  tmpl: {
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
    readonly textureSpecs: readonly {
      readonly kind: string;
      readonly leafIndex?: number;
      readonly useBase?: boolean;
      readonly base: PersistedTextureBindingBase;
    }[];
    readonly storageSpecs: readonly {
      readonly leafIndex: number;
      readonly base: {
        readonly name: string;
        readonly group1Binding: number;
        readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
      };
    }[];
    readonly readerSpecs: readonly {
      readonly dstOffset: number;
      readonly endOffset: number;
      readonly valueKind: FlatUniformValueKind;
      readonly source:
        | { readonly kind: 'uniform-leaf'; readonly leafIndex: number }
        | { readonly kind: 'builtin-uniform'; readonly builtin: PersistedBuiltinUniformKind }
        | { readonly kind: 'texture-matrix'; readonly tbIndex: number }
        | { readonly kind: 'texture-flipy'; readonly tbIndex: number }
        | { readonly kind: 'shared-uniform-node'; readonly nodeRef: WeakRef<object> }
        | {
            readonly kind: 'static';
            readonly source: { readonly kind: string; readonly explicitMaterial?: unknown };
          };
    }[];
    readonly updateNodeSpecs?:
      | readonly (
          | PersistedUpdateNodeSpec
          | { readonly kind: 'shared-update-node'; readonly nodeRef: WeakRef<object> }
        )[]
      | undefined;
  },
  fnHashes: readonly string[],
): PersistedTslPlanTemplate | undefined {
  const textureSpecs = mapPersistableTextureSpecs(tmpl.textureSpecs);
  if (textureSpecs === undefined) return undefined;
  const readerSpecs = mapPersistableReaderSpecs(tmpl.readerSpecs);
  if (readerSpecs === undefined) return undefined;
  let updateNodeSpecs: PersistedUpdateNodeSpec[] | undefined;
  if (tmpl.updateNodeSpecs !== undefined && tmpl.updateNodeSpecs.length > 0) {
    updateNodeSpecs = [];
    for (let i = 0; i < tmpl.updateNodeSpecs.length; i++) {
      const spec = tmpl.updateNodeSpecs[i];
      if (!spec || spec.kind === 'shared-update-node') return undefined;
      updateNodeSpecs.push(spec);
    }
  }
  const storageSpecs: PersistedStorageBindingSpec[] = tmpl.storageSpecs.map((s) => ({
    leafIndex: s.leafIndex,
    base: {
      name: s.base.name,
      group1Binding: s.base.group1Binding,
      visibility: s.base.visibility,
    },
  }));
  const out: Record<string, unknown> = {
    shaderKey: tmpl.shaderKey,
    attrSignature: tmpl.attrSignature,
    wgsl: tmpl.wgsl,
    extraVec4Count: tmpl.extraVec4Count,
    maxTextureSlot: tmpl.maxTextureSlot,
    usesFrameTime: tmpl.usesFrameTime,
    usesCamera: tmpl.usesCamera,
    uniformCount: tmpl.uniformCount,
    textureCount: tmpl.textureCount,
    storageCount: tmpl.storageCount,
    textureSpecs,
    storageSpecs,
    readerSpecs,
  };
  const shaderSlotPrefixes = [
    'shadow',
    'gbuffer',
    'deferredGbuffer',
    'screenShadow',
    'depthPrepass',
  ] as const;
  const optionalFields: readonly (keyof typeof tmpl)[] = [
    ...shaderSlotPrefixes.map((p) => `${p}ShaderKey` as keyof typeof tmpl),
    'shadowWgsl',
    'shadowHasFragment',
    'gbufferWgsl',
    'deferredGbufferWgsl',
    'screenShadowWgsl',
    'forwardOnlyInDeferred',
    'hasNodeTransmission',
    'customMaterialLayout',
    'primarySamplerSlot',
    'extraSamplerBindings',
    'customInstAttrBinding',
    'customVertAttrBinding',
    'objectRefProp',
    'depthPrepassWgsl',
  ];
  for (let i = 0; i < optionalFields.length; i++) {
    const field = optionalFields[i] as keyof typeof tmpl;
    if (tmpl[field] !== undefined) out[field] = tmpl[field];
  }
  if (updateNodeSpecs !== undefined && updateNodeSpecs.length > 0) {
    out.updateNodeSpecs = updateNodeSpecs;
  }
  if (fnHashes.length > 0) out.fnHashes = fnHashes;
  return out as unknown as PersistedTslPlanTemplate;
}

function mapPersistableTextureSpecs(
  specs: readonly {
    readonly kind: string;
    readonly leafIndex?: number;
    readonly useBase?: boolean;
    readonly base: PersistedTextureBindingBase;
  }[],
): PersistedTextureBindingSpec[] | undefined {
  const out: PersistedTextureBindingSpec[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec || spec.kind === 'shared-texture-node') return undefined;
    const base: PersistedTextureBindingBase = {
      name: spec.base.name,
      slot: spec.base.slot,
      group1Binding: spec.base.group1Binding,
      wgslType: spec.base.wgslType,
      visibility: spec.base.visibility,
      ...(spec.base.materialRef === undefined ? {} : { materialRef: spec.base.materialRef }),
    };
    if (spec.kind === 'material-ref') {
      out.push({ kind: 'material-ref', base });
    } else {
      out.push({
        kind: 'texture-node',
        leafIndex: spec.leafIndex ?? 0,
        useBase: spec.useBase === true,
        base,
      });
    }
  }
  return out;
}

function mapPersistableReaderSpecs(
  specs: readonly {
    readonly dstOffset: number;
    readonly endOffset: number;
    readonly valueKind: FlatUniformValueKind;
    readonly source:
      | { readonly kind: 'uniform-leaf'; readonly leafIndex: number }
      | { readonly kind: 'builtin-uniform'; readonly builtin: PersistedBuiltinUniformKind }
      | { readonly kind: 'texture-matrix'; readonly tbIndex: number }
      | { readonly kind: 'texture-flipy'; readonly tbIndex: number }
      | { readonly kind: 'shared-uniform-node'; readonly nodeRef: WeakRef<object> }
      | {
          readonly kind: 'static';
          readonly source: { readonly kind: string; readonly explicitMaterial?: unknown };
        };
  }[],
): PersistedFlatReaderSpec[] | undefined {
  const out: PersistedFlatReaderSpec[] = [];
  for (let i = 0; i < specs.length; i++) {
    const r = specs[i];
    if (!r) return undefined;
    if (r.source.kind === 'shared-uniform-node') return undefined;
    if (r.source.kind === 'static') {
      const k = r.source.source.kind;
      if (k !== 'frame-time' && k !== 'camera-matrix' && k !== 'material-ref') return undefined;
      if (k === 'material-ref' && r.source.source.explicitMaterial !== undefined) return undefined;
    }
    out.push(r as PersistedFlatReaderSpec);
  }
  return out;
}

export function evictPersistedTemplatesForFnHash(fnHash: string): void {
  ensureHydrated();
  for (const [key, entry] of aotSeedEntries) {
    if (entry.fnHashes?.includes(fnHash)) {
      aotSeedEntries.delete(key);
    }
  }
  let removedWritable = false;
  for (const [key, entry] of writableEntries) {
    if (entry.fnHashes?.includes(fnHash)) {
      writableEntries.delete(key);
      removedWritable = true;
    }
  }
  if (removedWritable) {
    dirty = true;
    scheduleFlush();
  }
}
