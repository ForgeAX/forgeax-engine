// GPU Histogram Auto-Exposure KernelRenderFeature (Legacy 256-bin + UE 5 Eye Adaptation 64-bin).
// Mirrors `packages/shader/src/auto-exposure-common.wgsl` and `auto-exposure-meter.wgsl` identically
// so `@forgeax/engine-render-kernel` achieves bit-aligned eye adaptation against Direct-RHI.

import type { KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardAutoExposureMode, KernelStandardPipelineFrame } from '../types.js';

const GPU_BUFFER_COPY_SRC = 0x04;
const GPU_BUFFER_COPY_DST = 0x08;
const GPU_BUFFER_STORAGE = 0x80;

const AUTO_EXPOSURE_COMMON_WGSL = /* wgsl */ `
struct AutoExposureParameters {
  compensationEv: f32,
  rangeMinEv: f32,
  rangeMaxEv: f32,
  upRate: f32,
  downRate: f32,
  deltaTime: f32,
  fallback: f32,
  generation: f32,
  adaptation: vec4<f32>,
};

fn finite_f32(value: f32) -> bool {
  return value == value && abs(value) <= 3.402823e+37;
}

fn legacyExposureSampleWeight(
  block: vec2<u32>,
  center: vec2<f32>,
  inverseExtentSquared: vec2<f32>,
) -> u32 {
  let delta = vec2<f32>(block) - center;
  let distanceSquared =
    delta.x * delta.x * inverseExtentSquared.x +
    delta.y * delta.y * inverseExtentSquared.y;
  if (distanceSquared <= 0.25) { return 3u; }
  if (distanceSquared <= 0.75) { return 2u; }
  return 1u;
}

fn classifyExposureSample(sample: vec3<f32>) -> vec2<u32> {
  if (!finite_f32(sample.r) || !finite_f32(sample.g) || !finite_f32(sample.b)) { return vec2<u32>(0u); }
  let luminance = dot(sample, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (!finite_f32(luminance) || luminance <= 0.0) { return vec2<u32>(0u); }
  let bin = min(u32(clamp(log2(luminance) + 12.0, 0.0, 23.999) * (256.0 / 24.0)), 255u);
  return vec2<u32>(bin, 1u);
}

const UE_HISTOGRAM_SIZE = 64u;
const UE_HISTOGRAM_MIN_LOG = -10.0;
const UE_HISTOGRAM_MAX_LOG = 20.0;
const UE_SAMPLE_BIT = 0x80000000u;

fn exposureSampleScale(grid: vec2<u32>) -> u32 {
  return min(524288u, 0xffffffffu / 4u / max(grid.x, 1u) / max(grid.y, 1u));
}

fn classifyUeExposureColor(color: vec3<f32>, scale: u32) -> u32 {
  let luminance = dot(color, vec3<f32>(1.0 / 3.0));
  if (!finite_f32(luminance) || luminance <= exp2(UE_HISTOGRAM_MIN_LOG)) { return 0u; }
  let range = UE_HISTOGRAM_MAX_LOG - UE_HISTOGRAM_MIN_LOG;
  let position = clamp((log2(luminance) - UE_HISTOGRAM_MIN_LOG) / range, 0.0, 1.0) * f32(UE_HISTOGRAM_SIZE - 1u);
  let low = u32(position);
  let highWeight = u32(fract(position) * f32(scale));
  return UE_SAMPLE_BIT | (highWeight << 8u) | low;
}

fn classifyUeExposureQuad(source: texture_2d<f32>, origin: vec2<u32>, scale: u32) -> u32 {
  let pixel = vec2<i32>(origin);
  let filtered = (
    textureLoad(source, pixel, 0).rgb +
    textureLoad(source, pixel + vec2<i32>(1, 0), 0).rgb +
    textureLoad(source, pixel + vec2<i32>(0, 1), 0).rgb +
    textureLoad(source, pixel + vec2<i32>(1, 1), 0).rgb
  ) * 0.25;
  return classifyUeExposureColor(filtered, scale);
}

fn classifyExposureBlock(
  source: texture_2d<f32>,
  parameters: AutoExposureParameters,
  block: vec2<u32>,
  dimensions: vec2<u32>,
  scale: u32,
) -> vec4<u32> {
  if (parameters.adaptation.x == 1.0) {
    if (any(block >= dimensions / vec2<u32>(4u))) { return vec4<u32>(0u); }
    let origin = block * 4u;
    return vec4<u32>(
      classifyUeExposureQuad(source, origin, scale),
      classifyUeExposureQuad(source, origin + vec2<u32>(2u, 0u), scale),
      classifyUeExposureQuad(source, origin + vec2<u32>(0u, 2u), scale),
      classifyUeExposureQuad(source, origin + vec2<u32>(2u, 2u), scale),
    );
  }
  let pixel = min(block * 4u + vec2<u32>(2u), dimensions - vec2<u32>(1u));
  let value = classifyExposureSample(textureLoad(source, vec2<i32>(pixel), 0).rgb);
  let grid = (dimensions + vec2<u32>(3u)) / vec2<u32>(4u);
  let center = (vec2<f32>(grid) - vec2<f32>(1.0)) * 0.5;
  let extent = 1.0 / max(center, vec2<f32>(1.0));
  let weight = value.y * legacyExposureSampleWeight(block, center, extent * extent);
  return vec4<u32>((weight << 8u) | value.x, 0u, 0u, 0u);
}

fn exposureBinWeights(record: u32, scale: u32) -> vec3<u32> {
  let bin = record & 255u;
  let weight = (record & ~UE_SAMPLE_BIT) >> 8u;
  if ((record & UE_SAMPLE_BIT) == 0u) { return vec3<u32>(bin, weight, 0u); }
  return vec3<u32>(bin, select(scale - weight, 0u, bin == 0u), weight);
}

fn ueAdaptExposure(current: f32, targetGain: f32, parameters: AutoExposureParameters) -> f32 {
  let currentEv = -log2(current);
  let targetEv = -log2(targetGain);
  let difference = targetEv - currentEv;
  let distance = abs(difference);
  let rate = select(parameters.downRate, parameters.upRate, difference > 0.0);
  let dt = parameters.deltaTime;
  if (rate <= 0.0 || dt <= 0.0 || distance == 0.0) { return current; }
  let transition = 1.5;
  if (distance > transition) {
    let step = min(distance, dt * rate);
    return exp2(-(currentEv + sign(difference) * step));
  }
  let referenceStep = 1.0 / 60.0;
  let referenceFraction = 1.0 - exp2(-referenceStep * rate);
  let frameFraction = 1.0 - exp2(-dt * rate);
  let fractionRatio = select(dt / referenceStep, frameFraction / referenceFraction, referenceFraction > 0.0);
  let blend = min(1.0, fractionRatio * (referenceStep * rate / transition));
  return exp2(-mix(currentEv, targetEv, blend));
}

fn adaptExposureHistogram(
  counts: array<u32, 256>,
  sampleTotal: u32,
  previous: vec4<f32>,
  parameters: AutoExposureParameters,
) -> vec4<f32> {
  let validParameters =
    finite_f32(parameters.compensationEv) &&
    finite_f32(parameters.rangeMinEv) &&
    finite_f32(parameters.rangeMaxEv) &&
    parameters.rangeMinEv <= parameters.rangeMaxEv &&
    finite_f32(parameters.upRate) &&
    finite_f32(parameters.downRate) &&
    finite_f32(parameters.deltaTime) &&
    parameters.deltaTime >= 0.0 &&
    finite_f32(parameters.fallback) &&
    parameters.fallback > 0.0 &&
    finite_f32(parameters.generation);
  let safeFallback = select(1.0, parameters.fallback, finite_f32(parameters.fallback) && parameters.fallback > 0.0);
  let safeGeneration = select(0.0, parameters.generation, finite_f32(parameters.generation));
  let ue = parameters.adaptation.x == 1.0;
  let total = f32(sampleTotal);
  let legacyLowRank = min(sampleTotal, u32(total * 0.05));
  let legacyHighRank = min(sampleTotal, max(legacyLowRank + 1u, u32(ceil(total * 0.95))));
  let lowRank = select(f32(legacyLowRank), total * 0.10, ue);
  let highRank = select(f32(legacyHighRank), total * 0.90, ue);
  var cumulative = 0u;
  var clippedWeightedLog = 0.0;
  var clippedTotal = 0.0;
  let bins = select(256u, UE_HISTOGRAM_SIZE, ue);
  for (var index = 0u; index < bins; index += 1u) {
    let count = counts[index];
    let begin = cumulative;
    cumulative += count;
    let keptBegin = max(f32(begin), lowRank);
    let keptEnd = min(f32(cumulative), highRank);
    if (keptEnd > keptBegin) {
      let kept = keptEnd - keptBegin;
      clippedTotal += kept;
      let legacyLog = -12.0 + (f32(index) + 0.5) * (24.0 / 256.0);
      let ueLog = mix(UE_HISTOGRAM_MIN_LOG, UE_HISTOGRAM_MAX_LOG, f32(index) / f32(UE_HISTOGRAM_SIZE - 1u));
      clippedWeightedLog += kept * select(legacyLog, ueLog, ue);
    }
  }
  let averageLog = select(0.0, clippedWeightedLog / clippedTotal, clippedTotal > 0.0);
  let measuredExposure = exp2(-averageLog) * 0.18;
  let gainEv = log2(max(measuredExposure, 1e-6));
  let legacyTarget = exp2(clamp(gainEv + parameters.compensationEv, parameters.rangeMinEv, parameters.rangeMaxEv));
  let ueGainEv = clamp(log2(0.18) - averageLog, parameters.rangeMinEv, parameters.rangeMaxEv);
  let ueTarget = min(10000.0, exp2(ueGainEv)) * exp2(parameters.compensationEv);
  let targetExposure = select(
    safeFallback,
    select(legacyTarget, ueTarget, ue),
    validParameters && clippedTotal > 0.0 && finite_f32(measuredExposure),
  );
  let hasPrevious =
    validParameters &&
    previous.y > 0.5 &&
    previous.z == safeGeneration &&
    previous.w == safeFallback &&
    finite_f32(previous.x) &&
    previous.x > 0.0;
  let current = select(safeFallback, previous.x, hasPrevious);
  if (ue) {
    let hasTarget = validParameters && clippedTotal > 0.0 && finite_f32(targetExposure) && targetExposure > 0.0;
    if (!hasTarget) {
      return vec4<f32>(current, select(0.0, 1.0, hasPrevious), safeGeneration, safeFallback);
    }
    if (!hasPrevious) {
      return vec4<f32>(targetExposure, 1.0, safeGeneration, safeFallback);
    }
    let adapted = ueAdaptExposure(current, targetExposure, parameters);
    let exposure = select(current, adapted, finite_f32(adapted) && adapted > 0.0);
    return vec4<f32>(exposure, 1.0, safeGeneration, safeFallback);
  }
  let rate = select(parameters.downRate, parameters.upRate, targetExposure > current);
  let safeRate = select(0.0, rate, finite_f32(rate) && rate >= 0.0);
  let dt = select(0.0, parameters.deltaTime, finite_f32(parameters.deltaTime) && parameters.deltaTime >= 0.0);
  let amount = 1.0 - exp(-safeRate * dt);
  let adapted = select(
    current,
    current + (targetExposure - current) * amount,
    validParameters && finite_f32(targetExposure) && finite_f32(current) && dt > 0.0 && safeRate > 0.0,
  );
  let exposure = select(safeFallback, adapted, finite_f32(adapted) && adapted > 0.0);
  return vec4<f32>(exposure, 1.0, safeGeneration, safeFallback);
}
`;

