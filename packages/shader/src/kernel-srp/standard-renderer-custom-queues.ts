// Custom shader pipeline descriptor builders and custom render-queue allocation helpers
// extracted from KernelStandardSceneRenderer.

import type { KernelAssetApi } from './kernel-interfaces.js';
import type { ShaderProgramId } from './kernel-primitives.js';
import { getCompiledCustomShaderId, isValidShaderProgramId } from './pass-shader-resolution.js';
import {
  OIT_SKINNED_PREMUL_QUEUE,
  OIT_SKINNED_STRAIGHT_QUEUE,
  UNFOGGED_RIGID_CUSTOM_QUEUE,
  UNFOGGED_RIGID_MASKED_QUEUE,
  UNFOGGED_RIGID_OPAQUE_QUEUE,
  UNFOGGED_SKINNED_CUSTOM_QUEUE,
  UNFOGGED_SKINNED_MASKED_QUEUE,
  UNFOGGED_SKINNED_OPAQUE_QUEUE,
} from './standard-graph-passes.js';
import { needsForwardInDeferred } from './standard-renderer-helpers.js';
import type { CachedCustomShaderRecord } from './standard-renderer-resources.js';
import {
  type CustomCardCaptureQueueEntry,
  collectRetiredShaderQueues,
} from './standard-renderer-wave-e.js';
import type {
  KernelCustomDeferredGbufferQueue,
  KernelCustomDeferredGbufferShaders,
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialInput,
  KernelStandardPipelineFrame,
} from './types.js';

export * from './pass-shader-resolution.js';

export type CustomShadowQueueEntry = KernelStandardPipelineFrame['customShadowQueues'][number];
export type CustomScreenShadowQueueEntry = NonNullable<
  KernelStandardPipelineFrame['customScreenShadowQueues']
>[number];

export interface CustomQueueTableState {
  readonly customShadowQueueByShader: Map<number | string, number>;
  customShadowQueueList: CustomShadowQueueEntry[];
  customDeferredGbufferQueueList: KernelCustomDeferredGbufferQueue[];
  customScreenShadowQueueList: CustomScreenShadowQueueEntry[];
  readonly customGBufferQueueByKey: Map<string, number>;
  customGBufferQueueList: (CustomCardCaptureQueueEntry & { readonly skinned?: boolean })[];
  customCardCaptureQueueList: CustomCardCaptureQueueEntry[];
}

export function buildCustomShaderPipelineOptions(
  options: KernelStandardCustomShaderOptions,
): Partial<Parameters<KernelAssetApi['registerShaderProgram']>[0]> {
  return {
    ...(options.depthStencil === undefined ? {} : { depthStencil: options.depthStencil }),
    ...(options.primitiveTopology === undefined
      ? {}
      : { primitiveTopology: options.primitiveTopology }),
    ...(options.blendMode === undefined ? {} : { blendMode: options.blendMode }),
    ...(options.blendState === undefined ? {} : { blendState: options.blendState }),
    ...(options.alphaToCoverage === undefined ? {} : { alphaToCoverage: options.alphaToCoverage }),
    ...(options.cullMode === undefined ? {} : { cullMode: options.cullMode }),
    ...(options.sampleCount === undefined ? {} : { sampleCount: options.sampleCount }),
    ...(options.customMaterialLayout === undefined
      ? {}
      : { customMaterialLayout: options.customMaterialLayout }),
  };
}

export function buildCustomShaderAttachments(
  options: KernelStandardCustomShaderOptions,
  isDepthOnly: boolean,
  hdrFormat: GPUTextureFormat,
): Partial<Parameters<KernelAssetApi['registerShaderProgram']>[0]> {
  const rawFormats = options.colorFormats ?? [hdrFormat];
  const colorFormats =
    options.fragmentEntryPoint === 'fs_gbuffer' &&
    rawFormats.length >= 6 &&
    rawFormats[0] === 'rgba16float' &&
    hdrFormat !== 'rgba16float'
      ? [hdrFormat, ...rawFormats.slice(1)]
      : rawFormats;
  const colorTargets =
    options.colorTargets !== undefined && !isDepthOnly
      ? options.colorTargets
      : options.colorWrite === false && !isDepthOnly
        ? colorFormats.map((format) => ({ format, writeMask: 0 }))
        : options.colorFormats !== undefined && options.colorFormats.length > 1
          ? colorFormats.map((format) => ({ format }))
          : undefined;
  const defaultDepthStencil =
    isDepthOnly && options.depthStencil === undefined
      ? {
          format: 'depth32float' as const,
          depthWriteEnabled: true,
          depthCompare: 'greater-equal' as const,
          depthBias: 0,
          depthBiasSlopeScale: 0,
          depthBiasClamp: 0,
        }
      : undefined;
  return {
    ...(colorTargets !== undefined ? { colorTargets } : { colorFormats }),
    depthFormat: options.depthStencil?.format ?? 'depth32float',
    ...(defaultDepthStencil === undefined ? {} : { depthStencil: defaultDepthStencil }),
  };
}

