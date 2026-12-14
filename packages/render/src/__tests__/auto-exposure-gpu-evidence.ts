import { AUTO_EXPOSURE_METER_WGSL } from '@forgeax/engine-shader';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { createShaderModule, rhi } from '../../../../scripts/test/webgpu-test-harness';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_STORAGE,
} from '../gpu-usage';
import type { Buffer, RhiDevice } from './test-rhi-types.fixture';

const AUTO_EXPOSURE_HISTOGRAM_BYTES = 1024;
const AUTO_EXPOSURE_STATE_BYTES = 32;
const AUTO_EXPOSURE_CANDIDATE_BYTES = 32;
const AUTO_EXPOSURE_PARAMETERS_BYTES = 48;
const AUTO_EXPOSURE_PRESET_V1 = Object.freeze({
  histogramBins: 256,
  middleGray: 0.18,
  logLuminanceMin: -12,
  logLuminanceMax: 12,
});

interface AutoExposureGpuResources {
  readonly histogram: Buffer;
  readonly state: Buffer;
  readonly candidate: Buffer;
  readonly parameters: Buffer;
  readonly device: RhiDevice;
  readonly generation: number;
}

function createAutoExposureGraphPlan(input: { readonly width: number; readonly height: number }) {
  return {
    width: input.width,
    height: input.height,
    physicalPass: 'auto-exposure-meter',
    physicalPassCount: 1,
    passes: [
      { name: 'auto-exposure-clear' },
      { name: 'auto-exposure-histogram' },
      { name: 'auto-exposure-adapt' },
    ],
    resources: [
      'auto-exposure-histogram',
      'auto-exposure-state',
      'auto-exposure-candidate',
      'auto-exposure-parameters',
    ],
    dispatch: { x: 4, y: 8, z: 1 },
    histogramBytes: AUTO_EXPOSURE_HISTOGRAM_BYTES,
    stateBytes: AUTO_EXPOSURE_STATE_BYTES,
  } as const;
}

function createAutoExposureGpuResources(
  device: RhiDevice,
  generation: number,
  _execution: 'compute',
) {
  const storageUsage =
    GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC | GPU_BUFFER_USAGE_COPY_DST;
  const histogram = device
    .createBuffer({
      label: 'auto-exposure-histogram',
      size: AUTO_EXPOSURE_HISTOGRAM_BYTES,
      usage: storageUsage,
    })
    .unwrap();
  const state = device
    .createBuffer({
      label: 'auto-exposure-state',
      size: AUTO_EXPOSURE_STATE_BYTES,
      usage: storageUsage,
    })
    .unwrap();
  const candidate = device
    .createBuffer({
      label: 'auto-exposure-candidate',
      size: AUTO_EXPOSURE_CANDIDATE_BYTES,
      usage: storageUsage,
    })
    .unwrap();
  const parameters = device
    .createBuffer({
      label: 'auto-exposure-parameters',
      size: AUTO_EXPOSURE_PARAMETERS_BYTES,
      usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
    })
    .unwrap();
  return {
    unwrap: (): AutoExposureGpuResources => ({
      histogram,
      state,
      candidate,
      parameters,
      device,
      generation,
    }),
  };
}

function writeAutoExposureParameters(
  resources: AutoExposureGpuResources,
  parameters: {
    readonly compensationEv: number;
    readonly rangeMinEv: number;
    readonly rangeMaxEv: number;
    readonly upRate: number;
    readonly downRate: number;
    readonly deltaTime: number;
    readonly fallback: number;
    readonly generation: number;
  },
) {
  const values = new Float32Array([
    parameters.compensationEv,
    parameters.rangeMinEv,
    parameters.rangeMaxEv,
    parameters.upRate,
    parameters.downRate,
    parameters.deltaTime,
    parameters.fallback,
    parameters.generation,
    0,
    0,
    0,
    0,
  ]);
  return resources.device.queue.writeBuffer(resources.parameters, 0, values);
}