const WGSL_AUTO_EXPOSURE_CLEAR = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> histogram: array<atomic<u32>>;
@compute @workgroup_size(256, 1, 1)
fn cs_main(@builtin(local_invocation_index) localIndex: u32) {
  atomicStore(&histogram[localIndex], 0u);
}
`;

const WGSL_AUTO_EXPOSURE_HISTOGRAM = /* wgsl */ `
${AUTO_EXPOSURE_COMMON_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> histogram: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> parameters: AutoExposureParameters;
var<workgroup> localHistogram: array<atomic<u32>, 256>;

@compute @workgroup_size(256, 1, 1)
fn cs_main(
  @builtin(local_invocation_index) localIndex: u32,
  @builtin(workgroup_id) workgroupId: vec3<u32>,
  @builtin(num_workgroups) numWorkgroups: vec3<u32>,
) {
  let dimensions = textureDimensions(source);
  let sampleGrid = (dimensions.xy + vec2<u32>(3u)) / vec2<u32>(4u);
  let scale = exposureSampleScale(sampleGrid);
  atomicStore(&localHistogram[localIndex], 0u);
  workgroupBarrier();
  let localGrid = vec2<u32>(localIndex % 16u, localIndex / 16u);
  let blockStart = workgroupId.xy * vec2<u32>(16u) + localGrid;
  let blockStride = numWorkgroups.xy * vec2<u32>(16u);
  for (var blockY = blockStart.y; blockY < sampleGrid.y; blockY += blockStride.y) {
    for (var blockX = blockStart.x; blockX < sampleGrid.x; blockX += blockStride.x) {
      let classified = classifyExposureBlock(source, parameters, vec2<u32>(blockX, blockY), dimensions, scale);
      for (var lane = 0u; lane < 4u; lane += 1u) {
        let value = exposureBinWeights(classified[lane], scale);
        if (value.y > 0u) { atomicAdd(&localHistogram[value.x], value.y); }
        if (value.z > 0u) { atomicAdd(&localHistogram[value.x + 1u], value.z); }
      }
    }
  }
  workgroupBarrier();
  let localCount = atomicLoad(&localHistogram[localIndex]);
  if (localCount > 0u) {
    atomicAdd(&histogram[localIndex], localCount);
  }
}
`;

const WGSL_AUTO_EXPOSURE_ADAPT = /* wgsl */ `
${AUTO_EXPOSURE_COMMON_WGSL}
@group(0) @binding(0) var<storage, read_write> histogram: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> state: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> candidate: array<vec4<f32>>;
@group(0) @binding(3) var<uniform> parameters: AutoExposureParameters;
var<workgroup> totals: array<u32, 64>;
var<workgroup> sampleTotal: u32;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(local_invocation_index) localIndex: u32) {
  var total = 0u;
  for (var index = localIndex; index < 256u; index += 64u) {
    total += atomicLoad(&histogram[index]);
  }
  totals[localIndex] = total;
  workgroupBarrier();
  if (localIndex == 0u) {
    var reducedTotal = 0u;
    for (var lane = 0u; lane < 64u; lane += 1u) {
      reducedTotal += totals[lane];
    }
    sampleTotal = reducedTotal;
  }
  workgroupBarrier();
  if (localIndex == 0u) {
    var counts: array<u32, 256>;
    for (var index = 0u; index < 256u; index += 1u) {
      counts[index] = atomicLoad(&histogram[index]);
    }
    candidate[0] = adaptExposureHistogram(counts, sampleTotal, state[0], parameters);
  }
}
`;

const WGSL_AUTO_EXPOSURE_APPLY = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> exposure_state: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> u_apply: vec4<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_hdr, 0));
  let p = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let c = textureLoad(t_hdr, p, 0);
  let gain = select(u_apply.y, max(exposure_state[0].x, 0.0), u_apply.x > 0.5);
  return vec4<f32>(c.rgb * gain, c.a);
}
`;