function unpackShaderIdOrKey(
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  input: ShaderProgramId | { readonly key: KernelResourceKey } | undefined,
): { readonly key?: KernelResourceKey | undefined; readonly id?: ShaderProgramId | undefined } {
  if (input === undefined) return {};
  if (typeof input === 'number') {
    return isValidShaderProgramId(input) ? { id: input } : {};
  }
  const compiled = getCompiledCustomShaderId(shaders.get(input.key));
  return compiled === undefined ? { key: input.key } : { key: input.key, id: compiled };
}

export function buildCustomShadowQueueEntry(
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  queue: number,
  shaderIdOrKey: ShaderProgramId | { readonly key: KernelResourceKey },
  depthPrepassIdOrKey: ShaderProgramId | { readonly key: KernelResourceKey } | undefined,
  screenShadowKey: KernelResourceKey | undefined,
  masked = false,
  skinned = false,
  forwardOnlyInDeferred = false,
): CustomShadowQueueEntry {
  const main = unpackShaderIdOrKey(shaders, shaderIdOrKey);
  const prepass = unpackShaderIdOrKey(shaders, depthPrepassIdOrKey);
  const screenId =
    screenShadowKey === undefined
      ? undefined
      : getCompiledCustomShaderId(shaders.get(screenShadowKey));
  return {
    queue,
    ...(main.key === undefined ? {} : { shaderKey: main.key }),
    ...(main.id === undefined ? {} : { shaderId: main.id }),
    ...(masked ? { masked: true } : {}),
    ...(skinned ? { skinned: true } : {}),
    ...(forwardOnlyInDeferred ? { forwardOnlyInDeferred: true } : {}),
    ...(prepass.key === undefined ? {} : { depthPrepassShaderKey: prepass.key }),
    ...(prepass.id === undefined ? {} : { depthPrepassShaderId: prepass.id }),
    ...(screenShadowKey === undefined ? {} : { screenShadowShaderKey: screenShadowKey }),
    ...(screenId === undefined ? {} : { screenShadowShaderId: screenId }),
  };
}

export function updateCustomShadowQueueListEntry(
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  list: readonly CustomShadowQueueEntry[],
  existingQueue: number,
  depthPrepassKey: KernelResourceKey | undefined,
  screenShadowKey: KernelResourceKey | undefined,
): CustomShadowQueueEntry[] {
  return list.map((e) => {
    if (e.queue !== existingQueue) return e;
    const shaderArg =
      e.shaderKey !== undefined ? { key: e.shaderKey } : (e.shaderId ?? (0 as ShaderProgramId));
    const prepassArg =
      depthPrepassKey !== undefined
        ? { key: depthPrepassKey }
        : e.depthPrepassShaderKey !== undefined
          ? { key: e.depthPrepassShaderKey }
          : e.depthPrepassShaderId;
    return buildCustomShadowQueueEntry(
      shaders,
      e.queue,
      shaderArg,
      prepassArg,
      screenShadowKey ?? e.screenShadowShaderKey,
      e.masked === true,
      e.skinned === true,
      e.forwardOnlyInDeferred === true,
    );
  });
}

export function buildCustomGBufferQueueEntry(
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  queue: number,
  shaderKey: KernelResourceKey,
  skinned: boolean,
): CustomCardCaptureQueueEntry & { readonly skinned?: boolean } {
  const compiled = getCompiledCustomShaderId(shaders.get(shaderKey));
  return {
    queue,
    shaderKey,
    ...(compiled === undefined ? {} : { shaderId: compiled }),
    ...(skinned ? { skinned: true } : {}),
  };
}

export function buildCustomScreenShadowQueueEntry(
  shaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  queue: number,
  screenShadowKey: KernelResourceKey,
  skinned: boolean,
): CustomScreenShadowQueueEntry {
  const compiled = getCompiledCustomShaderId(shaders.get(screenShadowKey));
  return {
    queue,
    screenShadowShaderKey: screenShadowKey,
    ...(compiled === undefined ? {} : { screenShadowShaderId: compiled }),
    ...(skinned ? { skinned: true } : {}),
  };
}

