import {
  createTemporalUpscalerClearPrevProgram,
  createTemporalUpscalerProgram,
  createTemporalUpscalerRasterProgram,
  flickerTerms,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_ANALYSIS_FORMATS,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
  type TemporalUpscalerStage,
  temporalUpscalerStageStorageBindings,
  temporalUpscalerStageWorkgroupSize,
} from './temporal-upscaler-program.fixture';
import type { BindGroup, RhiDevice, Texture, TextureView } from './test-rhi-types.fixture';

const ACTIVE_STAGES: readonly TemporalUpscalerStage[] = [
  'dilate',
  'analyze',
  'resurrectGuide',
  'moireClamp',
  'moireMeasure',
  'moireUpdate',
  'moireHistory',
  'clamp',
  'measure',
  'resurrectClamp',
  'resurrectMeasure',
  'reject',
  'spatial',
  'reconstruct',
];

interface Surface {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba16float' | 'rgba8unorm' | 'r32float';
}
export function half(value: number): number {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  const bits = new Uint32Array(buffer)[0] ?? 0;
  const exponent = ((bits >>> 23) & 255) - 127 + 15;
  if (exponent <= 0) return (bits >>> 31) << 15;
  return ((bits >>> 31) << 15) | (Math.min(exponent, 31) << 10) | ((bits >>> 13) & 1023);
}
export function unhalf(value: number): number {
  const sign = (value & 0x8000) === 0 ? 1 : -1;
  const exponent = (value >>> 10) & 31;
  return (
    sign *
    (exponent === 0
      ? (value & 1023) * 2 ** -24
      : (1 + (value & 1023) / 1024) * 2 ** (exponent - 15))
  );
}

interface DrawOptions {
  readonly reactive?: number;
  readonly depth?: number;
  readonly motion?: number;
  readonly secondary?: number;
  readonly reset?: boolean;
  readonly deltaSeconds?: number;
  readonly exposure?: number;
  readonly opaquePixels?: readonly number[];
  readonly coverageReactive?: number;
  /** Per input pixel scene temporal tuples (x, y, z, w), overriding motion, depth and reactive. */
  readonly temporalPixels?: readonly number[];
  /** A resurrection source: the column-major current clip to snapshot clip matrix. */
  readonly clipToResurrectionClip?: readonly number[];
  readonly reprojectionField?: boolean;
}

function encodeOpaqueFlickerLuma(pixels: readonly number[], exposure: number): number[] {
  const smcs = (c: number) => {
    const safe = Math.max(0, Math.min(65504, c * exposure));
    const g = safe / (safe + 0.17);
    return g * g;
  };
  const out: number[] = [];
  for (let i = 0; i < pixels.length; i += 4) {
    const mean = (smcs(pixels[i] ?? 0) + smcs(pixels[i + 1] ?? 0) + smcs(pixels[i + 2] ?? 0)) / 3;
    out.push(Math.sqrt(mean), 0, 0, 1);
  }
  return out;
}

export interface TemporalUpscalerFeedbackBindingStats {
  readonly stageCount: number;
  readonly bindGroupCount: number;
  readonly sampledTextureBindings: number;
  readonly samplerBindings: number;
  readonly uniformBufferBindings: number;
  readonly storageTextureBindings: number;
  readonly storageBufferBindings: number;
  readonly colorAttachmentOutputs: number;
}

export interface TemporalUpscalerFeedbackTelemetry {
  readonly executionChannel: 'compute' | 'raster';
  readonly inputWidth: number;
  readonly outputWidth: number;
  readonly completedFrames: number;
  readonly drawSubmissions: number;
  readonly failedDrawSubmissions: number;
  readonly readbackSubmissions: number;
  readonly completedReadbacks: number;
  readonly createdEntryPoints: readonly string[];
  readonly observedEntryPoints: readonly string[];
  readonly bindingStats: TemporalUpscalerFeedbackBindingStats;
  readonly bindingSummary: string;
}