function centerWeight(
  block: readonly [number, number],
  sampleGrid: readonly [number, number],
): number {
  const centerX = (sampleGrid[0] - 1) * 0.5;
  const centerY = (sampleGrid[1] - 1) * 0.5;
  const extentX = Math.max(centerX, 1);
  const extentY = Math.max(centerY, 1);
  const offsetX = (block[0] - centerX) / extentX;
  const offsetY = (block[1] - centerY) / extentY;
  const radial = Math.max(0, 1 - offsetX * offsetX - offsetY * offsetY);
  return 1 + Math.min(2, Math.floor(radial * 2 + 0.5));
}

function weightedLuminanceHistogram(
  pixels: readonly (readonly [number, number, number, number])[],
  sampleGrid: readonly [number, number],
  bins = AUTO_EXPOSURE_PRESET_V1.histogramBins,
): Uint32Array {
  const histogram = new Uint32Array(bins);
  const min = AUTO_EXPOSURE_PRESET_V1.logLuminanceMin;
  const max = AUTO_EXPOSURE_PRESET_V1.logLuminanceMax;
  const width = Math.max(1, Math.floor(sampleGrid[0]));
  const height = Math.max(1, Math.floor(sampleGrid[1]));
  for (let index = 0; index < Math.min(pixels.length, width * height); index += 1) {
    const pixel = pixels[index];
    if (pixel === undefined) continue;
    const luminance = 0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2];
    if (!Number.isFinite(luminance) || luminance <= 0) continue;
    const normalized = (Math.log2(luminance) - min) / (max - min);
    const bucket = Math.min(bins - 1, Math.max(0, Math.floor(normalized * bins)));
    const row = Math.floor(index / width);
    const column = index - row * width;
    const weight = centerWeight([column, row], [width, height]);
    const current = histogram[bucket];
    if (current !== undefined) histogram[bucket] = current + weight;
  }
  return histogram;
}

function autoExposureTarget(
  histogram: Uint32Array,
  compensationEv: number,
  rangeEv: readonly [number, number],
  fallback: number,
): number {
  const total = histogram.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return fallback;
  const lowRank = Math.min(total, Math.floor(total * 0.05));
  const highRank = Math.min(total, Math.max(lowRank + 1, Math.ceil(total * 0.95)));
  let cumulative = 0;
  let clippedTotal = 0;
  let clippedWeightedLog = 0;
  for (let index = 0; index < histogram.length; index += 1) {
    const count = histogram[index] ?? 0;
    const begin = cumulative;
    cumulative += count;
    const keptBegin = Math.max(begin, lowRank);
    const keptEnd = Math.min(cumulative, highRank);
    if (keptEnd > keptBegin) {
      const kept = keptEnd - keptBegin;
      clippedTotal += kept;
      clippedWeightedLog +=
        kept *
        (AUTO_EXPOSURE_PRESET_V1.logLuminanceMin +
          (index + 0.5) *
            ((AUTO_EXPOSURE_PRESET_V1.logLuminanceMax - AUTO_EXPOSURE_PRESET_V1.logLuminanceMin) /
              histogram.length));
    }
  }
  if (clippedTotal <= 0) return fallback;
  const averageLog = clippedWeightedLog / clippedTotal;
  const measuredExposure = 2 ** -averageLog * AUTO_EXPOSURE_PRESET_V1.middleGray;
  const targetEv = Math.min(
    rangeEv[1],
    Math.max(rangeEv[0], Math.log2(Math.max(measuredExposure, 1e-6)) + compensationEv),
  );
  return 2 ** targetEv;
}

function adaptExposure(
  current: number,
  target: number,
  deltaTime: number,
  upRate: number,
  downRate: number,
): number {
  if (deltaTime <= 0 || current === target) return current;
  const rate = target > current ? Math.max(0, upRate) : Math.max(0, downRate);
  if (rate === 0) return current;
  const amount = 1 - Math.exp(-rate * deltaTime);
  return current + (target - current) * amount;
}