function withFullSssColorFormats(
  formats: readonly GPUTextureFormat[] | undefined,
): readonly GPUTextureFormat[] | undefined {
  if (formats === undefined || formats.length < 6 || formats[4] !== 'r32uint') return undefined;
  const next = [...formats];
  next[4] = 'rg32uint';
  return next;
}

function registerDerivedLazyFullSss(
  shaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  shaderKey: KernelResourceKey,
): KernelResourceKey | undefined {
  const base = shaders.get(shaderKey);
  const sssFormats = withFullSssColorFormats(base?.options.colorFormats);
  if (base === undefined || sssFormats === undefined) return undefined;
  const lazyKey = `${String(shaderKey)}:full-sss`;
  if (!shaders.has(lazyKey)) {
    const baseTemp = base.options.temporalVariant;
    shaders.set(lazyKey, {
      ...(base.source === undefined ? {} : { source: base.source }),
      code: base.code,
      passVariant: base.passVariant,
      skinned: base.skinned,
      compiledShaderId: undefined,
      resolutionState: 'pending',
      derivedLazy: true,
      options: {
        ...base.options,
        colorFormats: sssFormats,
        lazy: true,
        ...(baseTemp === undefined
          ? {}
          : {
              temporalVariant: {
                key: `${String(baseTemp.key)}:full-sss`,
                build: () => {
                  const built = baseTemp.build();
                  const tempSss = withFullSssColorFormats(built.options.colorFormats);
                  return tempSss === undefined
                    ? built
                    : { ...built, options: { ...built.options, colorFormats: tempSss } };
                },
              },
            }),
      },
    });
  }
  return lazyKey;
}

function registerDerivedLazyTemporal(
  shaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  baseKey: KernelResourceKey | undefined,
): KernelResourceKey | undefined {
  const rec = baseKey === undefined ? undefined : shaders.get(baseKey);
  const variant = rec?.options.temporalVariant;
  if (rec === undefined || variant === undefined) return undefined;
  if (!shaders.has(variant.key)) {
    shaders.set(variant.key, {
      code: '',
      skinned: rec.skinned,
      compiledShaderId: undefined,
      resolutionState: 'pending',
      derivedLazy: true,
      lazyFactory: variant.build,
      options: { ...rec.options, lazy: true },
    });
  }
  return variant.key;
}

function buildDeferredTemporalDescriptor(
  shaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  shaderKey: KernelResourceKey,
  compactShaderKey: KernelResourceKey | undefined,
  resolvedFullSssKey: KernelResourceKey | undefined,
): KernelCustomDeferredGbufferShaders | undefined {
  const tempBase = registerDerivedLazyTemporal(shaders, shaderKey);
  const tempFullSss = registerDerivedLazyTemporal(shaders, resolvedFullSssKey);
  const tempCompact = registerDerivedLazyTemporal(shaders, compactShaderKey);
  if (tempBase === undefined && tempFullSss === undefined && tempCompact === undefined) {
    return undefined;
  }
  const baseId =
    tempBase === undefined ? undefined : getCompiledCustomShaderId(shaders.get(tempBase));
  const fullId =
    tempFullSss === undefined ? undefined : getCompiledCustomShaderId(shaders.get(tempFullSss));
  const compactId =
    tempCompact === undefined ? undefined : getCompiledCustomShaderId(shaders.get(tempCompact));
  return {
    ...(tempBase === undefined ? {} : { shaderKey: tempBase }),
    ...(baseId === undefined ? {} : { shaderId: baseId }),
    ...(tempFullSss === undefined ? {} : { fullSssShaderKey: tempFullSss }),
    ...(fullId === undefined ? {} : { fullSssShaderId: fullId }),
    ...(tempCompact === undefined ? {} : { compactShaderKey: tempCompact }),
    ...(compactId === undefined ? {} : { compactShaderId: compactId }),
  };
}

