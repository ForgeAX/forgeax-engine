// GPU-native alpha-coverage-preserving 2D / 2D-array mipmap generator.
//
// Zero CPU readbacks, zero compute-shader requirement: executes identically on WebGPU,
// Dawn (Metal/Vulkan/DX12), Desktop Native, and WebGL2 via pure fullscreen raster passes
// plus hardware `PHYS_GENERATE_MIPS` reductions.
//
// Algorithm per array layer:
// 1. `fs_base` + `generateMips`: computes exact 2x2 bilinear sub-texel mip-0 coverage C0 -> 1x1.
// 2. For each mip level m = 1..M-1:
//    a. `fs_downsample`: 2x2 box downsample from previous unscaled mip into a disjoint `rgba16float`
//       scratch target with alpha-weighted RGB (eliminates dark cutout fringes) and linear alpha.
//    b. 3 iterations of 4-channel parallel log2 search (`fs_probe` + `generateMips` + `fs_refine`)
//       narrowing `log2(scale)` over `[-2, 4]` (`[0.25x, 16x]`) by 125x (<= 3.4% bracket width).
//    c. `fs_apply`: secant-interpolates the final scale inside `[lo, hi]` and writes
//       `(unscaled.rgb, clamp(unscaled.a * scale, 0, 1))` directly to `target[mip m]` (hardware
//       encodes linear -> sRGB for `rgba8unorm-srgb`, with zero WebGL2 same-texture feedback).

import {
  COLOR_DOMAIN_LINEAR_HDR,
  type FrameRecorder,
  type KernelAssetApi,
  type KernelError,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
  type TextureOrTempId,
} from '@forgeax/engine-shader/kernel-frame';
import { mipDimension, numMipLevels } from '@forgeax/engine-types';
import {
  TEXTURE_FORMAT_BGRA8_UNORM,
  TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId } from '../handles.js';

// RENDER_ATTACHMENT (0x10) | TEXTURE_BINDING (0x04) | COPY_DST (0x02) | COPY_SRC (0x01)
const TEMP_TEX_USAGE = 0x17;
const SEARCH_ITERATIONS = 3;

const FULLSCREEN_VS = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  return vec4<f32>(p[idx], 0.0, 1.0);
}
`;

const BASE_COVERAGE_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var<uniform> u_params: vec4<f32>;
@group(0) @binding(1) var t_src: texture_2d<f32>;
@group(0) @binding(2) var s_lin: sampler;

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let cutoff = u_params.x;
  let inv_dst = u_params.yz;
  let base_px = floor(pos.xy);
  var acc = 0.0;
  for (var iy: i32 = 0; iy < 4; iy = iy + 1) {
    for (var ix: i32 = 0; ix < 4; ix = ix + 1) {
      let off = vec2<f32>((f32(ix) + 0.5) * 0.25, (f32(iy) + 0.5) * 0.25);
      let uv = (base_px + off) * inv_dst;
      let a = textureSampleLevel(t_src, s_lin, uv, 0.0).a;
      acc = acc + select(0.0, 0.0625, a >= cutoff);
    }
  }
  return vec4<f32>(acc, acc, acc, 1.0);
}
`;

const DOWNSAMPLE_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var t_src: texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let src_dims = vec2<i32>(textureDimensions(t_src, 0));
  let max_coord = max(src_dims - vec2<i32>(1), vec2<i32>(0));
  let base = vec2<i32>(pos.xy) * 2;
  let c00 = textureLoad(t_src, min(base + vec2<i32>(0, 0), max_coord), 0);
  let c10 = textureLoad(t_src, min(base + vec2<i32>(1, 0), max_coord), 0);
  let c01 = textureLoad(t_src, min(base + vec2<i32>(0, 1), max_coord), 0);
  let c11 = textureLoad(t_src, min(base + vec2<i32>(1, 1), max_coord), 0);
  let w_sum = c00.a + c10.a + c01.a + c11.a;
  let rgb_weighted = (c00.rgb * c00.a + c10.rgb * c10.a + c01.rgb * c01.a + c11.rgb * c11.a) / max(w_sum, 1e-5);
  let rgb_plain = (c00.rgb + c10.rgb + c01.rgb + c11.rgb) * 0.25;
  let rgb_out = select(rgb_plain, rgb_weighted, w_sum > 1e-4);
  return vec4<f32>(rgb_out, w_sum * 0.25);
}
`;

const PROBE_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var<uniform> u_params: vec4<f32>;
@group(0) @binding(1) var t_unscaled: texture_2d<f32>;
@group(0) @binding(2) var s_lin: sampler;
@group(0) @binding(3) var t_bounds: texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let cutoff = u_params.x;
  let inv_size = u_params.yz;
  let init_flag = u_params.w;
  let prev_b = textureLoad(t_bounds, vec2<i32>(0, 0), 0);
  let lo = select(prev_b.x, -2.0, init_flag > 0.5);
  let hi = select(prev_b.y, 4.0, init_flag > 0.5);
  let span = hi - lo;
  let scales = exp2(vec4<f32>(
    lo + span * 0.2,
    lo + span * 0.4,
    lo + span * 0.6,
    lo + span * 0.8,
  ));
  let base_px = floor(pos.xy);
  let c_vec = vec4<f32>(cutoff);
  var acc = vec4<f32>(0.0);
  for (var iy: i32 = 0; iy < 2; iy = iy + 1) {
    for (var ix: i32 = 0; ix < 2; ix = ix + 1) {
      let off = vec2<f32>(f32(ix) * 0.5 + 0.25, f32(iy) * 0.5 + 0.25);
      let a = textureSampleLevel(t_unscaled, s_lin, (base_px + off) * inv_size, 0.0).a;
      let scaled = min(vec4<f32>(1.0), vec4<f32>(a) * scales);
      acc = acc + select(vec4<f32>(0.0), vec4<f32>(0.25), scaled >= c_vec);
    }
  }
  return acc;
}
`;