/** Production programs, actual storage textures, ordered GPU feedback; no CPU reconstruction. */
export function temporalUpscalerFeedback(
  device: RhiDevice,
  createShaderModule: NonNullable<
    RenderPipelineFrame['runtime']['immediateShaderModuleFactory']
  >['createShaderModule'],
  inputSize = 2,
  outputSize = 4,
  precision: 'compact' | 'fp16' = 'compact',
  execution: 'compute' | 'raster' = 'compute',
  secondaryFormat: 'rgba8unorm' | 'r32float' = 'rgba8unorm',
  entryPointOverrides?: Partial<Record<TemporalUpscalerStage, string>>,
) {
  const activeStages = ACTIVE_STAGES;
  // Reference experiment changes formats only. Every dispatch still executes
  // the production source on a real GPU; no acceptance result is computed here.
  const programDevice =
    precision === 'compact'
      ? device
      : new Proxy(device, {
          get(target, key) {
            if (key === 'createRenderPipeline')
              return (descriptor: Parameters<RhiDevice['createRenderPipeline']>[0]) =>
                device.createRenderPipeline({
                  ...descriptor,
                  fragment:
                    descriptor.fragment === undefined
                      ? undefined
                      : {
                          ...descriptor.fragment,
                          targets: Array.from(descriptor.fragment.targets, (target) =>
                            target?.format === 'rgba8unorm'
                              ? { ...target, format: 'rgba16float' as const }
                              : target,
                          ),
                        },
                });
            if (key === 'createBindGroupLayout')
              return (descriptor: Parameters<RhiDevice['createBindGroupLayout']>[0]) =>
                device.createBindGroupLayout({
                  ...descriptor,
                  entries: Array.from(descriptor.entries, (entry) =>
                    entry.storageTexture?.format === 'rgba8unorm'
                      ? {
                          ...entry,
                          storageTexture: {
                            ...entry.storageTexture,
                            format: 'rgba16float' as const,
                          },
                        }
                      : entry,
                  ),
                });
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
  const compile: typeof createShaderModule = (descriptor) =>
    createShaderModule(
      precision === 'compact'
        ? descriptor
        : {
            ...descriptor,
            code: descriptor.code.replaceAll(
              'texture_storage_2d<rgba8unorm',
              'texture_storage_2d<rgba16float',
            ),
          },
    );
  const frame = {
    runtime: {
      device: programDevice,
      immediateShaderModuleFactory: { createShaderModule: compile },
    },
  } as unknown as RenderPipelineFrame;
  const clearPrevProg =
    execution === 'compute' ? createTemporalUpscalerClearPrevProgram(frame) : undefined;
  const native =
    execution === 'compute'
      ? activeStages.map((stage) =>
          createTemporalUpscalerProgram(
            frame,
            stage,
            false,
            false,
            false,
            entryPointOverrides?.[stage],
          ),
        )
      : undefined;
  const raster =
    execution === 'raster'
      ? activeStages.map((stage) => createTemporalUpscalerRasterProgram(frame, stage))
      : undefined;
  const programs = native ?? raster ?? [];
  if (programs.length === 0) throw new Error('missing feedback execution');
  const createdEntryPointSet = new Set<string>();
  if (clearPrevProg) createdEntryPointSet.add(clearPrevProg.entryPoint);
  if (native) {
    for (const p of native) createdEntryPointSet.add(p.entryPoint);
  }
  if (raster) {
    for (const p of raster) {
      createdEntryPointSet.add(p.vertexEntryPoint);
      createdEntryPointSet.add(p.fragmentEntryPoint);
    }
  }
  const observedEntryPointSet = new Set<string>();
  let drawSubmissions = 0;
  let failedDrawSubmissions = 0;
  let readbackSubmissions = 0;
  let completedReadbacks = 0;
  let lastFrameBindingStats: TemporalUpscalerFeedbackBindingStats = {
    stageCount: 0,
    bindGroupCount: 0,
    sampledTextureBindings: 0,
    samplerBindings: 0,
    uniformBufferBindings: 0,
    storageTextureBindings: 0,
    storageBufferBindings: 0,
    colorAttachmentOutputs: 0,
  };
  const surfaces: Surface[] = [];
  function surface(label: string, width: number, format: Surface['format']): Surface {
    if (precision === 'fp16') format = 'rgba16float';
    const texture = device
      .createTexture({
        label,
        size: { width, height: 1 },
        format,
        usage: 1 | 2 | 4 | (execution === 'compute' ? 8 : 16),
      })
      .unwrap();
    const result = {
      texture,
      view: device.createTextureView(texture, {}).unwrap(),
      width,
      height: 1,
      format,
    };
    surfaces.push(result);
    return result;
  }
  const color = surface('temporal-upscaler-fixture-scene', inputSize, 'rgba16float');
  const opaque = surface(
    'temporal-upscaler-fixture-opaque',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.opaque,
  );
  const temporal = surface('temporal-upscaler-fixture-scene-temporal', inputSize, 'rgba16float');
  const secondary = surface('temporal-upscaler-fixture-secondary', outputSize, secondaryFormat);
  const decision = surface(
    'temporal-upscaler-fixture-rejection',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decision,
  );
  const coverage = surface('temporal-upscaler-fixture-coverage', outputSize, 'rgba16float');
  const resurrectionGuide = surface(
    'temporal-upscaler-fixture-resurrection-guide',
    inputSize,
    'rgba16float',
  );
  const resurrectionColor = surface(
    'temporal-upscaler-fixture-resurrection-color',
    outputSize,
    'rgba16float',
  );
  const resurrectionMetadata = surface(
    'temporal-upscaler-fixture-resurrection-support',
    outputSize,
    'rgba8unorm',
  );
  const dilated = surface(
    'temporal-upscaler-fixture-dilated',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilated,
  );
  const dilateEdge = surface(
    'temporal-upscaler-fixture-dilate-edge',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilateEdge,
  );
  const decimate = surface(
    'temporal-upscaler-fixture-decimate',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decimate,
  );
  const resurrected = surface('temporal-upscaler-fixture-resurrected', inputSize, 'rgba16float');
  const resurrectedInput = surface(
    'temporal-upscaler-fixture-resurrected-clamped-input',
    inputSize,
    'rgba16float',
  );
  const resurrectedHistory = surface(
    'temporal-upscaler-fixture-resurrected-clamped-history',
    inputSize,
    'rgba16float',
  );
  const resurrectedEnergy = surface(
    'temporal-upscaler-fixture-resurrected-energy',
    inputSize,
    'rgba16float',
  );
  const resurrectedDelta = surface(
    'temporal-upscaler-fixture-resurrected-delta',
    inputSize,
    'rgba16float',
  );
  const inputGcs = surface('temporal-upscaler-fixture-input-gcs', inputSize, 'rgba16float');
  const historyGcs = surface('temporal-upscaler-fixture-history-gcs', inputSize, 'rgba16float');
  const clampedInput = surface('temporal-upscaler-fixture-clamped-input', inputSize, 'rgba16float');
  const clampedHistory = surface(
    'temporal-upscaler-fixture-clamped-history',
    inputSize,
    'rgba16float',
  );
  const clampEnergy = surface('temporal-upscaler-fixture-clamp-energy', inputSize, 'rgba16float');
  const clampDelta = surface('temporal-upscaler-fixture-clamp-delta', inputSize, 'rgba16float');
  const spatial = surface(
    'temporal-upscaler-fixture-spatial',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.spatial,
  );
  const reprojectedMoire = surface(
    'temporal-upscaler-fixture-reprojected-moire',
    inputSize,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire,
  );
  const moireField = surface('temporal-upscaler-fixture-moire-field', inputSize, 'rgba16float');
  const moireRaw = surface('temporal-upscaler-fixture-moire-raw', inputSize, 'rgba16float');
  const moireUpdate = surface('temporal-upscaler-fixture-moire-update', inputSize, 'rgba16float');
  const moireError = surface('temporal-upscaler-fixture-moire-error', inputSize, 'rgba16float');
  const histories = [0, 1].map((i) => ({
    color: surface(`temporal-upscaler-fixture-color-${i}`, outputSize, 'rgba16float'),
    temporal: surface(`temporal-upscaler-fixture-temporal-${i}`, outputSize, 'rgba16float'),
    metadata: surface(`temporal-upscaler-fixture-support-${i}`, outputSize, 'rgba8unorm'),
    guide: surface(
      `temporal-upscaler-fixture-guide-${i}`,
      inputSize,
      TEMPORAL_UPSCALER_ANALYSIS_FORMATS.guide,
    ),
    moire: surface(
      `temporal-upscaler-fixture-moire-${i}`,
      inputSize,
      TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire,
    ),
  }));
  const params = device
    .createBuffer({
      label: 'temporal-upscaler-fixture-params',
      size: TEMPORAL_UPSCALER_PARAMS_BYTES,
      usage: 64 | 8,
    })
    .unwrap();
  const prevAtomicsWords = Math.ceil(inputSize / 8) * 1 * 64 * 2;
  const prevAtomicsBuf = device
    .createBuffer({
      label: 'temporal-upscaler-fixture-prev-atomics',
      size: Math.max(8, prevAtomicsWords * 4),
      usage: 128 | 8 | 4,
    })
    .unwrap();
  const reprojFieldBuf = device
    .createBuffer({
      label: 'temporal-upscaler-fixture-reprojection-field',
      size: Math.max(16, inputSize * 16),
      usage: 128 | 8 | 4,
    })
    .unwrap();
  let readIndex = 0,
    index = 0,
    prevExposure = 1;
  function upload(target: Surface, pixels: readonly number[], _bytes = 2) {
    const bytes = target.format === 'r32float' ? 4 : target.format === 'rgba16float' ? 2 : 1;
    const channels = target.format === 'r32float' ? 1 : 4;
    const data =
      bytes === 4
        ? new Float32Array(pixels.filter((_, i) => i % 4 === 0))
        : bytes === 2
          ? new Uint16Array(pixels.map(half))
          : new Uint8Array(pixels.map((v) => Math.max(0, Math.min(255, Math.round(v * 255)))));
    device.queue
      .writeTexture(
        { texture: target.texture },
        data,
        { bytesPerRow: target.width * channels * bytes, rowsPerImage: 1 },
        { width: target.width, height: 1 },
      )
      .unwrap();
  }
  function group(
    stageName: TemporalUpscalerStage,
    program: (typeof programs)[number],
    reads: Surface[],
    writes: Surface[],
  ): BindGroup {
    if (!program) throw new Error('missing production program');
    const n = reads.length;
    return device
      .createBindGroup({
        layout: program.layout,
        entries: [
          ...reads.map((s, binding) => ({
            binding,
            resource: { kind: 'textureView' as const, value: s.view },
          })),
          { binding: n, resource: { kind: 'sampler', value: program.sampler } },
          { binding: n + 1, resource: { kind: 'buffer', value: { buffer: params } } },
          ...(execution === 'compute' ? writes : []).map((s, i) => ({
            binding: n + 2 + i,
            resource: { kind: 'textureView' as const, value: s.view },
          })),
          ...(execution === 'compute'
            ? temporalUpscalerStageStorageBindings(stageName, prevAtomicsBuf, reprojFieldBuf)
            : []),
        ],
      })
      .unwrap();
  }
  function uploadInputs(pixels: readonly number[], options: DrawOptions) {
    const exposure = options.exposure ?? 1;
    upload(color, pixels);
    upload(opaque, encodeOpaqueFlickerLuma(options.opaquePixels ?? pixels, exposure), 1);
    upload(
      temporal,
      options.temporalPixels ??
        Array.from({ length: inputSize }, () => [
          options.motion ?? 0,
          0,
          options.depth ?? 2,
          options.reactive ?? 0,
        ]).flat(),
    );
    upload(
      secondary,
      Array.from({ length: outputSize }, () => [options.secondary ?? 0, 0, 0, 0]).flat(),
      1,
    );
    if (options.coverageReactive !== undefined)
      upload(
        coverage,
        Array.from({ length: outputSize }, () => [
          options.motion ?? 0,
          0,
          options.depth ?? 2,
          options.coverageReactive ?? 0,
        ]).flat(),
      );
  }
  function writeParams(options: DrawOptions) {
    const data = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES),
      f = new Float32Array(data),
      u = new Uint32Array(data);
    f.set([0, 0, 0, 0, inputSize, 1, inputSize, 1]);
    f[14] = outputSize;
    f[15] = 1;
    u[8] = Number(index > 0 && !options.reset);
    u[9] = u[8] ?? 0;
    u[10] = index;
    u[11] = 1;
    u[12] = Number(options.coverageReactive !== undefined);
    f[13] = options.deltaSeconds ?? 1 / 60;
    // Perspective pixel radius (WorldDepthToPixelWorldRadius.x): a fixed small angle for the rig.
    f[16] = 0.001;
    const flicker = flickerTerms(f[13] ?? 0, inputSize);
    f[20] = flicker.invThreshold;
    f[21] = flicker.invMaxParallax;
    const exposure = options.exposure ?? 1;
    f[22] = exposure;
    f[23] = index > 0 && !options.reset ? prevExposure : exposure;
    prevExposure = exposure;
    // A static camera: identity clip-to-previous-clip matrices and clip.w = view depth.
    for (const base of [24, 40]) for (let i = 0; i < 4; i++) f[base + i * 5] = 1;
    f.set([0, 0.1, -1, 0], 56);
    for (let i = 0; i < 4; i++) f[60 + i * 5] = 1;
    u[78] = execution === 'compute' && options.reprojectionField === true ? 2 : 0;
    if (options.clipToResurrectionClip !== undefined) {
      f.set(options.clipToResurrectionClip, 60);
      u[76] = 1;
    }
    device.queue.writeBuffer(params, 0, new Uint8Array(data)).unwrap();
  }
  function draw(pixels: readonly number[], options: DrawOptions = {}) {
    const old = histories[readIndex],
      next = histories[1 - readIndex];
    if (!old || !next) throw new Error('missing feedback history');
    uploadInputs(pixels, options);
    writeParams(options);
    const analyzeReads = [
      color,
      dilated,
      old.guide,
      old.moire,
      old.temporal,
      options.coverageReactive === undefined ? temporal : coverage,
      dilateEdge,
    ];
    const reconstructReads = [
      color,
      dilated,
      old.color,
      old.temporal,
      old.metadata,
      decision,
      secondary,
      options.coverageReactive === undefined ? temporal : coverage,
      spatial,
      resurrectionColor,
      resurrectionMetadata,
      dilateEdge,
    ];
    const inputs: Surface[][] = [
      [temporal],
      analyzeReads,
      [dilated, resurrectionGuide],
      [opaque, reprojectedMoire, color],
      [moireField],
      [moireRaw, moireField, reprojectedMoire],
      [moireUpdate, moireField, reprojectedMoire, historyGcs, dilateEdge],
      [inputGcs, historyGcs],
      [inputGcs, clampedInput, clampedHistory, moireError],
      [inputGcs, resurrected, clampDelta],
      [inputGcs, resurrectedInput, resurrectedHistory, clampDelta],
      [
        inputGcs,
        historyGcs,
        clampEnergy,
        clampDelta,
        decimate,
        resurrected,
        resurrectedEnergy,
        resurrectedDelta,
      ],
      [color, decision],
      reconstructReads,
    ];
    const outputs: Surface[][] = [
      [dilated, dilateEdge],
      [inputGcs, historyGcs, reprojectedMoire, decimate],
      [resurrected],
      [moireField],
      [moireRaw],
      [moireUpdate],
      [next.moire, moireError],
      [clampedInput, clampedHistory],
      [clampEnergy, clampDelta],
      [resurrectedInput, resurrectedHistory],
      [resurrectedEnergy, resurrectedDelta],
      [next.guide, decision],
      [spatial],
      [next.color, next.temporal, next.metadata],
    ];
    const encoder = device.createCommandEncoder().unwrap();
    const frameEntryPoints = new Set<string>();
    let bindGroupCount = 0;
    let sampledTextureBindings = 0;
    let samplerBindings = 0;
    let uniformBufferBindings = 0;
    let storageTextureBindings = 0;
    let storageBufferBindings = 0;
    let colorAttachmentOutputs = 0;
    if (clearPrevProg) {
      const clearPass = encoder.beginComputePass({
        label: 'temporal-upscaler-clear-prev-textures',
      });
      clearPass.setPipeline(clearPrevProg.pipeline);
      frameEntryPoints.add(clearPrevProg.entryPoint);
      bindGroupCount += 1;
      uniformBufferBindings += 1;
      storageBufferBindings += 1;
      clearPass.setBindGroup(
        0,
        device
          .createBindGroup({
            layout: clearPrevProg.layout,
            entries: [
              { binding: 0, resource: { kind: 'buffer', value: { buffer: params } } },
              { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
            ],
          })
          .unwrap(),
      );
      clearPass.dispatchWorkgroups(Math.ceil(inputSize / 8), 1, 1);
      clearPass.end();
    }
    for (let i = 0; i < activeStages.length; i++) {
      const stageName = activeStages[i];
      const program = programs[i],
        reads = inputs[i],
        writes = outputs[i];
      if (!stageName || !program || !reads || !writes) throw new Error('missing feedback stage');
      const nativeProgram = native?.[i],
        rasterProgram = raster?.[i];
      bindGroupCount += 1;
      sampledTextureBindings += reads.length;
      samplerBindings += 1;
      uniformBufferBindings += 1;
      if (nativeProgram) {
        const wgSize = temporalUpscalerStageWorkgroupSize(stageName);
        const pass = encoder.beginComputePass({
          label: `temporal-upscaler-${stageName}`,
        });
        pass.setPipeline(nativeProgram.pipeline);
        frameEntryPoints.add(nativeProgram.entryPoint);
        storageTextureBindings += writes.length;
        storageBufferBindings += temporalUpscalerStageStorageBindings(
          stageName,
          prevAtomicsBuf,
          reprojFieldBuf,
        ).length;
        pass.setBindGroup(0, group(stageName, nativeProgram, reads, writes));
        pass.dispatchWorkgroups(
          Math.ceil((i < activeStages.length - 1 ? inputSize : outputSize) / wgSize),
          1,
          1,
        );
        pass.end();
      } else if (rasterProgram) {
        const pass = encoder.beginRenderPass({
          label: `temporal-upscaler-${stageName}`,
          colorAttachments: writes.map((s) => ({
            view: s.view,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
          })),
        });
        pass.setPipeline(rasterProgram.pipeline);
        frameEntryPoints.add(rasterProgram.vertexEntryPoint);
        frameEntryPoints.add(rasterProgram.fragmentEntryPoint);
        colorAttachmentOutputs += writes.length;
        pass.setBindGroup(0, group(stageName, rasterProgram, reads, writes));
        pass.draw(3);
        pass.end();
      }
    }
    const submitted = device.queue.submit([encoder.finish().unwrap()]);
    if (!submitted.ok) {
      failedDrawSubmissions += 1;
      throw submitted.error;
    }
    drawSubmissions += 1;
    for (const ep of frameEntryPoints) observedEntryPointSet.add(ep);
    lastFrameBindingStats = {
      stageCount: activeStages.length + (clearPrevProg ? 1 : 0),
      bindGroupCount,
      sampledTextureBindings,
      samplerBindings,
      uniformBufferBindings,
      storageTextureBindings,
      storageBufferBindings,
      colorAttachmentOutputs,
    };
    readIndex = 1 - readIndex;
    index++;
    return next;
  }
  async function read(target: Surface, bytes = target.format === 'rgba16float' ? 2 : 1) {
    const buffer = device.createBuffer({ size: 256, usage: 1 | 8 }).unwrap();
    try {
      const encoder = device.createCommandEncoder().unwrap();
      encoder.copyTextureToBuffer(
        { texture: target.texture },
        { buffer, bytesPerRow: 256, rowsPerImage: 1 },
        { width: target.width, height: 1 },
      );
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      readbackSubmissions += 1;
      const mapped = (await buffer.mapAsync(1)).unwrap();
      const copied = mapped
        .getMappedRange()
        .unwrap()
        .slice(0, target.width * 4 * bytes);
      mapped.unmap();
      completedReadbacks += 1;
      return bytes === 2
        ? Array.from(new Uint16Array(copied), unhalf)
        : Array.from(new Uint8Array(copied), (v) => v / 255);
    } finally {
      device.destroyBuffer(buffer).unwrap();
    }
  }
  function telemetry(): TemporalUpscalerFeedbackTelemetry {
    const b = lastFrameBindingStats;
    const bindingSummary =
      b.bindGroupCount === 0
        ? `${execution}:unexecuted(0-bind-groups)`
        : `${execution}:stages=${b.stageCount},bg=${b.bindGroupCount},tex=${b.sampledTextureBindings},smp=${b.samplerBindings},ubo=${b.uniformBufferBindings},stex=${b.storageTextureBindings},sbuf=${b.storageBufferBindings},mrt=${b.colorAttachmentOutputs}`;
    return {
      executionChannel: execution,
      inputWidth: inputSize,
      outputWidth: outputSize,
      completedFrames: index,
      drawSubmissions,
      failedDrawSubmissions,
      readbackSubmissions,
      completedReadbacks,
      createdEntryPoints: [...createdEntryPointSet],
      observedEntryPoints: [...observedEntryPointSet],
      bindingStats: b,
      bindingSummary,
    };
  }
  return {
    draw,
    read,
    telemetry,
    /** Upload the persistent snapshot guide a resurrection reads. */
    uploadResurrectionGuide: (pixels: readonly number[]) => upload(resurrectionGuide, pixels),
    /** Upload the persistent snapshot color and stability metadata a resurrection reads. */
    uploadResurrectionHistory: (color: readonly number[], metadata: readonly number[]) => {
      upload(resurrectionColor, color);
      upload(resurrectionMetadata, metadata);
    },
    /** Dilate/decimate/rejection intermediates of the latest draw. */
    stages: {
      inputGcs,
      historyGcs,
      resurrected,
      dilated,
      dilateEdge,
      decimate,
      decision,
      spatial,
      reprojectedMoire,
      moireField,
      moireRaw,
      moireUpdate,
      moireError,
    },
    dispose() {
      for (const s of surfaces) device.destroyTexture(s.texture).unwrap();
      device.destroyBuffer(params).unwrap();
      device.destroyBuffer(prevAtomicsBuf).unwrap();
      device.destroyBuffer(reprojFieldBuf).unwrap();
    },
  };
}