export function buildLazyDeferredGbufferQueueEntry(
  shaders: Map<KernelResourceKey, CachedCustomShaderRecord>,
  queue: number,
  shaderKey: KernelResourceKey,
  compactShaderKey: KernelResourceKey | undefined,
  fullSssShaderKey: KernelResourceKey | undefined,
  screenShadowKey: KernelResourceKey | undefined,
  skinned: boolean,
): KernelCustomDeferredGbufferQueue {
  const resolvedFullSssKey = fullSssShaderKey ?? registerDerivedLazyFullSss(shaders, shaderKey);
  const temporal = buildDeferredTemporalDescriptor(
    shaders,
    shaderKey,
    compactShaderKey,
    resolvedFullSssKey,
  );
  const shaderId = getCompiledCustomShaderId(shaders.get(shaderKey));
  const fullSssShaderId =
    resolvedFullSssKey === undefined
      ? undefined
      : getCompiledCustomShaderId(shaders.get(resolvedFullSssKey));
  const compactShaderId =
    compactShaderKey === undefined
      ? undefined
      : getCompiledCustomShaderId(shaders.get(compactShaderKey));
  const screenShadowShaderId =
    screenShadowKey === undefined
      ? undefined
      : getCompiledCustomShaderId(shaders.get(screenShadowKey));
  return {
    queue,
    shaderKey,
    ...(shaderId === undefined ? {} : { shaderId }),
    ...(resolvedFullSssKey === undefined ? {} : { fullSssShaderKey: resolvedFullSssKey }),
    ...(fullSssShaderId === undefined ? {} : { fullSssShaderId }),
    ...(compactShaderKey === undefined ? {} : { compactShaderKey }),
    ...(compactShaderId === undefined ? {} : { compactShaderId }),
    ...(screenShadowKey === undefined ? {} : { screenShadowShaderKey: screenShadowKey }),
    ...(screenShadowShaderId === undefined ? {} : { screenShadowShaderId }),
    ...(temporal === undefined ? {} : { temporal }),
    ...(skinned ? { skinned: true } : {}),
  };
}

export function collectUsedCustomQueues(state: CustomQueueTableState): Set<number> {
  const used = new Set<number>();
  for (let i = 0; i < state.customShadowQueueList.length; i++) {
    const entry = state.customShadowQueueList[i];
    if (entry !== undefined) used.add(entry.queue);
  }
  for (let i = 0; i < state.customGBufferQueueList.length; i++) {
    const entry = state.customGBufferQueueList[i];
    if (entry !== undefined) used.add(entry.queue);
  }
  for (let i = 0; i < state.customDeferredGbufferQueueList.length; i++) {
    const entry = state.customDeferredGbufferQueueList[i];
    if (entry !== undefined) used.add(entry.queue);
  }
  for (let i = 0; i < state.customScreenShadowQueueList.length; i++) {
    const entry = state.customScreenShadowQueueList[i];
    if (entry !== undefined) used.add(entry.queue);
  }
  return used;
}

export function findFreeCustomGBufferQueue(used: ReadonlySet<number>): number | undefined {
  for (let q = 1000; q <= 1899; q++) {
    if (!used.has(q)) return q;
  }
  return undefined;
}

export function findFreeCustomShadowQueue(
  used: ReadonlySet<number>,
  transparent: boolean,
  skinned = false,
): number | undefined {
  if (skinned && !transparent) {
    for (let q = 2471; q <= 2487; q++) {
      if (!used.has(q)) return q;
    }
    return undefined;
  }
  const firstStart = transparent ? 3990 : 2491;
  for (let i = 0; i < 10; i++) {
    if (!used.has(firstStart + i)) return firstStart + i;
  }
  const overflowStart = transparent ? 3900 : 2350;
  const overflowCount = transparent ? 90 : 100;
  for (let i = 0; i < overflowCount; i++) {
    if (!used.has(overflowStart + i)) return overflowStart + i;
  }
  return undefined;
}

export function findFreeForwardOnlyCustomQueue(
  used: ReadonlySet<number>,
  skinned: boolean,
): number | undefined {
  if (skinned) return findFreeCustomShadowQueue(used, false, true);
  for (let q = 2350; q <= 2448; q++) {
    if (!used.has(q)) return q;
  }
  return findFreeCustomShadowQueue(used, false, false);
}

function matchesDeferredQueueKey(
  entry: KernelCustomDeferredGbufferQueue,
  key: KernelResourceKey,
): boolean {
  return (
    entry.shaderKey === key ||
    entry.compactShaderKey === key ||
    entry.fullSssShaderKey === key ||
    entry.screenShadowShaderKey === key ||
    entry.temporal?.shaderKey === key ||
    entry.temporal?.compactShaderKey === key ||
    entry.temporal?.fullSssShaderKey === key
  );
}