const REFINE_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var<uniform> u_params: vec4<f32>;
@group(0) @binding(1) var t_cov0: texture_2d<f32>;
@group(0) @binding(2) var t_eval: texture_2d<f32>;
@group(0) @binding(3) var t_bounds: texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) _pos: vec4<f32>) -> @location(0) vec4<f32> {
  let init_flag = u_params.x;
  let c0 = textureLoad(t_cov0, vec2<i32>(0, 0), 0).r;
  let ev = textureLoad(t_eval, vec2<i32>(0, 0), 0);
  let prev = textureLoad(t_bounds, vec2<i32>(0, 0), 0);
  let lo = select(prev.x, -2.0, init_flag > 0.5);
  let hi = select(prev.y, 4.0, init_flag > 0.5);
  let c_lo = select(prev.z, 0.0, init_flag > 0.5);
  let c_hi = select(prev.w, 1.0, init_flag > 0.5);
  let span = hi - lo;
  let p0 = lo + span * 0.2;
  let p1 = lo + span * 0.4;
  let p2 = lo + span * 0.6;
  let p3 = lo + span * 0.8;
  if (c0 <= ev.x) {
    return vec4<f32>(lo, p0, c_lo, ev.x);
  }
  if (c0 <= ev.y) {
    return vec4<f32>(p0, p1, ev.x, ev.y);
  }
  if (c0 <= ev.z) {
    return vec4<f32>(p1, p2, ev.y, ev.z);
  }
  if (c0 <= ev.w) {
    return vec4<f32>(p2, p3, ev.z, ev.w);
  }
  return vec4<f32>(p3, hi, ev.w, c_hi);
}
`;

const APPLY_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var t_unscaled: texture_2d<f32>;
@group(0) @binding(1) var t_cov0: texture_2d<f32>;
@group(0) @binding(2) var t_bounds: texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let c0 = textureLoad(t_cov0, vec2<i32>(0, 0), 0).r;
  let b = textureLoad(t_bounds, vec2<i32>(0, 0), 0);
  let lo = b.x;
  let hi = b.y;
  let c_lo = b.z;
  let c_hi = b.w;
  let denom = c_hi - c_lo;
  var log_scale = 0.5 * (lo + hi);
  if (c_lo <= 1e-5 && c_hi > 1e-5) {
    log_scale = hi;
  } else if (denom > 1e-5) {
    log_scale = mix(lo, hi, clamp((c0 - c_lo) / denom, 0.0, 1.0));
  }
  let scale = select(1.0, exp2(log_scale), c0 > 1e-5 && c0 < 1.0 - 1e-5);
  let src = textureLoad(t_unscaled, vec2<i32>(pos.xy), 0);
  return vec4<f32>(src.rgb, clamp(src.a * scale, 0.0, 1.0));
}
`;

export interface AlphaCoverageMipGenJob {
  readonly textureId: TextureId;
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly format: GPUTextureFormat;
  readonly alphaCoverageThreshold: number;
  readonly baseLayer?: number | undefined;
  readonly layerCount?: number | undefined;
}

export interface PendingMipGenLayerRange {
  baseLayer: number;
  layerCount: number;
}

export interface PendingMipGenItem {
  readonly texId: TextureId;
  readonly baseLayer?: number | undefined;
  readonly layerCount?: number | undefined;
  readonly alphaCoverage?: boolean | undefined;
}

interface PendingAlphaCoverageEntry {
  readonly job: AlphaCoverageMipGenJob;
  layers: 'all' | PendingMipGenLayerRange[];
}

interface PendingMipGenUploadConfig {
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly format: TextureFormatCode;
}

