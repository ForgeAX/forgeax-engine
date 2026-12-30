// Lazy cache for discard-free opaque Deferred GBuffer shader programs.

import {
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type KernelDeferredGbufferWgslOptions,
} from '../kernel/core-pipeline-wgsl.js';
import type { KernelAssetApi } from './kernel-interfaces.js';
import {
  LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
  LAYOUT_FAMILY_SCENE_4BGL,
  type ShaderProgramId,
} from './kernel-primitives.js';

export interface DeferredGbufferOpaqueCache {
  readonly get: (
    compact: boolean,
    withTemporal: boolean,
    useCompactChannels: boolean,
    hasSubsurfaceContext: boolean,
    skinned: boolean,
    textured: boolean,
  ) => ShaderProgramId;
  readonly clear: () => void;
}

function encodeGbufferOpaqueKey(
  compact: boolean,
  withTemporal: boolean,
  ch: boolean,
  sss: boolean,
  skinned: boolean,
  textured: boolean,
): number {
  return (
    (compact ? 1 : 0) |
    (withTemporal ? 2 : 0) |
    (ch ? 4 : 0) |
    (sss ? 8 : 0) |
    (skinned ? 16 : 0) |
    (textured ? 32 : 0)
  );
}

function buildGbufferOpaqueColorTargets(
  compact: boolean,
  withTemporal: boolean,
  ch: boolean,
  sss: boolean,
  hdr: GPUTextureFormat,
  temporalFormat: GPUTextureFormat,
): Array<{ format: GPUTextureFormat; blendMode: 'none' }> {
  const targets: Array<{ format: GPUTextureFormat; blendMode: 'none' }> = compact
    ? [
        { format: hdr, blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
      ]
    : [
        { format: hdr, blendMode: 'none' },
        { format: 'rg32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
        { format: sss ? 'rg32uint' : 'r32uint', blendMode: 'none' },
        { format: 'rg32uint', blendMode: 'none' },
      ];
  if (compact && ch) targets.push({ format: 'r32uint', blendMode: 'none' });
  if (withTemporal) targets.push({ format: temporalFormat, blendMode: 'none' });
  return targets;
}

export function createDeferredGbufferOpaqueCache(
  assets: KernelAssetApi,
  allocatedShaders: ShaderProgramId[],
  supported: boolean,
  supportsTemporalGroup3: boolean,
  hdr: GPUTextureFormat,
  temporalFormat: GPUTextureFormat,
  applySpecularAa: (code: string) => string,
  getBuildDeferredGbufferWgsl?: () =>
    | ((options?: KernelDeferredGbufferWgslOptions) => string)
    | undefined,
  getDowngradeDeferredGbufferTemporal?: () => ((code: string) => string) | undefined,
): DeferredGbufferOpaqueCache {
  const cache = new Map<number, ShaderProgramId>();
  return {
    get(compact, withTemporal, useCompactChannels, hasSubsurfaceContext, skinned, textured) {
      if (!supported) return 0 as ShaderProgramId;
      const buildDeferredGbufferWgsl = getBuildDeferredGbufferWgsl?.();
      if (buildDeferredGbufferWgsl === undefined) return 0 as ShaderProgramId;
      const ch = compact && useCompactChannels;
      const sss = !compact && hasSubsurfaceContext;
      const key = encodeGbufferOpaqueKey(compact, withTemporal, ch, sss, skinned, textured);
      const existing = cache.get(key);
      if (existing !== undefined) return existing;
      const raw = buildDeferredGbufferWgsl({
        skinned,
        untextured: !textured,
        withTemporal,
        compact,
        compactChannels: ch,
        noDiscard: true,
      });
      const colorTargets = buildGbufferOpaqueColorTargets(
        compact,
        withTemporal,
        ch,
        sss,
        hdr,
        temporalFormat,
      );
      const downgradeTemporal = getDowngradeDeferredGbufferTemporal?.();
      const code = applySpecularAa(
        withTemporal && !supportsTemporalGroup3 && downgradeTemporal !== undefined
          ? downgradeTemporal(raw)
          : raw,
      );
      const layoutFamilyId =
        withTemporal && supportsTemporalGroup3
          ? LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE
          : LAYOUT_FAMILY_SCENE_4BGL;
      const res = assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: compact ? 'fs_gbuffer_compact' : 'fs_gbuffer',
        layoutFamilyId,
        ...(!textured ? { customMaterialLayout: [] } : {}),
        vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
        colorTargets,
        depthFormat: 'depth32float',
        sampleCount: 1,
        label: `standard.deferred-gbuffer-opaque.${key}`,
      });
      const id = res.ok ? res.value : (0 as ShaderProgramId);
      cache.set(key, id);
      if (id !== 0) allocatedShaders.push(id);
      return id;
    },
    clear() {
      cache.clear();
    },
  };
}
