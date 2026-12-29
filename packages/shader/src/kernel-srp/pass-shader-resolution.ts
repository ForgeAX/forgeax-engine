// Explicit UE 5.9.0-aligned pass shader resolution helpers (GlobalShader / MaterialShared /
// MeshPassProcessor LazilyInitShaders separation). Replaces hidden property-getter side effects
// with explicit descriptor inspection and pass-boundary resolution returning `undefined` (never `0`)
// when a shader is not needed, unavailable, or failed to compile.

import type { SceneShaderSource } from '../kernel/forward-pass-variant.js';
import {
  type KernelError,
  LAYOUT_FAMILY_SCENE_4BGL,
  type Result,
  type ShaderProgramId,
} from './kernel-primitives.js';
import type { CachedCustomShaderRecord } from './standard-renderer-resources.js';
import type {
  KernelCustomDeferredGbufferQueue,
  KernelCustomDeferredGbufferShaders,
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardPipelineFrame,
  PassShaderResolution,
} from './types.js';

export function isValidShaderProgramId(id: ShaderProgramId | 0 | undefined): id is ShaderProgramId {
  return id !== undefined && id !== 0;
}

export function selectValidBuiltinShader(
  preferred: ShaderProgramId | 0 | undefined,
  fallback: () => ShaderProgramId,
): ShaderProgramId {
  return isValidShaderProgramId(preferred) ? preferred : fallback();
}

export function hasPassShaderDescriptor(
  shaderKey: KernelResourceKey | undefined,
  shaderId: ShaderProgramId | 0 | undefined,
): boolean {
  return shaderKey !== undefined || isValidShaderProgramId(shaderId);
}

export function isCustomShaderRegisteredForQueue(
  record: CachedCustomShaderRecord | undefined,
): boolean {
  return (
    record !== undefined &&
    record.resolutionState !== 'error' &&
    record.resolutionState !== 'unavailable'
  );
}

export function getCompiledCustomShaderId(
  record: CachedCustomShaderRecord | undefined,
): ShaderProgramId | undefined {
  return record !== undefined && isValidShaderProgramId(record.compiledShaderId)
    ? record.compiledShaderId
    : undefined;
}

export function passShaderNotNeeded(): PassShaderResolution {
  return { status: 'not-needed', shaderId: undefined };
}

export function passShaderUnavailable(): PassShaderResolution {
  return { status: 'unavailable', shaderId: undefined };
}

export function passShaderReady(shaderId: ShaderProgramId): PassShaderResolution {
  return { status: 'ready', shaderId };
}

export function passShaderFallback(
  shaderId: ShaderProgramId | 0 | undefined,
  error?: KernelError,
): PassShaderResolution {
  if (isValidShaderProgramId(shaderId)) {
    return error === undefined
      ? { status: 'fallback', shaderId }
      : { status: 'fallback', shaderId, error };
  }
  return error === undefined
    ? passShaderUnavailable()
    : { status: 'error', shaderId: undefined, error };
}

export function passShaderError(error: KernelError): PassShaderResolution {
  return { status: 'error', shaderId: undefined, error };
}

export interface ResolveShaderForPassOptions {
  readonly needed?: boolean | undefined;
  readonly shaderKey?: KernelResourceKey | undefined;
  readonly shaderId?: ShaderProgramId | 0 | undefined;
  readonly fallback?: (() => ShaderProgramId | 0 | undefined) | undefined;
}

function resolveWithFallback(
  fallback: (() => ShaderProgramId | 0 | undefined) | undefined,
  primary: PassShaderResolution,
): PassShaderResolution {
  if (fallback !== undefined) {
    const fb = fallback();
    if (isValidShaderProgramId(fb)) {
      return passShaderFallback(fb, primary.error);
    }
  }
  return primary;
}

/**
 * Explicit pass-time shader resolution helper invoked ONLY at actual pass encoding or explicit
 * prewarm boundaries. Distinguishes `not-needed`, `ready`, `unavailable`, `fallback`, and `error`,
 * and guarantees `shaderId` is never `0` (`undefined` on unavailable/error).
 */
export function resolveShaderForPass(
  frame: Pick<KernelStandardPipelineFrame, 'resolveShaderForPass'>,
  options: ResolveShaderForPassOptions,
): PassShaderResolution {
  if (options.needed === false) return passShaderNotNeeded();
  if (options.shaderKey !== undefined && frame.resolveShaderForPass !== undefined) {
    const resolved = frame.resolveShaderForPass(options.shaderKey);
    if (resolved.status === 'ready' && isValidShaderProgramId(resolved.shaderId)) {
      return resolved;
    }
    const normalized =
      resolved.status === 'error' && resolved.error !== undefined
        ? passShaderError(resolved.error)
        : passShaderUnavailable();
    return resolveWithFallback(options.fallback, normalized);
  }
  if (isValidShaderProgramId(options.shaderId)) {
    return passShaderReady(options.shaderId);
  }
  if (options.fallback !== undefined) {
    return passShaderFallback(options.fallback());
  }
  return options.shaderKey === undefined ? passShaderNotNeeded() : passShaderUnavailable();
}