export function formatCodeToAlphaCoverageFormat(
  code: TextureFormatCode,
): GPUTextureFormat | undefined {
  switch (code) {
    case TEXTURE_FORMAT_RGBA8_UNORM:
      return 'rgba8unorm';
    case TEXTURE_FORMAT_RGBA8_UNORM_SRGB:
      return 'rgba8unorm-srgb';
    case TEXTURE_FORMAT_BGRA8_UNORM:
      return 'bgra8unorm';
    case TEXTURE_FORMAT_BGRA8_UNORM_SRGB:
      return 'bgra8unorm-srgb';
    case TEXTURE_FORMAT_RGBA16_FLOAT:
      return 'rgba16float';
    default:
      return undefined;
  }
}

interface CorePrograms {
  readonly base: ShaderProgramId;
  readonly downsample: ShaderProgramId;
  readonly probe: ShaderProgramId;
  readonly refine: ShaderProgramId;
  readonly linearSampler: SamplerId;
}

interface ResolvedPrograms extends CorePrograms {
  readonly apply: ShaderProgramId;
}

/** Lazy per-device shader/sampler cache for GPU alpha-coverage mipmap generation. */
export class AlphaCoverageMipGenCache {
  private core: CorePrograms | undefined;
  private readonly applyByFormat = new Map<GPUTextureFormat, ShaderProgramId>();
  private readonly uniformScratch = new Float32Array(4);

  ensure(assets: KernelAssetApi, targetFormat: GPUTextureFormat): ResolvedPrograms | undefined {
    const core = this.ensureCore(assets);
    if (core === undefined) return undefined;
    let apply = this.applyByFormat.get(targetFormat);
    if (apply === undefined) {
      const res = assets.registerShaderProgram({
        code: APPLY_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [targetFormat],
        colorTargets: [{ format: targetFormat }],
        label: `kernel.alpha-cov-mip.apply.${targetFormat}`,
      });
      if (!res.ok) return undefined;
      apply = res.value;
      this.applyByFormat.set(targetFormat, apply);
    }
    return { ...core, apply };
  }

  uniformBytes(x: number, y: number, z: number, w: number): Uint8Array {
    this.uniformScratch[0] = x;
    this.uniformScratch[1] = y;
    this.uniformScratch[2] = z;
    this.uniformScratch[3] = w;
    return new Uint8Array(this.uniformScratch.buffer.slice(0));
  }

  private ensureCore(assets: KernelAssetApi): CorePrograms | undefined {
    if (this.core !== undefined) return this.core;
    const base = assets.registerShaderProgram({
      code: BASE_COVERAGE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      colorTargets: [{ format: 'rgba16float' }],
      label: 'kernel.alpha-cov-mip.base',
    });
    if (!base.ok) return undefined;
    const downsample = assets.registerShaderProgram({
      code: DOWNSAMPLE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      colorTargets: [{ format: 'rgba16float' }],
      label: 'kernel.alpha-cov-mip.downsample',
    });
    if (!downsample.ok) {
      assets.destroyShaderProgram(base.value);
      return undefined;
    }
    const probe = assets.registerShaderProgram({
      code: PROBE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      colorTargets: [{ format: 'rgba16float' }],
      label: 'kernel.alpha-cov-mip.probe',
    });
    if (!probe.ok) {
      assets.destroyShaderProgram(base.value);
      assets.destroyShaderProgram(downsample.value);
      return undefined;
    }
    const refine = assets.registerShaderProgram({
      code: REFINE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      colorTargets: [{ format: 'rgba16float' }],
      label: 'kernel.alpha-cov-mip.refine',
    });
    if (!refine.ok) {
      assets.destroyShaderProgram(base.value);
      assets.destroyShaderProgram(downsample.value);
      assets.destroyShaderProgram(probe.value);
      return undefined;
    }
    const sampler = assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'nearest',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: 'kernel.alpha-cov-mip.linear',
    });
    if (!sampler.ok) {
      assets.destroyShaderProgram(base.value);
      assets.destroyShaderProgram(downsample.value);
      assets.destroyShaderProgram(probe.value);
      assets.destroyShaderProgram(refine.value);
      return undefined;
    }
    this.core = {
      base: base.value,
      downsample: downsample.value,
      probe: probe.value,
      refine: refine.value,
      linearSampler: sampler.value,
    };
    return this.core;
  }

  /** Clear cached IDs after device loss without invoking destroy on the dead device. */
  reset(): void {
    this.core = undefined;
    this.applyByFormat.clear();
  }

  dispose(assets: KernelAssetApi): void {
    if (this.core !== undefined) {
      assets.destroyShaderProgram(this.core.base);
      assets.destroyShaderProgram(this.core.downsample);
      assets.destroyShaderProgram(this.core.probe);
      assets.destroyShaderProgram(this.core.refine);
      assets.destroySampler(this.core.linearSampler);
      this.core = undefined;
    }
    for (const id of this.applyByFormat.values()) assets.destroyShaderProgram(id);
    this.applyByFormat.clear();
  }
}