const BUFFER_USAGE_MAP_READ = 0x0001;
const BUFFER_USAGE_COPY_DST = 0x0008;
const TEXTURE_USAGE_COPY_DST = 0x0002;
const TEXTURE_USAGE_TEXTURE_BINDING = 0x0004;

export const AUTO_EXPOSURE_GPU_FIXTURE_ID = 'auto-exposure-uniform-outlier-v1';
export const AUTO_EXPOSURE_GPU_RESOLUTION = Object.freeze({ width: 9, height: 9 });

const FIXTURE_EDGE_VALUE = 1;
const FIXTURE_CENTER_VALUE = 64 / 255;
const FIXTURE_BASE_VALUE = 32 / 255;

/** The nine 4x4-block samples used by the real readback equivalence gate. */
export const AUTO_EXPOSURE_GPU_SAMPLED_PIXELS = Object.freeze(
  Array.from({ length: 3 }, (_, row) =>
    Array.from({ length: 3 }, (_, column) => {
      const value =
        row === 0 && column === 0
          ? FIXTURE_EDGE_VALUE
          : row === 1 && column === 1
            ? FIXTURE_CENTER_VALUE
            : FIXTURE_BASE_VALUE;
      return [value, value, value, 1] as const;
    }),
  ).flat(),
);

export const AUTO_EXPOSURE_GPU_ORACLE_HISTOGRAM = Object.freeze([
  ...weightedLuminanceHistogram(AUTO_EXPOSURE_GPU_SAMPLED_PIXELS, [3, 3]),
]);

/** CPU oracle for the decoded first lane of the same-frame GPU candidate. */
export const AUTO_EXPOSURE_GPU_EXPECTED_CANDIDATE = adaptExposure(
  1,
  autoExposureTarget(new Uint32Array(AUTO_EXPOSURE_GPU_ORACLE_HISTOGRAM), 0, [-8, 8], 1),
  1 / 60,
  3,
  1,
);

export interface AutoExposureGpuEvidence {
  readonly fixtureId: typeof AUTO_EXPOSURE_GPU_FIXTURE_ID;
  readonly backend: RhiCaps['backendKind'] | 'unavailable';
  readonly runner: 'browser-vitest' | 'dawn-node';
  readonly resolution: typeof AUTO_EXPOSURE_GPU_RESOLUTION;
  readonly status: 'available' | 'unavailable' | 'missing-auto-exposure-graph';
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly graph: {
    readonly passes: readonly string[];
    readonly physicalPass: string;
    readonly physicalPassCount: number;
    readonly resources: readonly string[];
  };
  /** Raw state bytes prove the previous-state slot was initialized and advanced. */
  readonly stateReadback: readonly number[];
  /** Decoded candidate vector; the first lane is the same-frame exposure value. */
  readonly candidateValues: readonly number[];
  /** Raw 256-bin histogram readback used for CPU-oracle equivalence. */
  readonly histogramReadback: readonly number[];
  readonly readback: readonly number[];
}

function unavailable(runner: AutoExposureGpuEvidence['runner']): AutoExposureGpuEvidence {
  return {
    fixtureId: AUTO_EXPOSURE_GPU_FIXTURE_ID,
    backend: 'unavailable',
    runner,
    resolution: AUTO_EXPOSURE_GPU_RESOLUTION,
    status: 'unavailable',
    graph: { passes: [], physicalPass: '', physicalPassCount: 0, resources: [] },
    stateReadback: [],
    candidateValues: [],
    histogramReadback: [],
    readback: [],
  };
}

/**
 * Exercise the real adapter/device and a real GPU buffer copy before checking
 * the feature-specific graph. The same helper is used by Browser and Dawn so
 * backend identity and raw readback remain comparable.
 */