export interface AutoExposureKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly mode?: KernelStandardAutoExposureMode | undefined;
  readonly compensationEv?: number | undefined;
  readonly rangeEv?: readonly [number, number] | undefined;
  readonly rates?: readonly [number, number] | undefined;
  readonly fallback?: number | undefined;
}

export interface AutoExposureInspection {
  readonly mode: KernelStandardAutoExposureMode;
  readonly actualState: 'manual' | 'preparing' | 'gpu-resident';
  readonly compensationEv: number;
  readonly rangeEv: readonly [number, number];
  readonly rates: readonly [number, number];
  readonly historyGeneration: number;
}

export interface AutoExposureKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setParams(params: {
    readonly mode?: KernelStandardAutoExposureMode | undefined;
    readonly compensationEv?: number | undefined;
    readonly rangeEv?: readonly [number, number] | undefined;
    readonly rates?: readonly [number, number] | undefined;
    readonly fallback?: number | undefined;
  }): void;
  resetHistory(): void;
  /** Returns the GPU storage buffer (`array<vec4<f32>>`, `.x = adaptedExposure`, `.y = validFlag`) holding the previous frame's finalized eye adaptation state. */
  getReadStateBuffer(): BufferId;
  inspect(): AutoExposureInspection;
  dispose(): void;
}