function mergeLayerIntervals(
  ranges: PendingMipGenLayerRange[],
  baseLayer: number,
  layerCount: number,
): void {
  ranges.push({ baseLayer, layerCount });
  ranges.sort((a, b) => a.baseLayer - b.baseLayer);
  let write = 0;
  for (let i = 1; i < ranges.length; i++) {
    const cur = ranges[write] as PendingMipGenLayerRange;
    const next = ranges[i] as PendingMipGenLayerRange;
    const curEnd = cur.baseLayer + cur.layerCount;
    const nextEnd = next.baseLayer + next.layerCount;
    if (next.baseLayer <= curEnd) {
      cur.layerCount = Math.max(curEnd, nextEnd) - cur.baseLayer;
    } else {
      write += 1;
      ranges[write] = next;
    }
  }
  ranges.length = write + 1;
}

function clampLayerSlice(
  baseLayer: number,
  layerCount: number,
  totalLayers?: number,
): { readonly base: number; readonly count: number; readonly coversAll: boolean } | undefined {
  const rawBase = Math.max(0, baseLayer | 0);
  const rawCount = Math.max(0, layerCount | 0);
  if (rawCount <= 0) return undefined;
  const base = totalLayers !== undefined ? Math.min(rawBase, totalLayers) : rawBase;
  const count = totalLayers !== undefined ? Math.min(rawCount, totalLayers - base) : rawCount;
  if (count <= 0) return undefined;
  return {
    base,
    count,
    coversAll: totalLayers !== undefined && base === 0 && count >= totalLayers,
  };
}

function mergeLayersState(
  existing: 'all' | PendingMipGenLayerRange[] | undefined,
  base: number,
  count: number,
  totalLayers?: number,
): 'all' | PendingMipGenLayerRange[] {
  if (existing === 'all') return 'all';
  if (existing === undefined) return [{ baseLayer: base, layerCount: count }];
  mergeLayerIntervals(existing, base, count);
  if (
    totalLayers !== undefined &&
    existing.length === 1 &&
    existing[0]?.baseLayer === 0 &&
    (existing[0]?.layerCount ?? 0) >= totalLayers
  ) {
    return 'all';
  }
  return existing;
}

function resolveAlphaCoverageFormatForUpload(
  format: TextureFormatCode,
  alphaCoverageThreshold: number | undefined,
  isCube: boolean,
  canAlphaCoverageGpu: boolean,
): GPUTextureFormat | undefined {
  if (
    alphaCoverageThreshold === undefined ||
    alphaCoverageThreshold <= 0 ||
    alphaCoverageThreshold >= 1 ||
    isCube ||
    !canAlphaCoverageGpu
  ) {
    return undefined;
  }
  return formatCodeToAlphaCoverageFormat(format);
}

/**
 * Unified deferred GPU mipmap queue for `StandardRenderer`.
 * Deduplicates and coalesces both plain (full & per-slice) and alpha-coverage-preserving
 * mipgen requests per `TextureId` so repeated writes avoid redundant WebGL2 scratch allocations.
 */
export class PendingMipGenQueue {
  private readonly plain = new Map<TextureId, 'all' | PendingMipGenLayerRange[]>();
  private readonly alphaCov = new Map<TextureId, PendingAlphaCoverageEntry>();
  private readonly cache = new AlphaCoverageMipGenCache();

  get size(): number {
    return this.plain.size + this.alphaCov.size;
  }

  enqueueFull(textureId: TextureId): void {
    this.alphaCov.delete(textureId);
    this.plain.set(textureId, 'all');
  }

  enqueuePlain(textureId: TextureId): void {
    this.enqueueFull(textureId);
  }

  enqueueSlices(
    textureId: TextureId,
    baseLayer: number,
    layerCount: number,
    totalLayers?: number,
  ): void {
    const clamped = clampLayerSlice(baseLayer, layerCount, totalLayers);
    if (clamped === undefined) return;
    if (clamped.coversAll) {
      this.enqueueFull(textureId);
      return;
    }
    this.alphaCov.delete(textureId);
    const next = mergeLayersState(
      this.plain.get(textureId),
      clamped.base,
      clamped.count,
      totalLayers,
    );
    this.plain.set(textureId, next);
  }

  enqueueUpload(
    textureId: TextureId,
    cfg: PendingMipGenUploadConfig,
    alphaCoverageThreshold: number | undefined,
    isCube: boolean,
    canAlphaCoverageGpu: boolean,
  ): void {
    const fmt = resolveAlphaCoverageFormatForUpload(
      cfg.format,
      alphaCoverageThreshold,
      isCube,
      canAlphaCoverageGpu,
    );
    if (fmt !== undefined && alphaCoverageThreshold !== undefined) {
      this.plain.delete(textureId);
      this.alphaCov.set(textureId, {
        job: {
          textureId,
          width: cfg.width,
          height: cfg.height,
          arrayLayerCount: cfg.arrayLayerCount,
          mipLevelCount: cfg.mipLevelCount,
          format: fmt,
          alphaCoverageThreshold,
        },
        layers: 'all',
      });
      return;
    }
    this.enqueueFull(textureId);
  }