function materializeLazyRecordFactory(
  record: CachedCustomShaderRecord,
  linkSceneProgram: (source: SceneShaderSource) => {
    readonly code: string;
    readonly passVariant: boolean;
  },
): void {
  if (record.lazyFactory === undefined) return;
  const built = record.lazyFactory();
  const linked = linkSceneProgram(built.code);
  record.code = linked.code;
  record.options = { ...built.options, lazy: true };
  record.passVariant = linked.passVariant;
  record.lazyFactory = undefined;
}

export function resolveCachedCustomShader(
  customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  key: KernelResourceKey,
  supportsScene4Bgl: boolean,
  linkSceneProgram: (source: SceneShaderSource) => {
    readonly code: string;
    readonly passVariant: boolean;
  },
  compileCustomShader: (
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions,
  ) => Result<ShaderProgramId, KernelError>,
): PassShaderResolution {
  const record = customShaders.get(key);
  if (record === undefined) return passShaderUnavailable();
  if (record.resolutionState === 'ready' && isValidShaderProgramId(record.compiledShaderId)) {
    return passShaderReady(record.compiledShaderId);
  }
  if (record.resolutionState === 'unavailable') return passShaderUnavailable();
  if (record.resolutionState === 'error') {
    return record.resolutionError !== undefined
      ? passShaderError(record.resolutionError)
      : passShaderUnavailable();
  }
  materializeLazyRecordFactory(record, linkSceneProgram);
  const layoutFamilyId = record.options.layoutFamilyId ?? LAYOUT_FAMILY_SCENE_4BGL;
  if (
    record.options.computeEntryPoint === undefined &&
    !supportsScene4Bgl &&
    layoutFamilyId !== 0
  ) {
    record.resolutionState = 'unavailable';
    record.compiledShaderId = undefined;
    return passShaderUnavailable();
  }
  const compiled = compileCustomShader(key, record.code, record.options);
  if (!compiled.ok) {
    record.resolutionState = 'error';
    record.resolutionError = compiled.error;
    record.compiledShaderId = undefined;
    return passShaderError(compiled.error);
  }
  if (!isValidShaderProgramId(compiled.value)) {
    record.resolutionState = 'unavailable';
    record.compiledShaderId = undefined;
    return passShaderUnavailable();
  }
  record.resolutionState = 'ready';
  record.resolutionError = undefined;
  record.compiledShaderId = compiled.value;
  return passShaderReady(compiled.value);
}

export interface DeferredGbufferShaderSelection {
  readonly compact: boolean;
  readonly withTemporal: boolean;
  readonly hasSubsurfaceContext: boolean;
}

function resolveDeferredGroupShader(
  frame: Pick<KernelStandardPipelineFrame, 'resolveShaderForPass'>,
  group: KernelCustomDeferredGbufferShaders | undefined,
  compact: boolean,
  hasSubsurfaceContext: boolean,
): PassShaderResolution | undefined {
  if (group === undefined) return undefined;
  const preferredKey = compact
    ? group.compactShaderKey
    : hasSubsurfaceContext
      ? group.fullSssShaderKey
      : undefined;
  const preferredId = compact
    ? group.compactShaderId
    : hasSubsurfaceContext
      ? group.fullSssShaderId
      : undefined;
  const hasBase = hasPassShaderDescriptor(group.shaderKey, group.shaderId);
  if (hasPassShaderDescriptor(preferredKey, preferredId)) {
    const primary = resolveShaderForPass(frame, {
      shaderKey: preferredKey,
      shaderId: preferredId,
    });
    if (primary.status === 'ready') return primary;
    if (!hasBase) return primary;
    const base = resolveShaderForPass(frame, {
      shaderKey: group.shaderKey,
      shaderId: group.shaderId,
    });
    return base.status === 'ready' ? passShaderFallback(base.shaderId, primary.error) : primary;
  }
  if (!hasBase) return undefined;
  return resolveShaderForPass(frame, {
    shaderKey: group.shaderKey,
    shaderId: group.shaderId,
  });
}

export function resolveDeferredGbufferPassShader(
  frame: Pick<KernelStandardPipelineFrame, 'resolveShaderForPass'>,
  entry: KernelCustomDeferredGbufferQueue,
  selection: DeferredGbufferShaderSelection,
): PassShaderResolution {
  const primary = selection.withTemporal
    ? resolveDeferredGroupShader(
        frame,
        entry.temporal,
        selection.compact,
        selection.hasSubsurfaceContext,
      )
    : undefined;
  if (primary !== undefined && (primary.status === 'ready' || primary.status === 'fallback')) {
    return primary;
  }
  const base = resolveDeferredGroupShader(
    frame,
    entry,
    selection.compact,
    selection.hasSubsurfaceContext,
  );
  if (base !== undefined && (base.status === 'ready' || base.status === 'fallback')) {
    return primary !== undefined ? passShaderFallback(base.shaderId, primary.error) : base;
  }
  return primary ?? base ?? passShaderUnavailable();
}

export function hasDeferredShaderDescriptor(
  group: KernelCustomDeferredGbufferShaders | undefined,
  compact: boolean,
): boolean {
  if (group === undefined) return false;
  if (compact && hasPassShaderDescriptor(group.compactShaderKey, group.compactShaderId)) {
    return true;
  }
  return hasPassShaderDescriptor(group.shaderKey, group.shaderId);
}