export function retireCustomPassQueuesFromState(
  state: CustomQueueTableState,
  key: KernelResourceKey,
  compiledId: ShaderProgramId | undefined,
): void {
  const retired = new Set<number>();
  for (const entry of state.customShadowQueueList) {
    if (
      entry.shaderKey === key ||
      entry.depthPrepassShaderKey === key ||
      entry.screenShadowShaderKey === key ||
      (compiledId !== undefined &&
        ((entry.shaderKey === undefined && entry.shaderId === compiledId) ||
          (entry.depthPrepassShaderKey === undefined && entry.depthPrepassShaderId === compiledId)))
    ) {
      retired.add(entry.queue);
    }
  }
  for (const entry of state.customDeferredGbufferQueueList) {
    if (matchesDeferredQueueKey(entry, key)) {
      retired.add(entry.queue);
    }
  }
  for (const entry of state.customScreenShadowQueueList) {
    if (entry.screenShadowShaderKey === key) retired.add(entry.queue);
  }
  collectRetiredShaderQueues(retired, state.customGBufferQueueList, compiledId, key);
  collectRetiredShaderQueues(retired, state.customCardCaptureQueueList, compiledId, key);
  if (retired.size === 0) return;
  const isLive = (entry: { readonly queue: number }): boolean => !retired.has(entry.queue);
  state.customShadowQueueList = state.customShadowQueueList.filter(isLive);
  state.customGBufferQueueList = state.customGBufferQueueList.filter(isLive);
  state.customCardCaptureQueueList = state.customCardCaptureQueueList.filter(isLive);
  state.customDeferredGbufferQueueList = state.customDeferredGbufferQueueList.filter(isLive);
  state.customScreenShadowQueueList = state.customScreenShadowQueueList.filter(isLive);
  for (const [queueKey, queue] of state.customShadowQueueByShader) {
    if (retired.has(queue)) state.customShadowQueueByShader.delete(queueKey);
  }
  for (const [queueKey, queue] of state.customGBufferQueueByKey) {
    if (retired.has(queue)) state.customGBufferQueueByKey.delete(queueKey);
  }
}

export function resolveForwardOnlyDeferredQueue(input: KernelStandardMaterialInput): number {
  if (input.customShaderKey !== undefined) return 2347;
  if (input.alphaMode === 'mask' || input.alphaHash === true) return 2346;
  return 2348;
}

export function resolveUnfoggedOpaqueQueue(
  input: KernelStandardMaterialInput,
  customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
): number {
  const isSkinned =
    input.skinned === true ||
    (input.customShaderKey !== undefined &&
      customShaders.get(input.customShaderKey)?.skinned === true);
  if (input.customShaderKey !== undefined) {
    return isSkinned ? UNFOGGED_SKINNED_CUSTOM_QUEUE : UNFOGGED_RIGID_CUSTOM_QUEUE;
  }
  if (input.alphaMode === 'mask' || input.alphaHash === true) {
    return isSkinned ? UNFOGGED_SKINNED_MASKED_QUEUE : UNFOGGED_RIGID_MASKED_QUEUE;
  }
  if (needsForwardInDeferred(input)) {
    return isSkinned ? UNFOGGED_SKINNED_CUSTOM_QUEUE : UNFOGGED_RIGID_CUSTOM_QUEUE;
  }
  return isSkinned ? UNFOGGED_SKINNED_OPAQUE_QUEUE : UNFOGGED_RIGID_OPAQUE_QUEUE;
}

export function resolveSkinnedQueueForBase(baseQueue: number, transparent: boolean): number {
  if (transparent) {
    if (baseQueue === 2550 || baseQueue >= 3900) return baseQueue;
    if (baseQueue >= 3500 && baseQueue <= 3899) return baseQueue;
    if (baseQueue >= 3200 && baseQueue <= 3499) return OIT_SKINNED_PREMUL_QUEUE;
    if (baseQueue >= 2501 && baseQueue <= 3199) return OIT_SKINNED_STRAIGHT_QUEUE;
    return baseQueue;
  }
  if (baseQueue >= 2451 && baseQueue <= 2490) return baseQueue;
  if (baseQueue === UNFOGGED_RIGID_OPAQUE_QUEUE) return UNFOGGED_SKINNED_OPAQUE_QUEUE;
  if (baseQueue === UNFOGGED_RIGID_CUSTOM_QUEUE) return UNFOGGED_SKINNED_CUSTOM_QUEUE;
  if (baseQueue === UNFOGGED_RIGID_MASKED_QUEUE) return UNFOGGED_SKINNED_MASKED_QUEUE;
  if (baseQueue === 2450) return 2490;
  if (baseQueue === 2346 || baseQueue === 2347) return 2489;
  if (baseQueue === 2348) return 2488;
  return Math.max(2451, Math.min(2487, baseQueue));
}

export function canAssignAutoQueue(queue: number | undefined): boolean {
  return queue === undefined || queue === 2000 || queue === 2450 || queue === 3000;
}