  enqueueUploadSlices(
    textureId: TextureId,
    cfg: PendingMipGenUploadConfig,
    alphaCoverageThreshold: number | undefined,
    isCube: boolean,
    canAlphaCoverageGpu: boolean,
    baseLayer: number,
    layerCount: number,
  ): void {
    const clamped = clampLayerSlice(baseLayer, layerCount, cfg.arrayLayerCount);
    if (clamped === undefined) return;
    const fmt = resolveAlphaCoverageFormatForUpload(
      cfg.format,
      alphaCoverageThreshold,
      isCube,
      canAlphaCoverageGpu,
    );
    if (fmt === undefined || alphaCoverageThreshold === undefined) {
      this.enqueueSlices(textureId, clamped.base, clamped.count, cfg.arrayLayerCount);
      return;
    }
    this.plain.delete(textureId);
    const job: AlphaCoverageMipGenJob = {
      textureId,
      width: cfg.width,
      height: cfg.height,
      arrayLayerCount: cfg.arrayLayerCount,
      mipLevelCount: cfg.mipLevelCount,
      format: fmt,
      alphaCoverageThreshold,
    };
    const existing = this.alphaCov.get(textureId);
    const layers = clamped.coversAll
      ? 'all'
      : mergeLayersState(existing?.layers, clamped.base, clamped.count, cfg.arrayLayerCount);
    this.alphaCov.set(textureId, { job, layers });
  }

  remove(textureId: TextureId): void {
    this.plain.delete(textureId);
    this.alphaCov.delete(textureId);
  }

  delete(textureId: TextureId): void {
    this.remove(textureId);
  }

  clear(): void {
    this.plain.clear();
    this.alphaCov.clear();
  }

  snapshot(): readonly PendingMipGenItem[] {
    const out: PendingMipGenItem[] = [];
    for (const [texId, entry] of this.plain) {
      if (entry === 'all') {
        out.push({ texId });
      } else {
        for (let i = 0; i < entry.length; i++) {
          const span = entry[i] as PendingMipGenLayerRange;
          out.push({ texId, baseLayer: span.baseLayer, layerCount: span.layerCount });
        }
      }
    }
    for (const [texId, entry] of this.alphaCov) {
      if (entry.layers === 'all') {
        out.push({ texId, alphaCoverage: true });
      } else {
        for (let i = 0; i < entry.layers.length; i++) {
          const span = entry.layers[i] as PendingMipGenLayerRange;
          out.push({
            texId,
            baseLayer: span.baseLayer,
            layerCount: span.layerCount,
            alphaCoverage: true,
          });
        }
      }
    }
    return out;
  }

  flush(rec: FrameRecorder, assets?: KernelAssetApi): void {
    if (this.plain.size > 0) {
      for (const [texId, entry] of this.plain) {
        if (entry === 'all') {
          rec.generateMips(texId);
        } else {
          for (let i = 0; i < entry.length; i++) {
            const span = entry[i] as PendingMipGenLayerRange;
            rec.generateMips(texId, span.baseLayer, span.layerCount);
          }
        }
      }
      this.plain.clear();
    }
    if (this.alphaCov.size > 0) {
      for (const { job, layers } of this.alphaCov.values()) {
        this.flushAlphaCoverageEntry(rec, assets, job, layers);
      }
      this.alphaCov.clear();
    }
  }

  private flushAlphaCoverageEntry(
    rec: FrameRecorder,
    assets: KernelAssetApi | undefined,
    job: AlphaCoverageMipGenJob,
    layers: 'all' | PendingMipGenLayerRange[],
  ): void {
    if (layers === 'all') {
      if (assets === undefined || !recordAlphaCoverageMipGen(rec, assets, this.cache, job)) {
        rec.generateMips(job.textureId);
      }
      return;
    }
    for (let i = 0; i < layers.length; i++) {
      const span = layers[i] as PendingMipGenLayerRange;
      const sliceJob: AlphaCoverageMipGenJob = {
        ...job,
        baseLayer: span.baseLayer,
        layerCount: span.layerCount,
      };
      if (assets === undefined || !recordAlphaCoverageMipGen(rec, assets, this.cache, sliceJob)) {
        rec.generateMips(job.textureId, span.baseLayer, span.layerCount);
      }
    }
  }

  resetForRecovery(): void {
    this.clear();
    this.cache.reset();
  }

  dispose(assets: KernelAssetApi): void {
    this.clear();
    this.cache.dispose(assets);
  }
}