export function createAutoExposureKernelFeature(
  assets: KernelOwnedAssetApi,
  options: AutoExposureKernelFeatureOptions = {},
): Result<AutoExposureKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.auto-exposure';
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-post';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';

  const clearRes = assets.registerShaderProgram({
    code: WGSL_AUTO_EXPOSURE_CLEAR,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.clear`,
  });
  if (!clearRes.ok) return clearRes;

  const histRes = assets.registerShaderProgram({
    code: WGSL_AUTO_EXPOSURE_HISTOGRAM,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.histogram`,
  });
  if (!histRes.ok) {
    assets.destroyShaderProgram(clearRes.value);
    return histRes;
  }

  const adaptRes = assets.registerShaderProgram({
    code: WGSL_AUTO_EXPOSURE_ADAPT,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.adapt`,
  });
  if (!adaptRes.ok) {
    assets.destroyShaderProgram(clearRes.value);
    assets.destroyShaderProgram(histRes.value);
    return adaptRes;
  }

  const applyRes = assets.registerShaderProgram({
    code: WGSL_AUTO_EXPOSURE_APPLY,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.apply`,
  });
  if (!applyRes.ok) {
    assets.destroyShaderProgram(clearRes.value);
    assets.destroyShaderProgram(histRes.value);
    assets.destroyShaderProgram(adaptRes.value);
    return applyRes;
  }

  const bufUsage = GPU_BUFFER_STORAGE | GPU_BUFFER_COPY_DST | GPU_BUFFER_COPY_SRC;
  const histBufRes = assets.createBuffer(
    { size: 256 * 4, usage: bufUsage, label: `${name}.histogram` },
    new Uint8Array(256 * 4),
  );
  if (!histBufRes.ok) return histBufRes;
  const stateARes = assets.createBuffer(
    { size: 32, usage: bufUsage, label: `${name}.state-a` },
    new Uint8Array(32),
  );
  if (!stateARes.ok) {
    assets.destroyBuffer(histBufRes.value);
    return stateARes;
  }
  const stateBRes = assets.createBuffer(
    { size: 32, usage: bufUsage, label: `${name}.state-b` },
    new Uint8Array(32),
  );
  if (!stateBRes.ok) {
    assets.destroyBuffer(histBufRes.value);
    assets.destroyBuffer(stateARes.value);
    return stateBRes;
  }

  const clearShader: ShaderProgramId = clearRes.value;
  const histShader: ShaderProgramId = histRes.value;
  const adaptShader: ShaderProgramId = adaptRes.value;
  const applyShader: ShaderProgramId = applyRes.value;
  const histBuf: BufferId = histBufRes.value;
  const stateBufs: readonly [BufferId, BufferId] = [stateARes.value, stateBRes.value];

  const cfg = {
    mode: options.mode as KernelStandardAutoExposureMode | undefined,
    compensationEv: options.compensationEv,
    rangeEv: options.rangeEv,
    rates: options.rates,
    fallback: options.fallback,
  };
  let parity: 0 | 1 = 0;
  let generation = 1;
  let lastViewKey = '';
  let hasCommitted = false;
  let lastMode: KernelStandardAutoExposureMode = options.mode ?? 'manual';
  let lastCompEv = options.compensationEv ?? 0;
  let lastRangeEv: readonly [number, number] = options.rangeEv ?? [-8, 8];
  let lastRates: readonly [number, number] = options.rates ?? [3, 1];

  const meterF32 = new Float32Array(12);
  const meterBytes = new Uint8Array(meterF32.buffer);
  const applyF32 = new Float32Array(4);
  const applyBytes = new Uint8Array(applyF32.buffer);

  function resolveAutoConfig(frame: KernelStandardPipelineFrame): {
    readonly mode: KernelStandardAutoExposureMode;
    readonly compEv: number;
    readonly rangeMin: number;
    readonly rangeMax: number;
    readonly upRate: number;
    readonly downRate: number;
    readonly fallback: number;
  } {
    const camAe = frame.camera.autoExposure;
    const mode: KernelStandardAutoExposureMode = cfg.mode ?? camAe?.mode ?? 'manual';
    const compEv = cfg.compensationEv ?? camAe?.compensationEv ?? 0;
    const range = cfg.rangeEv ?? camAe?.rangeEv ?? [-8, 8];
    const rates = cfg.rates ?? camAe?.rates ?? [3, 1];
    const fallback = Math.max(1e-4, cfg.fallback ?? camAe?.fallback ?? 1.0);
    return {
      mode,
      compEv,
      rangeMin: range[0],
      rangeMax: range[1],
      upRate: rates[0],
      downRate: rates[1],
      fallback,
    };
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture(`${name}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      const histBufHandleRes = builder.importBuffer(`${name}.hist-buf`, () => histBuf);
      if (!histBufHandleRes.ok) return histBufHandleRes;
      const stateReadHandleRes = builder.importBuffer(
        `${name}.state-read`,
        () => stateBufs[parity],
      );
      if (!stateReadHandleRes.ok) return stateReadHandleRes;
      const stateWriteHandleRes = builder.importBuffer(
        `${name}.state-write`,
        () => stateBufs[parity === 0 ? 1 : 0],
      );
      if (!stateWriteHandleRes.ok) return stateWriteHandleRes;
      const histBufHandle = histBufHandleRes.value;
      const stateReadHandle = stateReadHandleRes.value;
      const stateWriteHandle = stateWriteHandleRes.value;

      let clearBg: BindingSetId | 0 = 0;
      let histBg: BindingSetId | 0 = 0;
      let adaptBg: BindingSetId | 0 = 0;
      let applyBg: BindingSetId | 0 = 0;
      let isAutoThisFrame = false;

      const clearPass = builder.addComputePass(`${name}.clear`, {
        bufferWrites: [histBufHandle],
        prepare(frame, res) {
          const resolved = resolveAutoConfig(frame);
          lastMode = resolved.mode;
          lastCompEv = resolved.compEv;
          lastRangeEv = [resolved.rangeMin, resolved.rangeMax];
          lastRates = [resolved.upRate, resolved.downRate];
          isAutoThisFrame = resolved.mode !== 'manual';
          if (!isAutoThisFrame) {
            clearBg = 0;
            histBg = 0;
            adaptBg = 0;
            return;
          }
          const isUe = resolved.mode === 'ue-eye-adaptation';
          const viewKey = `${frame.width}x${frame.height}:${resolved.fallback}:${isUe ? 1 : 0}`;
          if (viewKey !== lastViewKey) {
            lastViewKey = viewKey;
            generation += 1;
          }
          meterF32[0] = resolved.compEv;
          meterF32[1] = resolved.rangeMin;
          meterF32[2] = resolved.rangeMax;
          meterF32[3] = resolved.upRate;
          meterF32[4] = resolved.downRate;
          meterF32[5] = Math.max(0, frame.deltaSeconds ?? 1 / 60);
          meterF32[6] = resolved.fallback;
          meterF32[7] = generation;
          meterF32[8] = isUe ? 1 : 0;
          meterF32[9] = 0;
          meterF32[10] = 0;
          meterF32[11] = 0;
          const uSlice = res.writeUniform(meterBytes);

          const readState = stateBufs[parity];
          const writeState = stateBufs[parity === 0 ? 1 : 0];

          clearBg = res.beginBindingSet().bindBuffer(0, histBuf).finish();
          const hb = res.beginBindingSet();
          res.bindTexture(hb, 0, srcColor);
          hb.bindBuffer(1, histBuf);
          hb.bindUniformSlice(2, uSlice.offset, uSlice.length);
          histBg = hb.finish();

          adaptBg = res
            .beginBindingSet()
            .bindBuffer(0, histBuf)
            .bindBuffer(1, readState)
            .bindBuffer(2, writeState)
            .bindUniformSlice(3, uSlice.offset, uSlice.length)
            .finish();
        },
        encode(pass) {
          if (!isAutoThisFrame || clearBg === 0) return;
          pass.dispatch(clearShader, clearBg, 0, 0, 1, 1, 1);
        },
      });
      if (!clearPass.ok) return clearPass;

      const histPass = builder.addComputePass(`${name}.histogram`, {
        textureReads: [srcColor],
        bufferWrites: [histBufHandle],
        encode(pass) {
          if (!isAutoThisFrame || histBg === 0) return;
          pass.dispatch(histShader, histBg, 0, 0, 4, 8, 1);
        },
      });
      if (!histPass.ok) return histPass;

      const adaptPass = builder.addComputePass(`${name}.adapt`, {
        bufferReads: [histBufHandle, stateReadHandle],
        bufferWrites: [stateWriteHandle],
        encode(pass) {
          if (!isAutoThisFrame || adaptBg === 0) return;
          pass.dispatch(adaptShader, adaptBg, 0, 0, 1, 1, 1);
        },
      });
      if (!adaptPass.ok) return adaptPass;

      const applyPass = builder.addRasterPass(`${name}.apply`, {
        reads: [srcColor],
        bufferReads: [stateWriteHandle],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(_frame, res) {
          const writeState = stateBufs[parity === 0 ? 1 : 0];
          applyF32[0] = isAutoThisFrame ? 1 : 0;
          applyF32[1] = 1.0; // Manual mode uses camera.exposure in tonemap pass
          applyF32[2] = 0;
          applyF32[3] = 0;
          const uSlice = res.writeUniform(applyBytes);
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          b.bindBuffer(1, writeState);
          b.bindUniformSlice(2, uSlice.offset, uSlice.length);
          applyBg = b.finish();
          if (isAutoThisFrame) {
            parity = parity === 0 ? 1 : 0;
            hasCommitted = true;
          }
        },
        encode(pass) {
          if (applyBg !== 0) pass.drawFullscreen(applyShader, applyBg);
        },
      });
      if (!applyPass.ok) return applyPass;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    setParams(params): void {
      if (params.mode !== undefined) cfg.mode = params.mode;
      if (params.compensationEv !== undefined) cfg.compensationEv = params.compensationEv;
      if (params.rangeEv !== undefined) cfg.rangeEv = params.rangeEv;
      if (params.rates !== undefined) cfg.rates = params.rates;
      if (params.fallback !== undefined) cfg.fallback = params.fallback;
    },
    resetHistory(): void {
      generation += 1;
      hasCommitted = false;
    },
    getReadStateBuffer(): BufferId {
      return stateBufs[parity];
    },
    inspect(): AutoExposureInspection {
      return {
        mode: lastMode,
        actualState: lastMode === 'manual' ? 'manual' : hasCommitted ? 'gpu-resident' : 'preparing',
        compensationEv: lastCompEv,
        rangeEv: lastRangeEv,
        rates: lastRates,
        historyGeneration: generation,
      };
    },
    dispose(): void {
      assets.destroyShaderProgram(clearShader);
      assets.destroyShaderProgram(histShader);
      assets.destroyShaderProgram(adaptShader);
      assets.destroyShaderProgram(applyShader);
      assets.destroyBuffer(histBuf);
      assets.destroyBuffer(stateBufs[0]);
      assets.destroyBuffer(stateBufs[1]);
    },
  });
}