export async function runAutoExposureGpuEvidence(
  runner: AutoExposureGpuEvidence['runner'],
): Promise<AutoExposureGpuEvidence> {
  const adapterResult = await rhi.requestAdapter();
  if (!adapterResult.ok) return unavailable(runner);
  const deviceResult = await adapterResult.value.requestDevice();
  if (!deviceResult.ok) return unavailable(runner);

  const device = deviceResult.value;
  const plan = createAutoExposureGraphPlan(AUTO_EXPOSURE_GPU_RESOLUTION);
  const source = device
    .createTexture({
      label: `${AUTO_EXPOSURE_GPU_FIXTURE_ID}.source`,
      size: {
        width: AUTO_EXPOSURE_GPU_RESOLUTION.width,
        height: AUTO_EXPOSURE_GPU_RESOLUTION.height,
        depthOrArrayLayers: 1,
      },
      format: 'rgba8unorm',
      usage: TEXTURE_USAGE_COPY_DST | TEXTURE_USAGE_TEXTURE_BINDING,
      textureBindingViewDimension: undefined,
    })
    .unwrap();
  const sourceView = device.createTextureView(source, {}).unwrap();
  const pixels = new Uint8Array(256 * AUTO_EXPOSURE_GPU_RESOLUTION.height);
  for (let row = 0; row < AUTO_EXPOSURE_GPU_RESOLUTION.height; row += 1) {
    for (let column = 0; column < AUTO_EXPOSURE_GPU_RESOLUTION.width; column += 1) {
      const offset = row * 256 + column * 4;
      const edge = row === 2 && column === 2;
      const center = row === 6 && column === 6;
      const value = edge ? 255 : center ? 64 : 32;
      pixels[offset] = value;
      pixels[offset + 1] = value;
      pixels[offset + 2] = value;
      pixels[offset + 3] = 255;
    }
  }
  device.queue
    .writeTexture(
      { texture: source, mipLevel: 0, origin: [0, 0, 0] },
      pixels,
      {
        offset: 0,
        bytesPerRow: 256,
        rowsPerImage: AUTO_EXPOSURE_GPU_RESOLUTION.height,
      },
      {
        width: AUTO_EXPOSURE_GPU_RESOLUTION.width,
        height: AUTO_EXPOSURE_GPU_RESOLUTION.height,
        depthOrArrayLayers: 1,
      },
    )
    .unwrap();
  const resources = createAutoExposureGpuResources(device, 1, 'compute').unwrap();
  const { histogram, state, candidate, parameters } = resources;
  const readback = device
    .createBuffer({
      label: `${AUTO_EXPOSURE_GPU_FIXTURE_ID}.readback`,
      size: plan.histogramBytes + plan.stateBytes + 16,
      usage: BUFFER_USAGE_MAP_READ | BUFFER_USAGE_COPY_DST,
    })
    .unwrap();
  writeAutoExposureParameters(resources, {
    compensationEv: 0,
    rangeMinEv: -8,
    rangeMaxEv: 8,
    upRate: 3,
    downRate: 1,
    deltaTime: 1 / 60,
    fallback: 1,
    generation: 1,
  }).unwrap();
  const meterModule = await createShaderModule(device, {
    label: `${AUTO_EXPOSURE_GPU_FIXTURE_ID}.meter`,
    code: AUTO_EXPOSURE_METER_WGSL,
  });
  if (!meterModule.ok) return unavailable(runner);
  const meterLayout = device
    .createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 4, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 1, visibility: 4, buffer: { type: 'storage' } },
        { binding: 2, visibility: 4, buffer: { type: 'storage' } },
        { binding: 3, visibility: 4, buffer: { type: 'storage' } },
        { binding: 4, visibility: 4, buffer: { type: 'read-only-storage' } },
      ],
    })
    .unwrap();
  const meterPipelineLayout = device
    .createPipelineLayout({ bindGroupLayouts: [meterLayout] })
    .unwrap();
  const clearPipeline = device
    .createComputePipeline({
      layout: meterPipelineLayout,
      compute: { module: meterModule.value, entryPoint: 'auto_exposure_clear' },
    })
    .unwrap();
  const histogramPipeline = device
    .createComputePipeline({
      layout: meterPipelineLayout,
      compute: { module: meterModule.value, entryPoint: 'auto_exposure_histogram' },
    })
    .unwrap();
  const adaptPipeline = device
    .createComputePipeline({
      layout: meterPipelineLayout,
      compute: { module: meterModule.value, entryPoint: 'auto_exposure_adapt' },
    })
    .unwrap();
  const meterBindGroup = device
    .createBindGroup({
      layout: meterLayout,
      entries: [
        { binding: 0, resource: { kind: 'textureView', value: sourceView } },
        { binding: 1, resource: { kind: 'buffer', value: { buffer: histogram } } },
        { binding: 2, resource: { kind: 'buffer', value: { buffer: state } } },
        { binding: 3, resource: { kind: 'buffer', value: { buffer: candidate } } },
        { binding: 4, resource: { kind: 'buffer', value: { buffer: parameters } } },
      ],
    })
    .unwrap();
  const encoder = device.createCommandEncoder({ label: AUTO_EXPOSURE_GPU_FIXTURE_ID }).unwrap();
  const meterPass = encoder.beginComputePass({ label: plan.physicalPass });
  meterPass.setBindGroup(0, meterBindGroup);
  meterPass.setPipeline(clearPipeline);
  meterPass.dispatchWorkgroups(1, 1, 1);
  meterPass.setPipeline(histogramPipeline);
  meterPass.dispatchWorkgroups(plan.dispatch.x, plan.dispatch.y, plan.dispatch.z);
  meterPass.setPipeline(adaptPipeline);
  meterPass.dispatchWorkgroups(1, 1, 1);
  meterPass.end();
  encoder.copyBufferToBuffer(histogram, 0, readback, 0, plan.histogramBytes);
  encoder.copyBufferToBuffer(state, 0, readback, plan.histogramBytes, plan.stateBytes);
  encoder.copyBufferToBuffer(candidate, 0, readback, plan.histogramBytes + plan.stateBytes, 16);
  device.queue.submit([encoder.finish().unwrap()]).unwrap();
  await device.queue.onSubmittedWorkDone();
  const mapped = (await readback.mapAsync(BUFFER_USAGE_MAP_READ)).unwrap();
  const mappedBytes = mapped.getMappedRange().unwrap();
  const histogramBytes = new Uint8Array(mappedBytes.slice(0, plan.histogramBytes));
  const stateBytes = new Uint8Array(
    mappedBytes.slice(plan.histogramBytes, plan.histogramBytes + plan.stateBytes),
  );
  const rawReadback = new Uint8Array(
    mappedBytes.slice(
      plan.histogramBytes + plan.stateBytes,
      plan.histogramBytes + plan.stateBytes + 16,
    ),
  );
  const histogramReadback = [...new Uint32Array(histogramBytes.buffer.slice(0))];
  const candidateValues = [...new Float32Array(rawReadback.buffer.slice(0))];
  mapped.unmap();
  device.destroyTexture(source).unwrap();
  device.destroyBuffer(histogram).unwrap();
  device.destroyBuffer(state).unwrap();
  device.destroyBuffer(candidate).unwrap();
  device.destroyBuffer(parameters).unwrap();
  device.destroyBuffer(readback).unwrap();

  return {
    fixtureId: AUTO_EXPOSURE_GPU_FIXTURE_ID,
    backend: device.caps.backendKind,
    runner,
    resolution: AUTO_EXPOSURE_GPU_RESOLUTION,
    status: 'available',
    capabilities: { ...device.caps },
    graph: {
      passes: [...plan.passes.map((pass) => pass.name)],
      physicalPass: plan.physicalPass,
      physicalPassCount: plan.physicalPassCount,
      resources: [...plan.resources],
    },
    stateReadback: [...stateBytes],
    candidateValues,
    histogramReadback,
    readback: [...rawReadback],
  };
}