function drawPassToTarget(
  rec: FrameRecorder,
  texture: TextureOrTempId,
  mipLevel: number,
  arrayLayer: number,
  shaderId: ShaderProgramId,
  bgId: BindingSetId,
): void {
  rec.beginRenderPass({
    colorAttachments: [
      {
        texture,
        mipLevel,
        arrayLayer,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
  });
  rec.drawFullscreen(shaderId, bgId);
  rec.endRenderPass();
}

/**
 * Records GPU alpha-coverage-preserving mipmap passes directly onto `FrameRecorder`
 * for an uploaded `TextureAsset` (`StandardRenderer.flushPendingMipGens`).
 * Returns `false` if shader setup is unavailable so the caller can fall back to `generateMips`.
 */
export function recordAlphaCoverageMipGen(
  rec: FrameRecorder,
  assets: KernelAssetApi,
  cache: AlphaCoverageMipGenCache,
  job: AlphaCoverageMipGenJob,
): boolean {
  if (job.mipLevelCount <= 1) return true;
  const progs = cache.ensure(assets, job.format);
  if (progs === undefined) return false;

  const cov0W = Math.max(1, job.width >> 1);
  const cov0H = Math.max(1, job.height >> 1);
  const cov0Mips = numMipLevels({ width: cov0W, height: cov0H });
  const cov0LastMip = cov0Mips - 1;
  const layerStart = Math.max(0, Math.min(job.arrayLayerCount, job.baseLayer ?? 0));
  const layerEnd =
    job.layerCount !== undefined
      ? Math.min(job.arrayLayerCount, layerStart + Math.max(0, job.layerCount))
      : job.arrayLayerCount;

  for (let layer = layerStart; layer < layerEnd; layer++) {
    const cov0Tex = rec.acquireTempTexture(
      TEXTURE_FORMAT_RGBA16_FLOAT,
      cov0W,
      cov0H,
      1,
      1,
      cov0Mips,
      TEMP_TEX_USAGE,
      COLOR_DOMAIN_LINEAR_HDR,
      false,
      'alpha-cov.cov0',
    );
    const boundsA = rec.acquireTempTexture(
      TEXTURE_FORMAT_RGBA16_FLOAT,
      1,
      1,
      1,
      1,
      1,
      TEMP_TEX_USAGE,
      COLOR_DOMAIN_LINEAR_HDR,
      false,
      'alpha-cov.boundsA',
    );
    const boundsB = rec.acquireTempTexture(
      TEXTURE_FORMAT_RGBA16_FLOAT,
      1,
      1,
      1,
      1,
      1,
      TEMP_TEX_USAGE,
      COLOR_DOMAIN_LINEAR_HDR,
      false,
      'alpha-cov.boundsB',
    );

    const baseUniform = rec.writeUniform(
      cache.uniformBytes(job.alphaCoverageThreshold, 1 / cov0W, 1 / cov0H, 0),
    );
    const baseBg = rec
      .beginBindingSet()
      .bindUniformSlice(0, baseUniform.offset, baseUniform.length)
      .bindTextureView(1, job.textureId, {
        baseMipLevel: 0,
        mipLevelCount: 1,
        baseArrayLayer: layer,
      })
      .bindSampler(2, progs.linearSampler)
      .finish();
    drawPassToTarget(rec, cov0Tex, 0, 0, progs.base, baseBg);
    if (cov0Mips > 1) rec.generateMips(cov0Tex);

    let prevUnscaled: TextureOrTempId = job.textureId;
    let prevIsTarget = true;

    for (let mip = 1; mip < job.mipLevelCount; mip++) {
      const mipW = mipDimension(job.width, mip);
      const mipH = mipDimension(job.height, mip);
      const curUnscaled = rec.acquireTempTexture(
        TEXTURE_FORMAT_RGBA16_FLOAT,
        mipW,
        mipH,
        1,
        1,
        1,
        TEMP_TEX_USAGE,
        COLOR_DOMAIN_LINEAR_HDR,
        false,
        `alpha-cov.unscaled.${mip}`,
      );
      const dsBg = rec
        .beginBindingSet()
        .bindTextureView(0, prevUnscaled, {
          baseMipLevel: 0,
          mipLevelCount: 1,
          baseArrayLayer: prevIsTarget ? layer : 0,
        })
        .finish();
      drawPassToTarget(rec, curUnscaled, 0, 0, progs.downsample, dsBg);

      const evalMips = numMipLevels({ width: mipW, height: mipH });
      const evalLastMip = evalMips - 1;
      const evalPyr = rec.acquireTempTexture(
        TEXTURE_FORMAT_RGBA16_FLOAT,
        mipW,
        mipH,
        1,
        1,
        evalMips,
        TEMP_TEX_USAGE,
        COLOR_DOMAIN_LINEAR_HDR,
        false,
        `alpha-cov.eval.${mip}`,
      );

      let latestBounds: TextureOrTempId = boundsA;
      for (let iter = 0; iter < SEARCH_ITERATIONS; iter++) {
        const initFlag = iter === 0 ? 1 : 0;
        const boundsSrc = iter === 0 ? cov0Tex : iter % 2 === 1 ? boundsA : boundsB;
        const boundsSrcMip = iter === 0 ? cov0LastMip : 0;
        const boundsDst = iter % 2 === 0 ? boundsA : boundsB;

        const probeU = rec.writeUniform(
          cache.uniformBytes(job.alphaCoverageThreshold, 1 / mipW, 1 / mipH, initFlag),
        );
        const probeBg = rec
          .beginBindingSet()
          .bindUniformSlice(0, probeU.offset, probeU.length)
          .bindTextureView(1, curUnscaled, { baseMipLevel: 0, mipLevelCount: 1 })
          .bindSampler(2, progs.linearSampler)
          .bindTextureView(3, boundsSrc, { baseMipLevel: boundsSrcMip, mipLevelCount: 1 })
          .finish();
        drawPassToTarget(rec, evalPyr, 0, 0, progs.probe, probeBg);
        if (evalMips > 1) rec.generateMips(evalPyr);

        const refineU = rec.writeUniform(cache.uniformBytes(initFlag, 0, 0, 0));
        const refineBg = rec
          .beginBindingSet()
          .bindUniformSlice(0, refineU.offset, refineU.length)
          .bindTextureView(1, cov0Tex, { baseMipLevel: cov0LastMip, mipLevelCount: 1 })
          .bindTextureView(2, evalPyr, { baseMipLevel: evalLastMip, mipLevelCount: 1 })
          .bindTextureView(3, boundsSrc, { baseMipLevel: boundsSrcMip, mipLevelCount: 1 })
          .finish();
        drawPassToTarget(rec, boundsDst, 0, 0, progs.refine, refineBg);
        latestBounds = boundsDst;
      }

      const applyBg = rec
        .beginBindingSet()
        .bindTextureView(0, curUnscaled, { baseMipLevel: 0, mipLevelCount: 1 })
        .bindTextureView(1, cov0Tex, { baseMipLevel: cov0LastMip, mipLevelCount: 1 })
        .bindTextureView(2, latestBounds, { baseMipLevel: 0, mipLevelCount: 1 })
        .finish();
      drawPassToTarget(rec, job.textureId, mip, layer, progs.apply, applyBg);

      prevUnscaled = curUnscaled;
      prevIsTarget = false;
    }
  }
  return true;
}

export interface GraphAlphaCoverageMipGenOptions {
  readonly prefix: string;
  readonly target: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly format: GPUTextureFormat;
  readonly alphaCoverageThreshold: number;
}

function addGraphFullscreenPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  target: KernelGraphTextureHandle,
  mipLevel: number,
  arrayLayer: number,
  reads: readonly KernelGraphTextureViewHandle[],
  shaderId: ShaderProgramId,
  prepareBindings: (
    resources: Parameters<
      NonNullable<
        Parameters<
          KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
        >[1]['prepare']
      >
    >[1],
  ) => BindingSetId,
): Result<void, KernelError> {
  let bgId: BindingSetId | 0 = 0;
  return builder.addRasterPass(name, {
    reads,
    colorAttachments: [
      {
        target,
        mipLevel,
        arrayLayer,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    prepare: (_frame, resources) => {
      bgId = prepareBindings(resources);
    },
    encode: (pass) => pass.drawFullscreen(shaderId, bgId),
  });
}

/**
 * Installs GPU alpha-coverage-preserving mipmap passes into a RenderGraph builder
 * for a baked `GpuTextureAsset` (`EcsGpuTextureSync.installBakeGroup`).
 */
export function addAlphaCoverageMipGenPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  assets: KernelAssetApi,
  cache: AlphaCoverageMipGenCache,
  opts: GraphAlphaCoverageMipGenOptions,
): Result<void, KernelError> {
  if (opts.mipLevelCount <= 1) return ok(undefined);
  const progs = cache.ensure(assets, opts.format);
  if (progs === undefined) {
    return builder.addMipGenPass(`${opts.prefix}/fallback-mips`, opts.target);
  }

  const cov0W = Math.max(1, opts.width >> 1);
  const cov0H = Math.max(1, opts.height >> 1);
  const cov0Mips = numMipLevels({ width: cov0W, height: cov0H });
  const cov0LastMip = cov0Mips - 1;
  const baseUniformBytes = cache.uniformBytes(opts.alphaCoverageThreshold, 1 / cov0W, 1 / cov0H, 0);

  for (let layer = 0; layer < opts.arrayLayerCount; layer++) {
    const layerPrefix = `${opts.prefix}/l${layer}`;
    const cov0Res = builder.createTexture(`${layerPrefix}/cov0`, {
      format: 'rgba16float',
      width: cov0W,
      height: cov0H,
      mipLevelCount: cov0Mips,
      usage: TEMP_TEX_USAGE,
    });
    if (!cov0Res.ok) return cov0Res;
    const cov0Tex = cov0Res.value;

    const mip0View = builder.view(opts.target, {
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: layer,
    });
    const basePass = addGraphFullscreenPass(
      builder,
      `${layerPrefix}/base`,
      cov0Tex,
      0,
      0,
      [mip0View],
      progs.base,
      (res) => {
        const u = res.writeUniform(baseUniformBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, u.offset, u.length);
        res.bindTexture(b, 1, mip0View);
        b.bindSampler(2, progs.linearSampler);
        return b.finish();
      },
    );
    if (!basePass.ok) return basePass;
    if (cov0Mips > 1) {
      const cov0MipRes = builder.addMipGenPass(`${layerPrefix}/cov0-mips`, cov0Tex);
      if (!cov0MipRes.ok) return cov0MipRes;
    }

    const cov0LastView = builder.view(cov0Tex, { baseMipLevel: cov0LastMip, mipLevelCount: 1 });
    let prevView: KernelGraphTextureViewHandle = mip0View;

    for (let mip = 1; mip < opts.mipLevelCount; mip++) {
      const mipPrefix = `${layerPrefix}/m${mip}`;
      const mipW = mipDimension(opts.width, mip);
      const mipH = mipDimension(opts.height, mip);
      const unscaledRes = builder.createTexture(`${mipPrefix}/unscaled`, {
        format: 'rgba16float',
        width: mipW,
        height: mipH,
        mipLevelCount: 1,
        usage: TEMP_TEX_USAGE,
      });
      if (!unscaledRes.ok) return unscaledRes;
      const curUnscaled = unscaledRes.value;
      const srcForDownsample = prevView;
      const dsPass = addGraphFullscreenPass(
        builder,
        `${mipPrefix}/downsample`,
        curUnscaled,
        0,
        0,
        [srcForDownsample],
        progs.downsample,
        (res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcForDownsample);
          return b.finish();
        },
      );
      if (!dsPass.ok) return dsPass;

      const curUnscaledView = builder.view(curUnscaled, { baseMipLevel: 0, mipLevelCount: 1 });
      const evalMips = numMipLevels({ width: mipW, height: mipH });
      const evalLastMip = evalMips - 1;
      let latestBoundsView: KernelGraphTextureViewHandle = cov0LastView;

      for (let iter = 0; iter < SEARCH_ITERATIONS; iter++) {
        const initFlag = iter === 0 ? 1 : 0;
        const boundsSrcView = latestBoundsView;
        const evalRes = builder.createTexture(`${mipPrefix}/eval-${iter}`, {
          format: 'rgba16float',
          width: mipW,
          height: mipH,
          mipLevelCount: evalMips,
          usage: TEMP_TEX_USAGE,
        });
        if (!evalRes.ok) return evalRes;
        const evalPyr = evalRes.value;

        const probeUBytes = cache.uniformBytes(
          opts.alphaCoverageThreshold,
          1 / mipW,
          1 / mipH,
          initFlag,
        );
        const probePass = addGraphFullscreenPass(
          builder,
          `${mipPrefix}/probe-${iter}`,
          evalPyr,
          0,
          0,
          [curUnscaledView, boundsSrcView],
          progs.probe,
          (res) => {
            const u = res.writeUniform(probeUBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, u.offset, u.length);
            res.bindTexture(b, 1, curUnscaledView);
            b.bindSampler(2, progs.linearSampler);
            res.bindTexture(b, 3, boundsSrcView);
            return b.finish();
          },
        );
        if (!probePass.ok) return probePass;
        if (evalMips > 1) {
          const evalMipRes = builder.addMipGenPass(`${mipPrefix}/eval-mips-${iter}`, evalPyr);
          if (!evalMipRes.ok) return evalMipRes;
        }

        const evalLastView = builder.view(evalPyr, { baseMipLevel: evalLastMip, mipLevelCount: 1 });
        const boundsOutRes = builder.createTexture(`${mipPrefix}/bounds-${iter}`, {
          format: 'rgba16float',
          width: 1,
          height: 1,
          mipLevelCount: 1,
          usage: TEMP_TEX_USAGE,
        });
        if (!boundsOutRes.ok) return boundsOutRes;
        const boundsOut = boundsOutRes.value;

        const refineUBytes = cache.uniformBytes(initFlag, 0, 0, 0);
        const refinePass = addGraphFullscreenPass(
          builder,
          `${mipPrefix}/refine-${iter}`,
          boundsOut,
          0,
          0,
          [cov0LastView, evalLastView, boundsSrcView],
          progs.refine,
          (res) => {
            const u = res.writeUniform(refineUBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, u.offset, u.length);
            res.bindTexture(b, 1, cov0LastView);
            res.bindTexture(b, 2, evalLastView);
            res.bindTexture(b, 3, boundsSrcView);
            return b.finish();
          },
        );
        if (!refinePass.ok) return refinePass;
        latestBoundsView = builder.view(boundsOut, { baseMipLevel: 0, mipLevelCount: 1 });
      }

      const finalBoundsView = latestBoundsView;
      const applyPass = addGraphFullscreenPass(
        builder,
        `${mipPrefix}/apply`,
        opts.target,
        mip,
        layer,
        [curUnscaledView, cov0LastView, finalBoundsView],
        progs.apply,
        (res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, curUnscaledView);
          res.bindTexture(b, 1, cov0LastView);
          res.bindTexture(b, 2, finalBoundsView);
          return b.finish();
        },
      );
      if (!applyPass.ok) return applyPass;

      prevView = curUnscaledView;
    }
  }
  return ok(undefined);
}
