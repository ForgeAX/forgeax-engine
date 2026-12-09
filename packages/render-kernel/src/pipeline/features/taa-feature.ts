// Temporal Anti-Aliasing (TAA) KernelRenderFeature on KernelRenderGraph:
//   - Halton(2, 3) sub-pixel jitter sequence helper for camera projection jitter
//   - Reprojection via `prevViewProj * invCurrViewProj` using scene depth
//   - 3x3 YCoCg variance clipping neighborhood clamp + Reinhard luminance-weighted temporal resolve
//   - Managed double-buffered RGBA16F history via `TemporalHistoryPool`
// Executes identically across Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import { TAA_SCENE_VELOCITY_KERNEL_WGSL } from '@forgeax/engine-shader';
import type { KernelOwnedAssetApi } from '../../contract.js';
import {
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import { SCENE_COVERAGE_EXTRA_KEY, SCENE_VELOCITY_EXTRA_KEY } from './scene-velocity-feature.js';

/** Standard Halton radical-inverse sequence in `(0, 1)`. */
export function haltonSequence(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

/**
 * Computes Halton(2, 3) sub-pixel jitter offsets in WebGPU NDC space (`[-1/w, +1/w]`, `[-1/h, +1/h]`,
 * with `+Y` up inverse of pixel `+Y` down) for clip-space X/Y translation (`out[0] * wRow`, `out[1] * wRow`)
 * or `camera.jitterNdc`.
 */
export function haltonJitterNdc(
  frameIndex: number,
  width: number,
  height: number,
  out: [number, number],
  period = 16,
): [number, number] {
  const sample = (Math.abs(frameIndex | 0) % Math.max(1, period | 0)) + 1;
  const jx = (haltonSequence(sample, 2) - 0.5) * 2;
  const jy = (haltonSequence(sample, 3) - 0.5) * 2;
  out[0] = width > 0 ? jx / width : 0;
  // WebGPU NDC is +Y up (inverse of pixel +Y down).
  out[1] = height > 0 ? -jy / height : 0;
  return out;
}

function buildTaaResolveWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct TaaUniforms {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: blendFactor, y: varianceGamma, z: historyValid (0 or 1), w: sharpness
  params: vec4<f32>,
  // xy: invResolution, zw: jitterNdc
  screen: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_taa: TaaUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_hist: texture_2d<f32>;
@group(0) @binding(3) var t_depth: ${depthType};
@group(0) @binding(4) var s_lin: sampler;

fn rgb_to_ycocg(c: vec3<f32>) -> vec3<f32> {
  let y = 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
  let co = 0.5 * c.r - 0.5 * c.b;
  let cg = -0.25 * c.r + 0.5 * c.g - 0.25 * c.b;
  return vec3<f32>(y, co, cg);
}

fn ycocg_to_rgb(c: vec3<f32>) -> vec3<f32> {
  let r = c.x + c.y - c.z;
  let g = c.x + c.z;
  let b = c.x - c.y - c.z;
  return max(vec3<f32>(r, g, b), vec3<f32>(0.0));
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn reinhard_tonemap(c: vec3<f32>) -> vec3<f32> {
  return c / (1.0 + luma(max(c, vec3<f32>(0.0))));
}

fn reinhard_inverse(c: vec3<f32>) -> vec3<f32> {
  return c / max(1.0 - luma(c), 1e-4);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_curr, 0));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let curr_rgba = textureSampleLevel(t_curr, s_lin, in.uv, 0.0);
  let curr_rgb = max(curr_rgba.rgb, vec3<f32>(0.0));

  if (u_taa.params.z < 0.5) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  var closest_depth = textureLoad(t_depth, dp, 0);
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let sp = clamp(dp + vec2<i32>(dx, dy), vec2<i32>(0), d_dims - vec2<i32>(1));
      closest_depth = max(closest_depth, textureLoad(t_depth, sp, 0));
    }
  }

  let ndc_curr = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, closest_depth, 1.0);
  let wp_h = u_taa.inv_curr_vp * ndc_curr;
  let wp = (wp_h.xyz / max(abs(wp_h.w), 1e-5)) * select(-1.0, 1.0, wp_h.w >= 0.0);
  let prev_clip = u_taa.prev_vp * vec4<f32>(wp, 1.0);
  if (prev_clip.w <= 1e-4) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }
  let prev_ndc = prev_clip.xy / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);

  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
    return vec4<f32>(curr_rgb, curr_rgba.a);
  }

  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let sp = clamp(px + vec2<i32>(ox, oy), vec2<i32>(0), dims - vec2<i32>(1));
      let s_rgb = reinhard_tonemap(max(textureLoad(t_curr, sp, 0).rgb, vec3<f32>(0.0)));
      let s_ycc = rgb_to_ycocg(s_rgb);
      m1 = m1 + s_ycc;
      m2 = m2 + s_ycc * s_ycc;
    }
  }
  let mean = m1 / 9.0;
  let variance = max(m2 / 9.0 - mean * mean, vec3<f32>(0.0));
  let sigma = sqrt(variance);
  let gamma = max(u_taa.params.y, 0.5);
  let box_min = mean - sigma * gamma;
  let box_max = mean + sigma * gamma;

  var hist_raw = vec3<f32>(0.0);
  if (u_taa.params.w > 0.5) {
    let h_dims = vec2<i32>(textureDimensions(t_hist, 0));
    let h_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), h_dims - vec2<i32>(1));
    hist_raw = max(textureLoad(t_hist, h_px, 0).rgb, vec3<f32>(0.0));
    if (all(abs(hist_raw - curr_rgb) < vec3<f32>(1e-5))) {
      return vec4<f32>(curr_rgb, curr_rgba.a);
    }
  } else {
    hist_raw = max(textureSampleLevel(t_hist, s_lin, prev_uv, 0.0).rgb, vec3<f32>(0.0));
  }
  let hist_ycc = clamp(rgb_to_ycocg(reinhard_tonemap(hist_raw)), box_min, box_max);
  let curr_ycc = rgb_to_ycocg(reinhard_tonemap(curr_rgb));

  let blend = clamp(u_taa.params.x, 0.0, 0.96);
  let resolved_ycc = mix(curr_ycc, hist_ycc, blend);
  let resolved_rgb = reinhard_inverse(ycocg_to_rgb(resolved_ycc));
  return vec4<f32>(resolved_rgb, curr_rgba.a);
}
`;
}

export interface TaaSceneVelocitySource {
  getVelocityViewBytes(): Uint8Array;
  isHistoryValid(): boolean;
}

export interface TaaKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Weight given to history (default `0.85`). */
  readonly blendFactor?: number | undefined;
  /** YCoCg neighborhood variance clipping factor (default `1.25`). */
  readonly varianceClipGamma?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly sceneVelocityProvider?: (() => TaaSceneVelocitySource | undefined) | undefined;
}

export interface TaaKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Invalidates accumulated temporal history (e.g., on camera cut). */
  resetHistory(): void;
  setBlendFactor(blend: number): void;
  setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined): void;
  dispose(): void;
}

/**
 * Creates a Temporal Anti-Aliasing (`TaaKernelFeature`) running directly on `KernelRenderGraph`
 * with `TemporalHistoryPool` ping-pong storage and YCoCg variance clipping.
 */
export function createTaaKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TaaKernelFeatureOptions = {},
): Result<TaaKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? 'kernel.taa';
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);

  const shaderRes = assets.registerShaderProgram({
    code: buildTaaResolveWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.resolve`,
  });
  if (!shaderRes.ok) {
    if (ownsPool) historyPool.dispose();
    return shaderRes;
  }
  const msaaRes = assets.registerShaderProgram({
    code: buildTaaResolveWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.resolve.msaa`,
  });
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.sampler`,
  });
  if (!samplerRes.ok) {
    if (ownsPool) historyPool.dispose();
    return samplerRes;
  }
  const nearestSamplerRes = assets.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${prefix}.nearest-sampler`,
  });
  if (!nearestSamplerRes.ok) {
    assets.destroySampler(samplerRes.value);
    if (ownsPool) historyPool.dispose();
    return nearestSamplerRes;
  }

  const resolveShader: ShaderProgramId = shaderRes.value;
  const resolveMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : resolveShader;
  const linearSampler: SamplerId = samplerRes.value;
  const nearestSampler: SamplerId = nearestSamplerRes.value;
  let velocityTaaShader: ShaderProgramId | undefined;
  let dummyBlackTex: TextureId | undefined;
  let sceneVelocityProvider = options.sceneVelocityProvider;
  const ensureVelocityTaaResources = ():
    | { shader: ShaderProgramId; black: TextureId }
    | undefined => {
    if (velocityTaaShader === undefined) {
      const res = assets.registerShaderProgram({
        code: TAA_SCENE_VELOCITY_KERNEL_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [hdrFormat, 'rgba16float', 'r16float', 'rgba16float'],
        label: `${prefix}.scene-velocity.resolve`,
      });
      if (!res.ok) return undefined;
      velocityTaaShader = res.value;
    }
    if (dummyBlackTex === undefined) {
      const tRes = assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: 0x04 | 0x02,
          label: `${prefix}.black-1x1`,
        },
        new Uint8Array([0, 0, 0, 0]),
      );
      if (!tRes.ok) return undefined;
      dummyBlackTex = tRes.value;
    }
    return { shader: velocityTaaShader, black: dummyBlackTex };
  };
  const velParamsU32 = new Uint32Array(12);
  const velParamsF32 = new Float32Array(velParamsU32.buffer);
  const velParamsBytes = new Uint8Array(velParamsU32.buffer);
  let temporalFrameIndex = 0;

  const uboF32 = new Float32Array(40); // inv_curr_vp(16) + prev_vp(16) + params(4) + screen(4)
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invCurrVp = new Float32Array(16);
  const viewStates = new Map<
    string,
    { prevVp: Float32Array; hasPrevVp: boolean; historyVersion: number | undefined }
  >();
  let blendFactor = options.blendFactor ?? 0.85;
  const varianceGamma = options.varianceClipGamma ?? 1.25;
  const historyKey = `${prefix}.color-history`;
  const slotKeyForFrame = (frame: KernelStandardPipelineFrame): string =>
    frame.camera.viewHistoryKey !== undefined
      ? `${historyKey}:${frame.camera.viewHistoryKey}`
      : historyKey;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'before-post',
    after: ['kernel.gtao'],
    before: [
      'kernel.auto-exposure.half',
      'kernel.auto-exposure',
      'kernel.outline',
      'kernel.camera-post-effects',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const sourceDepth = targets.extras?.['opaque-depth'] ?? targets.sceneDepth;
      if (sourceDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const sceneVelTex = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
      const sceneCovTex = targets.extras?.[SCENE_COVERAGE_EXTRA_KEY];

      if (sceneVelTex !== undefined && sceneVelocityProvider !== undefined) {
        const velRes = ensureVelocityTaaResources();
        if (velRes !== undefined) {
          const ensureVelSlots = (frame: KernelStandardPipelineFrame) => {
            const baseKey = slotKeyForFrame(frame);
            let state = viewStates.get(baseKey);
            if (state === undefined) {
              state = {
                prevVp: new Float32Array(16),
                hasPrevVp: false,
                historyVersion: frame.camera.historyVersion,
              };
              viewStates.set(baseKey, state);
            } else if (
              frame.camera.historyVersion !== undefined &&
              state.historyVersion !== frame.camera.historyVersion
            ) {
              state.historyVersion = frame.camera.historyVersion;
              state.hasPrevVp = false;
              historyPool.invalidate(`${baseKey}:c`);
              historyPool.invalidate(`${baseKey}:t`);
              historyPool.invalidate(`${baseKey}:s`);
              historyPool.invalidate(`${baseKey}:f`);
            }
            const c = historyPool.acquire(`${baseKey}:c`, {
              width: frame.width,
              height: frame.height,
              format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
            });
            const t = historyPool.acquire(`${baseKey}:t`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_RGBA16_FLOAT,
              exactLabel: 'standard-scene-temporal',
            });
            const s = historyPool.acquire(`${baseKey}:s`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_R16_FLOAT,
            });
            const f = historyPool.acquire(`${baseKey}:f`, {
              width: frame.width,
              height: frame.height,
              format: TEXTURE_FORMAT_RGBA16_FLOAT,
            });
            if (!c.ok || !t.ok || !s.ok || !f.ok) return undefined;
            return { c: c.value, t: t.value, s: s.value, f: f.value };
          };
          const histCRead = builder.importTexture(
            `${prefix}.vel.c-read`,
            { format: hdrFormat },
            (fr) => ensureVelSlots(fr)?.c.read ?? (0 as never),
          );
          const histCWrite = builder.importTexture(
            `${prefix}.vel.c-write`,
            { format: hdrFormat },
            (fr) => ensureVelSlots(fr)?.c.write ?? (0 as never),
          );
          const histTRead = builder.importTexture(
            `${prefix}.vel.t-read`,
            { format: 'rgba16float' },
            (fr) => ensureVelSlots(fr)?.t.read ?? (0 as never),
          );
          const histTWrite = builder.importTexture(
            `${prefix}.vel.t-write`,
            { format: 'rgba16float' },
            (fr) => ensureVelSlots(fr)?.t.write ?? (0 as never),
          );
          const histSRead = builder.importTexture(
            `${prefix}.vel.s-read`,
            { format: 'r16float' },
            (fr) => ensureVelSlots(fr)?.s.read ?? (0 as never),
          );
          const histSWrite = builder.importTexture(
            `${prefix}.vel.s-write`,
            { format: 'r16float' },
            (fr) => ensureVelSlots(fr)?.s.write ?? (0 as never),
          );
          const histFRead = builder.importTexture(
            `${prefix}.vel.f-read`,
            { format: 'rgba16float' },
            (fr) => ensureVelSlots(fr)?.f.read ?? (0 as never),
          );
          const histFWrite = builder.importTexture(
            `${prefix}.vel.f-write`,
            { format: 'rgba16float' },
            (fr) => ensureVelSlots(fr)?.f.write ?? (0 as never),
          );
          if (
            !histCRead.ok ||
            !histCWrite.ok ||
            !histTRead.ok ||
            !histTWrite.ok ||
            !histSRead.ok ||
            !histSWrite.ok ||
            !histFRead.ok ||
            !histFWrite.ok
          ) {
            return ok(undefined);
          }
          let velBgId = 0;
          const velPassRes = builder.addRasterPass('taa-resolve', {
            reads: [
              srcColor,
              histCRead.value,
              histTRead.value,
              histSRead.value,
              histFRead.value,
              sceneVelTex,
              depthView,
              ...(sceneCovTex !== undefined ? [sceneCovTex] : []),
            ],
            colorAttachments: [
              {
                target: histCWrite.value,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 1],
              },
              {
                target: histTWrite.value,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, -1, 1],
              },
              {
                target: histSWrite.value,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
              {
                target: histFWrite.value,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
            ],
            prepare: (frame, res) => {
              const slots = ensureVelSlots(frame);
              const velSource = sceneVelocityProvider?.();
              if (slots === undefined || velSource === undefined) return;
              const jNdc = frame.camera.jitterNdc;
              const jUvX = jNdc !== undefined ? jNdc[0] * 0.5 : 0;
              const jUvY = jNdc !== undefined ? -jNdc[1] * 0.5 : 0;
              const skipTemporal = frame.camera.skipTemporal === true;
              const valid =
                !skipTemporal &&
                slots.c.historyValid === true &&
                velSource.isHistoryValid() &&
                frame.camera.hasLodTransition !== true
                  ? 1
                  : 0;
              velParamsU32.fill(0);
              velParamsF32[0] = jUvX;
              velParamsF32[1] = jUvY;
              velParamsU32[2] = valid;
              velParamsU32[3] = skipTemporal ? temporalFrameIndex : temporalFrameIndex++;
              velParamsU32[4] = 0; // hasSecondaryReactivity
              velParamsU32[5] = sceneCovTex !== undefined ? 1 : 0; // hasOutputTemporal
              velParamsU32[6] = 0; // hasSecondaryRows
              velParamsU32[7] = 1; // flickerEnabled
              const dt = frame.deltaSeconds ?? 1 / 60;
              const refreshToCap = dt > 0 ? dt * 60 : 1;
              const flickerPeriod = 2 / Math.max(refreshToCap, 1);
              velParamsF32[8] = 1 - (1 - 0.05) ** flickerPeriod;
              velParamsF32[9] = 1 / Math.max(1e-3, refreshToCap * 10 * (frame.width / 1920));
              const paramsSlice = res.writeUniform(velParamsBytes);
              const viewSlice = res.writeUniform(velSource.getVelocityViewBytes());
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, srcColor);
              res.bindTexture(b, 2, histCRead.value);
              b.bindSampler(3, linearSampler);
              res.bindTexture(b, 4, histTRead.value);
              b.bindSampler(5, nearestSampler);
              res.bindTexture(b, 6, sceneVelTex);
              b.bindUniformSlice(8, paramsSlice.offset, paramsSlice.length);
              res.bindTexture(b, 9, histSRead.value);
              b.bindTexture(10, velRes.black);
              if (sceneCovTex !== undefined) res.bindTexture(b, 11, sceneCovTex);
              else b.bindTexture(11, velRes.black);
              b.bindTexture(12, velRes.black);
              res.bindTexture(b, 13, histFRead.value);
              res.bindTexture(b, 14, depthView);
              b.bindUniformSlice(15, viewSlice.offset, viewSlice.length);
              velBgId = b.finish();
            },
            encode: (pass) => {
              if (velBgId === 0) return;
              pass.drawFullscreen(velRes.shader, velBgId as BindingSetId);
              if (ownsPool) historyPool.advanceFrame();
            },
          });
          if (!velPassRes.ok) return velPassRes;
          targets.setCurrentColor?.(histCWrite.value);
          targets.setExtra?.('taaTemporal', histTWrite.value);
          return ok(undefined);
        }
      }

      let activeSlot: TemporalHistorySlot | undefined;
      const ensureSlot = (frame: KernelStandardPipelineFrame): TemporalHistorySlot | undefined => {
        const key = slotKeyForFrame(frame);
        let state = viewStates.get(key);
        if (state === undefined) {
          state = {
            prevVp: new Float32Array(16),
            hasPrevVp: false,
            historyVersion: frame.camera.historyVersion,
          };
          viewStates.set(key, state);
        } else if (
          frame.camera.historyVersion !== undefined &&
          state.historyVersion !== frame.camera.historyVersion
        ) {
          state.historyVersion = frame.camera.historyVersion;
          state.hasPrevVp = false;
          historyPool.invalidate(key);
        }
        const res = historyPool.acquire(key, {
          width: frame.width,
          height: frame.height,
          format: hdrFormat === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : hdrFormat,
        });
        activeSlot = res.ok ? res.value : undefined;
        return activeSlot;
      };

      const histReadRes = builder.importTexture(
        `${prefix}.hist-read`,
        { format: hdrFormat },
        (frame) => ensureSlot(frame)?.read ?? (0 as never),
      );
      if (!histReadRes.ok) return histReadRes;
      const histWriteRes = builder.importTexture(
        `${prefix}.hist-write`,
        { format: hdrFormat },
        (frame) => ensureSlot(frame)?.write ?? (0 as never),
      );
      if (!histWriteRes.ok) return histWriteRes;

      const histRead: KernelGraphTextureHandle = histReadRes.value;
      const histWrite: KernelGraphTextureHandle = histWriteRes.value;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${prefix}.resolve`, {
        reads: [srcColor, histRead, depthView],
        colorAttachments: [
          { target: histWrite, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const slot = ensureSlot(frame);
          const vState = viewStates.get(slotKeyForFrame(frame));
          if (vState === undefined) return;
          const currVp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
          kernelMat4Invert(currVp, invCurrVp);
          uboF32.set(invCurrVp, 0);
          uboF32.set(vState.hasPrevVp ? vState.prevVp : currVp, 16);
          const skipTemporal = frame.camera.skipTemporal === true;
          const valid =
            !skipTemporal &&
            slot?.historyValid === true &&
            vState.hasPrevVp &&
            frame.camera.hasLodTransition !== true
              ? 1.0
              : 0.0;
          let stationary = vState.hasPrevVp ? 1.0 : 0.0;
          if (stationary > 0.5) {
            for (let i = 0; i < 16; i++) {
              if (Math.abs((vState.prevVp[i] ?? 0) - (currVp[i] ?? 0)) > 1e-6) {
                stationary = 0.0;
                break;
              }
            }
          }
          uboF32[32] = blendFactor;
          uboF32[33] = varianceGamma;
          uboF32[34] = valid;
          uboF32[35] = stationary;
          uboF32[36] = frame.width > 0 ? 1 / frame.width : 0;
          uboF32[37] = frame.height > 0 ? 1 / frame.height : 0;
          uboF32[38] = 0;
          uboF32[39] = 0;
          vState.prevVp.set(currVp, 0);
          vState.hasPrevVp = true;
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, histRead);
          res.bindTexture(b, 3, depthView);
          b.bindSampler(4, linearSampler);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          if (bgId === 0) return;
          const isMsaa = frame.sampleCount === 4;
          pass.drawFullscreen(isMsaa ? resolveMsaaShader : resolveShader, bgId as BindingSetId);
          if (ownsPool) {
            historyPool.advanceFrame();
          }
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(histWrite);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    resetHistory() {
      for (const [k, st] of viewStates) {
        st.hasPrevVp = false;
        historyPool.invalidate(k);
        historyPool.invalidate(`${k}:c`);
        historyPool.invalidate(`${k}:t`);
        historyPool.invalidate(`${k}:s`);
        historyPool.invalidate(`${k}:f`);
      }
      historyPool.invalidate(historyKey);
      temporalFrameIndex = 0;
    },
    setBlendFactor(alpha) {
      blendFactor = Math.max(0, Math.min(0.96, alpha));
    },
    setSceneVelocityProvider(provider) {
      sceneVelocityProvider = provider;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (velocityTaaShader !== undefined) assets.destroyShaderProgram(velocityTaaShader);
      if (dummyBlackTex !== undefined) assets.destroyTexture(dummyBlackTex);
      assets.destroySampler(linearSampler);
      assets.destroySampler(nearestSampler);
      if (ownsPool) historyPool.dispose();
    },
  });
}
