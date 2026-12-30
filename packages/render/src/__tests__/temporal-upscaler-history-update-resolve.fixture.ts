import { halfFloat } from '@forgeax/engine-math';
import {
  buildFrameModel,
  decodeTape,
  openReplayOnGpu,
  type RecorderAttachment,
  replayTemporalUpscalerDiagnosticGrid,
  type TemporalUpscalerFrameDiagnosticGrid,
} from '@forgeax/engine-rhi-debug';
import { packTemporalUpscalerSecondaryAndQualityWord } from '@forgeax/engine-shader/feature-temporal-upscaler';
import type {
  TemporalUpscalerHistoryUpdateQuality,
  TemporalUpscalerRejectionAntiAliasingQuality,
} from '@forgeax/engine-shader/kernel-frame';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { half, unhalf } from './temporal-upscaler-feedback';
import {
  createTemporalUpscalerProgram,
  createTemporalUpscalerRasterProgram,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_ANALYSIS_FORMATS,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
} from './temporal-upscaler-program.fixture';
import type { RhiDevice, Texture, TextureView } from './test-rhi-types.fixture';

export interface LabSurface {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba16float' | 'rgba8unorm';
}

export function decodeSpatialAaByte(encodedByte: number): number {
  return encodedByte === 0 ? 0 : (encodedByte - 8) * (0.5 / 7);
}

export function createLabFrame(device: RhiDevice): RenderPipelineFrame {
  return {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) => webgpu.createShaderModuleImmediate(device, d),
      },
    },
  } as unknown as RenderPipelineFrame;
}

export function createLabSurface(
  device: RhiDevice,
  textures: Texture[],
  width: number,
  height: number,
  format: 'rgba16float' | 'rgba8unorm',
  raster = false,
): LabSurface {
  const texture = device
    .createTexture({
      size: { width, height },
      format,
      usage: 1 | 2 | 4 | (raster ? 16 : 8),
    })
    .unwrap();
  textures.push(texture);
  return {
    texture,
    view: device.createTextureView(texture, {}).unwrap(),
    width,
    height,
    format,
  };
}

export function writeLabSurface(
  device: RhiDevice,
  surf: LabSurface,
  pixelFn: (x: number, y: number) => readonly [number, number, number, number],
): void {
  const { width, height, format } = surf;
  if (format === 'rgba16float') {
    const data = new Uint16Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const p = pixelFn(x, y);
        data[o] = half(p[0]);
        data[o + 1] = half(p[1]);
        data[o + 2] = half(p[2]);
        data[o + 3] = half(p[3]);
      }
    }
    device.queue
      .writeTexture(
        { texture: surf.texture },
        data,
        { bytesPerRow: width * 8, rowsPerImage: height },
        { width, height },
      )
      .unwrap();
    return;
  }
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const p = pixelFn(x, y);
      data[o] = Math.max(0, Math.min(255, Math.round(p[0] * 255)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round(p[1] * 255)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round(p[2] * 255)));
      data[o + 3] = Math.max(0, Math.min(255, Math.round(p[3] * 255)));
    }
  }
  device.queue
    .writeTexture(
      { texture: surf.texture },
      data,
      { bytesPerRow: width * 4, rowsPerImage: height },
      { width, height },
    )
    .unwrap();
}

export async function readLabSurface(
  device: RhiDevice,
  surf: LabSurface,
): Promise<{
  readonly floats: Float32Array;
  readonly rawBytes: Uint8Array;
  readonly rawU16: Uint16Array;
}> {
  const bpp = surf.format === 'rgba16float' ? 8 : 4;
  const stride = Math.ceil((surf.width * bpp) / 256) * 256;
  const rb = device.createBuffer({ size: stride * surf.height, usage: 1 | 8 }).unwrap();
  try {
    const enc = device.createCommandEncoder().unwrap();
    enc.copyTextureToBuffer(
      { texture: surf.texture },
      { buffer: rb, bytesPerRow: stride, rowsPerImage: surf.height },
      { width: surf.width, height: surf.height },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();
    const mapped = (await rb.mapAsync(1)).unwrap();
    const raw = new Uint8Array(mapped.getMappedRange().unwrap().slice(0));
    mapped.unmap();
    const floats = new Float32Array(surf.width * surf.height * 4);
    const rawTight = new Uint8Array(surf.width * surf.height * 4);
    const rawU16 = new Uint16Array(surf.width * surf.height * 4);
    const dv = new DataView(raw.buffer);
    for (let y = 0; y < surf.height; y++) {
      for (let x = 0; x < surf.width; x++) {
        const dst = (y * surf.width + x) * 4;
        if (surf.format === 'rgba16float') {
          const src = y * stride + x * 8;
          const u0 = dv.getUint16(src, true);
          const u1 = dv.getUint16(src + 2, true);
          const u2 = dv.getUint16(src + 4, true);
          const u3 = dv.getUint16(src + 6, true);
          rawU16[dst] = u0;
          rawU16[dst + 1] = u1;
          rawU16[dst + 2] = u2;
          rawU16[dst + 3] = u3;
          floats[dst] = unhalf(u0);
          floats[dst + 1] = unhalf(u1);
          floats[dst + 2] = unhalf(u2);
          floats[dst + 3] = unhalf(u3);
        } else {
          const src = y * stride + x * 4;
          for (let c = 0; c < 4; c++) {
            const b = raw[src + c] ?? 0;
            rawTight[dst + c] = b;
            floats[dst + c] = b / 255;
          }
        }
      }
    }
    return { floats, rawBytes: rawTight, rawU16 };
  } finally {
    device.destroyBuffer(rb).unwrap();
  }
}

export interface Stage234ReconstructLabOptions {
  readonly inW: number;
  readonly inH: number;
  readonly outW: number;
  readonly outH: number;
  readonly histW: number;
  readonly histH: number;
  readonly historyValid: boolean;
  readonly analysisValid?: boolean;
  readonly jitterUv?: readonly [number, number];
  readonly motionUv?: readonly [number, number];
  readonly dilatedW?: number;
  readonly prevValidity?: number;
  readonly decisionRgba?: readonly [number, number, number, number];
  readonly spatialOffsetPx?: readonly [number, number];
  readonly spatialNoise?: number;
  readonly spatialPixel?: (x: number, y: number) => readonly [number, number, number];
  readonly exposure?: number;
  readonly updateQuality?: TemporalUpscalerHistoryUpdateQuality;
  readonly spatialAaQuality?: TemporalUpscalerRejectionAntiAliasingQuality;
  readonly maxHistorySamples?: number;
  readonly scenePixel: (x: number, y: number) => readonly [number, number, number, number];
  readonly prevColorPixel?: (x: number, y: number) => readonly [number, number, number, number];
  readonly codeMutator?: (code: string) => string;
}

function encodeLabSpatialByte(offsetPx: number): number {
  if (offsetPx === 0) return 0;
  const q = Math.max(1, Math.min(15, Math.round(offsetPx * 14) + 8));
  return q / 255;
}

function buildReconstructParamsBytes(opts: Stage234ReconstructLabOptions): Uint8Array {
  const pf = new Float32Array(TEMPORAL_UPSCALER_PARAMS_BYTES / 4);
  const pu = new Uint32Array(pf.buffer);
  pf[0] = opts.jitterUv?.[0] ?? 0;
  pf[1] = opts.jitterUv?.[1] ?? 0;
  pf[4] = opts.inW;
  pf[5] = opts.inH;
  pf[6] = opts.inW;
  pf[7] = opts.inH;
  pu[8] = opts.historyValid ? 1 : 0;
  pu[9] = (opts.analysisValid ?? opts.historyValid) ? 1 : 0;
  pu[11] = packTemporalUpscalerSecondaryAndQualityWord(
    false,
    opts.updateQuality ?? 'epic',
    opts.spatialAaQuality ?? 2,
    opts.maxHistorySamples ?? 16,
  );
  pf[13] = 1 / 60;
  pf[14] = opts.outW;
  pf[15] = opts.outH;
  pf[16] = 1 / Math.max(1, opts.inW);
  pf[19] = opts.histW / Math.max(1, opts.outW);
  pf[22] = opts.exposure ?? 1.0;
  pf[23] = opts.exposure ?? 1.0;
  pf[24] = 1;
  pf[29] = 1;
  pf[34] = 1;
  pf[39] = 1;
  pf[40] = 1;
  pf[45] = 1;
  pf[50] = 1;
  pf[55] = 1;
  pf[56] = 0;
  pf[57] = 0.1;
  pf[58] = -1;
  pf[59] = 0;
  pf[80] = 1.0;
  pf[81] = 1.0;
  pf[82] = 1.0;
  return new Uint8Array(pf.buffer);
}

export async function runStage234ReconstructLab(
  device: RhiDevice,
  opts: Stage234ReconstructLabOptions,
): Promise<{
  readonly color: Float32Array;
  readonly metadataFloats: Float32Array;
  readonly metadataBytes: Uint8Array;
}> {
  const frame: RenderPipelineFrame = {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) =>
          webgpu.createShaderModuleImmediate(
            device,
            opts.codeMutator ? { ...d, code: opts.codeMutator(d.code) } : d,
          ),
      },
    },
  } as unknown as RenderPipelineFrame;
  const prog = createTemporalUpscalerProgram(frame, 'reconstruct');
  const textures: Texture[] = [];
  const mk = (w: number, h: number, fmt: 'rgba16float' | 'rgba8unorm') =>
    createLabSurface(device, textures, w, h, fmt);

  const scene = mk(opts.inW, opts.inH, 'rgba16float');
  const dilated = mk(opts.inW, opts.inH, 'rgba16float');
  const prevColor = mk(opts.histW, opts.histH, 'rgba16float');
  const prevTemp = mk(opts.histW, opts.histH, 'rgba16float');
  const prevMeta = mk(opts.histW, opts.histH, 'rgba8unorm');
  const decision = mk(opts.inW, opts.inH, 'rgba8unorm');
  const secondary = mk(opts.inW, opts.inH, 'rgba8unorm');
  const coverage = mk(opts.inW, opts.inH, 'rgba16float');
  const spatial = mk(opts.inW, opts.inH, 'rgba8unorm');
  const resColor = mk(opts.histW, opts.histH, 'rgba16float');
  const resMeta = mk(opts.histW, opts.histH, 'rgba8unorm');
  const dilEdge = mk(opts.inW, opts.inH, 'rgba8unorm');
  const outColor = mk(opts.histW, opts.histH, 'rgba16float');
  const outTemp = mk(opts.histW, opts.histH, 'rgba16float');
  const outMeta = mk(opts.histW, opts.histH, 'rgba8unorm');

  const logZ = Math.log2(1 + 2.0);
  const mx = opts.motionUv?.[0] ?? 0;
  const my = opts.motionUv?.[1] ?? 0;
  const pv = opts.prevValidity ?? 1.0;
  const dec = opts.decisionRgba ?? [1, 0, 0, 1 / 255];
  const spX = encodeLabSpatialByte(opts.spatialOffsetPx?.[0] ?? 0);
  const spY = encodeLabSpatialByte(opts.spatialOffsetPx?.[1] ?? 0);
  const spN = opts.spatialNoise ?? 0;

  writeLabSurface(device, scene, opts.scenePixel);
  writeLabSurface(device, dilated, () => [mx, my, logZ, opts.dilatedW ?? 0]);
  writeLabSurface(device, prevColor, opts.prevColorPixel ?? opts.scenePixel);
  writeLabSurface(device, prevTemp, () => [mx, my, logZ, 0]);
  writeLabSurface(device, prevMeta, () => [pv, 1, 0, 1]);
  writeLabSurface(device, decision, () => dec);
  writeLabSurface(device, secondary, () => [0, 0, 0, 0]);
  writeLabSurface(device, coverage, () => [0, 0, -1, 0]);
  writeLabSurface(
    device,
    spatial,
    opts.spatialPixel !== undefined
      ? ((spatialFn) => (x: number, y: number) => {
          const v = spatialFn(x, y);
          return [encodeLabSpatialByte(v[0]), encodeLabSpatialByte(v[1]), v[2], 0] as [
            number,
            number,
            number,
            number,
          ];
        })(opts.spatialPixel)
      : () => [spX, spY, spN, 0],
  );
  writeLabSurface(device, resColor, () => [0, 0, 0, 0]);
  writeLabSurface(device, resMeta, () => [0, 0, 0, 0]);
  writeLabSurface(device, dilEdge, () => [0, 0, 0, 0]);

  const paramsBuf = device
    .createBuffer({ size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const rfBuf = device
    .createBuffer({ size: Math.max(16, opts.inW * opts.inH * 16), usage: 128 | 8 | 4 })
    .unwrap();
  device.queue.writeBuffer(paramsBuf, 0, buildReconstructParamsBytes(opts)).unwrap();

  try {
    const readSurfs = [
      scene,
      dilated,
      prevColor,
      prevTemp,
      prevMeta,
      decision,
      secondary,
      coverage,
      spatial,
      resColor,
      resMeta,
      dilEdge,
    ];
    const bg = device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          ...readSurfs.map((s, idx) => ({
            binding: idx,
            resource: { kind: 'textureView' as const, value: s.view },
          })),
          { binding: 12, resource: { kind: 'sampler', value: prog.sampler } },
          { binding: 13, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          { binding: 14, resource: { kind: 'textureView', value: outColor.view } },
          { binding: 15, resource: { kind: 'textureView', value: outTemp.view } },
          { binding: 16, resource: { kind: 'textureView', value: outMeta.view } },
          { binding: 20, resource: { kind: 'buffer', value: { buffer: rfBuf } } },
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    const pass = enc.beginComputePass();
    pass.setPipeline(prog.pipeline as ReturnType<typeof createTemporalUpscalerProgram>['pipeline']);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(opts.histW / 8), Math.ceil(opts.histH / 8), 1);
    pass.end();
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const col = await readLabSurface(device, outColor);
    const meta = await readLabSurface(device, outMeta);
    return {
      color: col.floats,
      metadataFloats: meta.floats,
      metadataBytes: meta.rawBytes,
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const t of textures) device.destroyTexture(t).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(rfBuf).unwrap();
  }
}

export async function runStage234RejectTheoricLab(
  device: RhiDevice,
  opts: {
    readonly inW: number;
    readonly outW: number;
    readonly histW: number;
    readonly maxHistorySamples?: number;
    readonly codeMutator?: (code: string) => string;
  },
): Promise<{ readonly guideLinearR: number }> {
  const frame: RenderPipelineFrame = {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) =>
          webgpu.createShaderModuleImmediate(
            device,
            opts.codeMutator ? { ...d, code: opts.codeMutator(d.code) } : d,
          ),
      },
    },
  } as unknown as RenderPipelineFrame;
  const prog = createTemporalUpscalerProgram(frame, 'reject');
  const textures: Texture[] = [];
  const mk = (fmt: 'rgba16float' | 'rgba8unorm') =>
    createLabSurface(device, textures, opts.inW, 1, fmt);

  const gcs = (l: number) => l / (l + 0.17);
  const inputGcs = mk('rgba16float');
  const historyGcs = mk('rgba16float');
  const rawTex = mk('rgba16float');
  const deltaTex = mk('rgba16float');
  const decTex = mk('rgba8unorm');
  const resTex = mk('rgba16float');
  const resRaw = mk('rgba16float');
  const resDelta = mk('rgba16float');
  const guideOut = mk('rgba16float');
  const decOut = mk('rgba8unorm');

  // Input linear = 1.0, History linear = 0.0, rejection = 1.0 (delta = 0 => 1 - rejection = 0, total = 0, disoccluded = false):
  // blendFinal = max(theoric, 0, 0) === theoric!
  // ExposedInput = 1 / (1 + 1) = 0.5, ExposedHistory = 0 => ExposedFinalGuide = 0.5 * theoric => Linear = (0.5 * theoric) / (1 - 0.5 * theoric).
  writeLabSurface(device, inputGcs, () => [gcs(1.0), gcs(1.0), gcs(1.0), 1]);
  writeLabSurface(device, historyGcs, () => [0, 0, 0, 1]);
  writeLabSurface(device, rawTex, () => [0, 0, 0, 1]);
  writeLabSurface(device, deltaTex, () => [1, 1, 1, 1]);
  writeLabSurface(device, decTex, () => [1, 1, 0, 1]);
  writeLabSurface(device, resTex, () => [0, 0, 0, -1]);
  writeLabSurface(device, resRaw, () => [0, 0, 0, 0]);
  writeLabSurface(device, resDelta, () => [0, 0, 0, 0]);

  const pf = new Float32Array(TEMPORAL_UPSCALER_PARAMS_BYTES / 4);
  const pu = new Uint32Array(pf.buffer);
  pf[4] = opts.inW;
  pf[5] = 1;
  pf[6] = opts.inW;
  pf[7] = 1;
  pu[8] = 1;
  pu[9] = 1;
  pu[11] = packTemporalUpscalerSecondaryAndQualityWord(
    false,
    'epic',
    2,
    opts.maxHistorySamples ?? 16,
  );
  pf[14] = opts.outW;
  pf[15] = 1;
  pf[19] = opts.histW / Math.max(1, opts.outW);
  pf[22] = 1.0;
  pf[23] = 1.0;
  pf[80] = 1.0;
  pf[81] = 1.0;
  pf[82] = 1.0;

  const paramsBuf = device
    .createBuffer({ size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const rfBuf = device
    .createBuffer({ size: Math.max(16, opts.inW * 16), usage: 128 | 8 | 4 })
    .unwrap();
  device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pf.buffer)).unwrap();

  try {
    const reads = [inputGcs, historyGcs, rawTex, deltaTex, decTex, resTex, resRaw, resDelta];
    const bg = device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          ...reads.map((s, idx) => ({
            binding: idx,
            resource: { kind: 'textureView' as const, value: s.view },
          })),
          { binding: 8, resource: { kind: 'sampler', value: prog.sampler } },
          { binding: 9, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          { binding: 10, resource: { kind: 'textureView', value: guideOut.view } },
          { binding: 11, resource: { kind: 'textureView', value: decOut.view } },
          { binding: 20, resource: { kind: 'buffer', value: { buffer: rfBuf } } },
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    const pass = enc.beginComputePass();
    pass.setPipeline(prog.pipeline as ReturnType<typeof createTemporalUpscalerProgram>['pipeline']);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(opts.inW / 16), 1, 1);
    pass.end();
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const gOut = await readLabSurface(device, guideOut);
    const gVal = gOut.floats[0] ?? 0;
    const guideLinearR = (0.17 * gVal) / Math.max(1e-6, 1 - gVal);
    return { guideLinearR };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const t of textures) device.destroyTexture(t).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(rfBuf).unwrap();
  }
}

export async function runStage234SpatialLab(
  device: RhiDevice,
  opts: {
    readonly width: number;
    readonly height: number;
    readonly updateQuality?: TemporalUpscalerHistoryUpdateQuality;
    readonly spatialAaQuality?: TemporalUpscalerRejectionAntiAliasingQuality;
    readonly execution?: 'compute' | 'raster';
    readonly sceneLuma: (x: number, y: number) => number;
    readonly masked?: (x: number, y: number) => boolean;
  },
): Promise<{
  readonly at: (
    x: number,
    y: number,
  ) => {
    readonly offsetX: number;
    readonly offsetY: number;
    readonly byteX: number;
    readonly byteY: number;
    readonly noise: number;
  };
}> {
  const raster = opts.execution === 'raster';
  const frame = createLabFrame(device);
  const prog = raster
    ? createTemporalUpscalerRasterProgram(frame, 'spatial')
    : createTemporalUpscalerProgram(frame, 'spatial');
  const textures: Texture[] = [];
  const scene = createLabSurface(device, textures, opts.width, opts.height, 'rgba16float', raster);
  const dec = createLabSurface(
    device,
    textures,
    opts.width,
    opts.height,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decision,
    raster,
  );
  const spatial = createLabSurface(
    device,
    textures,
    opts.width,
    opts.height,
    TEMPORAL_UPSCALER_ANALYSIS_FORMATS.spatial,
    raster,
  );
  writeLabSurface(device, scene, (x, y) => {
    const v = opts.sceneLuma(x, y);
    return [v, v, v, 1];
  });
  writeLabSurface(device, dec, (x, y) => [0, 0, 0, (opts.masked?.(x, y) ?? true) ? 1 / 255 : 0]);

  const pf = new Float32Array(TEMPORAL_UPSCALER_PARAMS_BYTES / 4);
  const pu = new Uint32Array(pf.buffer);
  pf[4] = opts.width;
  pf[5] = opts.height;
  pu[11] = packTemporalUpscalerSecondaryAndQualityWord(
    false,
    opts.updateQuality ?? 'epic',
    opts.spatialAaQuality ?? 2,
    16,
  );
  pf[22] = 1.0;
  pf[80] = 1.0;
  const paramsBuf = device
    .createBuffer({ size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pf.buffer)).unwrap();

  try {
    const bg = device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          { binding: 0, resource: { kind: 'textureView', value: scene.view } },
          { binding: 1, resource: { kind: 'textureView', value: dec.view } },
          { binding: 2, resource: { kind: 'sampler', value: prog.sampler } },
          { binding: 3, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          ...(raster
            ? []
            : [{ binding: 4, resource: { kind: 'textureView' as const, value: spatial.view } }]),
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    if (raster) {
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: spatial.view, loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(
        prog.pipeline as ReturnType<typeof createTemporalUpscalerRasterProgram>['pipeline'],
      );
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
    } else {
      const pass = enc.beginComputePass();
      pass.setPipeline(
        prog.pipeline as ReturnType<typeof createTemporalUpscalerProgram>['pipeline'],
      );
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(opts.width / 8), Math.ceil(opts.height / 8), 1);
      pass.end();
    }
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const rb = await readLabSurface(device, spatial);
    return {
      at: (x: number, y: number) => {
        const o = (y * opts.width + x) * 4;
        const bx = rb.rawBytes[o] ?? 0;
        const by = rb.rawBytes[o + 1] ?? 0;
        return {
          offsetX: decodeSpatialAaByte(bx),
          offsetY: decodeSpatialAaByte(by),
          byteX: bx,
          byteY: by,
          noise: rb.floats[o + 2] ?? 0,
        };
      },
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const t of textures) device.destroyTexture(t).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
  }
}

export async function runStage234ResolveLab(
  device: RhiDevice,
  opts: {
    readonly outW: number;
    readonly outH: number;
    readonly histW: number;
    readonly histH: number;
    readonly exposure?: number;
    readonly historyPixel: (x: number, y: number) => readonly [number, number, number, number];
  },
): Promise<{
  readonly at: (x: number, y: number) => readonly [number, number, number, number];
  readonly u16At: (x: number, y: number) => readonly [number, number, number, number];
  readonly floats: Float32Array;
  readonly rawU16: Uint16Array;
}> {
  const frame = createLabFrame(device);
  const prog = createTemporalUpscalerProgram(frame, 'resolve');
  const textures: Texture[] = [];
  const src = createLabSurface(device, textures, opts.histW, opts.histH, 'rgba16float');
  const dst = createLabSurface(device, textures, opts.outW, opts.outH, 'rgba16float');
  writeLabSurface(device, src, opts.historyPixel);

  const pf = new Float32Array(TEMPORAL_UPSCALER_PARAMS_BYTES / 4);
  pf[14] = opts.outW;
  pf[15] = opts.outH;
  pf[19] = opts.histW / Math.max(1, opts.outW);
  pf[22] = opts.exposure ?? 1.0;
  pf[80] = 1.0;
  const paramsBuf = device
    .createBuffer({ size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pf.buffer)).unwrap();

  try {
    const bg = device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          { binding: 0, resource: { kind: 'textureView', value: src.view } },
          { binding: 1, resource: { kind: 'sampler', value: prog.sampler } },
          { binding: 2, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          { binding: 3, resource: { kind: 'textureView', value: dst.view } },
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    const pass = enc.beginComputePass();
    pass.setPipeline(prog.pipeline as ReturnType<typeof createTemporalUpscalerProgram>['pipeline']);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(opts.outW / 8), Math.ceil(opts.outH / 8), 1);
    pass.end();
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const rb = await readLabSurface(device, dst);
    return {
      floats: rb.floats,
      rawU16: rb.rawU16,
      u16At: (x: number, y: number) => {
        const o = (y * opts.outW + x) * 4;
        return [
          rb.rawU16[o] ?? 0,
          rb.rawU16[o + 1] ?? 0,
          rb.rawU16[o + 2] ?? 0,
          rb.rawU16[o + 3] ?? 0,
        ] as const;
      },
      at: (x: number, y: number) => {
        const o = (y * opts.outW + x) * 4;
        return [
          rb.floats[o] ?? 0,
          rb.floats[o + 1] ?? 0,
          rb.floats[o + 2] ?? 0,
          rb.floats[o + 3] ?? 0,
        ];
      },
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const t of textures) device.destroyTexture(t).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
  }
}

export interface DownstreamStageOutputSummary {
  readonly pass: string;
  readonly binding: number;
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly consumedBy: readonly string[];
  readonly id: string;
}

export interface HostFrameDownstreamAudit {
  readonly grid: TemporalUpscalerFrameDiagnosticGrid;
  readonly stages: readonly DownstreamStageOutputSummary[];
  readonly spatialStageCount: number;
  readonly metaFormat: string | null;
  readonly metaWidth: number | null;
  readonly metaBinding: number | null;
  readonly metaBytes: Uint8Array | null;
  readonly halfWidth: number | null;
  readonly halfHeight: number | null;
  readonly halfRgba: Float32Array | null;
  readonly halfCenterR: number | null;
  readonly halfBottomR: number | null;
}

function collectTemporalUpscalerDownstreamStageRows(m: ReturnType<typeof buildFrameModel>) {
  const shadersOf = (w: (typeof m.works)[number]) =>
    w.pipeline.shaders.map((s) => s.entryPoint).join(',');
  const itemOf = (id: string | null) => m.resources.find((r) => r.resourceId === id);
  const locOf = (resourceId: string | null, binding: number) => {
    const obj = itemOf(resourceId);
    const descObj = obj?.descriptor as
      | { sourceHandleId?: string; textureHandleId?: string }
      | undefined;
    const parentId = String(
      descObj?.sourceHandleId ?? descObj?.textureHandleId ?? obj?.resourceId ?? resourceId ?? '',
    );
    const tex = itemOf(parentId);
    const d = (
      tex?.descriptor as { desc?: { size?: unknown; format?: string; label?: string } } | undefined
    )?.desc;
    const sz = d?.size as readonly number[] | { width?: number; height?: number } | undefined;
    const w = Array.isArray(sz) ? Number(sz[0] ?? 1) : Number(sz?.width ?? 1);
    const h = Array.isArray(sz) ? Number(sz[1] ?? 1) : Number(sz?.height ?? 1);
    return { id: parentId, binding, width: w, height: h, format: String(d?.format ?? '') };
  };
  const temporalUpscalerWorks = m.works.filter((w) =>
    /temporal_upscaler_reconstruct|temporal_upscaler_resolve|temporal_upscaler_spatial/.test(
      shadersOf(w),
    ),
  );
  const spatialStageCount = temporalUpscalerWorks.filter((w) =>
    shadersOf(w).includes('temporal_upscaler_spatial'),
  ).length;
  const lastTemporalUpscalerWorkIdx = temporalUpscalerWorks.at(-1)?.workIndex ?? -1;
  const afterWorks = m.works.filter((w) => w.workIndex > lastTemporalUpscalerWorkIdx);
  const usesOf = (targetId: string) =>
    afterWorks
      .filter((w) => w.bindings.some((b) => locOf(b.resourceId, b.binding).id === targetId))
      .map(shadersOf);
  const rows: Array<DownstreamStageOutputSummary & { readonly workIndex: number }> = [];
  for (const w of temporalUpscalerWorks) {
    const pass = shadersOf(w);
    for (const b of w.bindings) {
      if (b.access === 'write' || b.access === 'read-write') {
        const info = locOf(b.resourceId, b.binding);
        rows.push({ ...info, pass, workIndex: w.workIndex, consumedBy: usesOf(info.id) });
      }
    }
    const attIds = w.attachments?.colorViewHandleIds ?? [];
    for (let aIdx = 0; aIdx < attIds.length; aIdx++) {
      const att = attIds[aIdx];
      if (att) {
        const info = locOf(att, -(aIdx + 1));
        rows.push({ ...info, pass, workIndex: w.workIndex, consumedBy: usesOf(info.id) });
      }
    }
  }
  return { rows, spatialStageCount };
}

function decodeCapturedHalfColorReadback(
  expectedOutputWidth: number,
  nonSpatial: ReadonlyArray<DownstreamStageOutputSummary & { readonly workIndex: number }>,
  readRes: ReadonlyArray<{
    readonly ok: boolean;
    readonly value?: {
      readonly width?: number;
      readonly height?: number;
      readonly bytesPerRow?: number;
      readonly bytes: Uint8Array;
    };
  }>,
) {
  const expectedHalfW = Math.max(1, Math.floor(expectedOutputWidth / 2));
  const halfIdx = nonSpatial.findIndex(
    (r) => r.format === 'rgba16float' && r.width === expectedHalfW,
  );
  const halfRec = halfIdx >= 0 ? nonSpatial[halfIdx] : undefined;
  const halfRead = halfIdx >= 0 ? readRes[halfIdx] : undefined;
  if (!halfRec || !halfRead?.ok || !halfRead.value) {
    return {
      halfWidth: null,
      halfHeight: null,
      halfRgba: null,
      halfCenterR: null,
      halfBottomR: null,
    };
  }
  const hv = halfRead.value;
  const hw = hv.width ?? halfRec.width;
  const hh = hv.height ?? halfRec.height;
  const stride = hv.bytesPerRow ?? hw * 8;
  const dv = new DataView(hv.bytes.buffer, hv.bytes.byteOffset, hv.bytes.byteLength);
  const out = new Float32Array(hw * hh * 4);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < hw; x++) {
      const off = y * stride + x * 8;
      const dst = (y * hw + x) * 4;
      out[dst] = halfFloat.f16ToF32(dv.getUint16(off, true));
      out[dst + 1] = halfFloat.f16ToF32(dv.getUint16(off + 2, true));
      out[dst + 2] = halfFloat.f16ToF32(dv.getUint16(off + 4, true));
      out[dst + 3] = halfFloat.f16ToF32(dv.getUint16(off + 6, true));
    }
  }
  return {
    halfWidth: hw,
    halfHeight: hh,
    halfRgba: out,
    halfCenterR: out[((hh >> 1) * hw + (hw >> 1)) * 4] ?? 0,
    halfBottomR: out[out.length - 4] ?? 0,
  };
}

export async function captureHostFrameWithDownstreamAudit(
  native: GPUDevice,
  recorder: RecorderAttachment,
  expectedOutputWidth: number,
  renderStep: () => void,
): Promise<HostFrameDownstreamAudit> {
  await native.queue.onSubmittedWorkDone();
  const pending = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  renderStep();
  await native.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const tape = decodeTape((await pending).unwrap().bytes).unwrap();
  const gpuLike = (globalThis as unknown as { navigator: { gpu: GPU } }).navigator.gpu;
  const opened = (await openReplayOnGpu(tape, gpuLike)).unwrap();
  try {
    const replay = opened.replay;
    const grid = await replayTemporalUpscalerDiagnosticGrid(tape, replay);
    const { rows, spatialStageCount } = collectTemporalUpscalerDownstreamStageRows(
      buildFrameModel(tape),
    );

    const nonSpatial = rows.filter((r) => !r.pass.includes('temporal_upscaler_spatial'));
    const readReqs = nonSpatial.map((r) => ({ resourceId: r.id, workIndex: r.workIndex }));
    const readRes = readReqs.length > 0 ? (await replay.readAtWorks(readReqs)).unwrap() : [];

    const metaIdx = nonSpatial.findIndex(
      (r) => r.pass.includes('temporal_upscaler_reconstruct') && r.format === 'rgba8unorm',
    );
    let metaFormat: string | null = null;
    let metaWidth: number | null = null;
    let metaBinding: number | null = null;
    let metaBytes: Uint8Array | null = null;
    const metaRec = metaIdx >= 0 ? nonSpatial[metaIdx] : undefined;
    const metaRead = metaIdx >= 0 ? readRes[metaIdx] : undefined;
    if (metaRec && metaRead?.ok) {
      const mv = metaRead.value;
      const mw = mv.width ?? metaRec.width;
      const mh = mv.height ?? metaRec.height;
      const stride = mv.bytesPerRow ?? mw * 4;
      const tight = new Uint8Array(mw * mh * 4);
      for (let y = 0; y < mh; y++) {
        tight.set(mv.bytes.subarray(y * stride, y * stride + mw * 4), y * mw * 4);
      }
      metaFormat = mv.format ?? metaRec.format;
      metaWidth = mw;
      metaBinding = metaRec.binding;
      metaBytes = tight;
    }

    const { halfWidth, halfHeight, halfRgba, halfCenterR, halfBottomR } =
      decodeCapturedHalfColorReadback(expectedOutputWidth, nonSpatial, readRes);

    return {
      grid,
      stages: rows,
      spatialStageCount,
      metaFormat,
      metaWidth,
      metaBinding,
      metaBytes,
      halfWidth,
      halfHeight,
      halfRgba,
      halfCenterR,
      halfBottomR,
    };
  } finally {
    opened.dispose();
  }
}

export function evaluateMitchell2xHalfRedAccuracy(
  historyRgba: Float32Array,
  outputSize: number,
  observedHalfRgba: Float32Array,
): {
  readonly mae: number;
  readonly maxDiff: number;
  readonly badOver0p1: number;
} {
  const histSize = outputSize * 2;
  const halfSize = Math.floor(outputSize / 2);
  const k = [-5 / 144, 77 / 144, 77 / 144, -5 / 144] as const;
  const resolvedRed = new Float64Array(outputSize * outputSize);
  for (let y = 0; y < outputSize; y++) {
    for (let x = 0; x < outputSize; x++) {
      let den = 0;
      let num = 0;
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (let j = 0; j < 4; j++) {
        for (let i = 0; i < 4; i++) {
          const ax = Math.min(histSize - 1, Math.max(0, 2 * x + i - 1));
          const by = Math.min(histSize - 1, Math.max(0, 2 * y + j - 1));
          const p = 4 * (histSize * by + ax);
          const r = historyRgba[p] ?? 0;
          const g = historyRgba[p + 1] ?? 0;
          const b = historyRgba[p + 2] ?? 0;
          const w = (k[i] ?? 0) * (k[j] ?? 0) * Math.max(1e-4, 1 / (4 + r + 2 * g + b));
          den += w;
          num += w * r;
          lo = Math.min(lo, r);
          hi = Math.max(hi, r);
        }
      }
      resolvedRed[y * outputSize + x] = Math.min(hi, Math.max(lo, num / den));
    }
  }
  let sumDiff = 0;
  let maxDiff = 0;
  let badOver0p1 = 0;
  const totalHalfPx = halfSize * halfSize;
  for (let hy = 0; hy < halfSize; hy++) {
    for (let hx = 0; hx < halfSize; hx++) {
      const p00 = 2 * hy * outputSize + 2 * hx;
      const wanted =
        ((resolvedRed[p00] ?? 0) +
          (resolvedRed[p00 + 1] ?? 0) +
          (resolvedRed[p00 + outputSize] ?? 0) +
          (resolvedRed[p00 + outputSize + 1] ?? 0)) *
        0.25;
      const seen = observedHalfRgba[(hy * halfSize + hx) * 4] ?? 0;
      const diff = Math.abs(seen - wanted);
      sumDiff += diff;
      if (diff > maxDiff) maxDiff = diff;
      if (diff > 0.1) badOver0p1 += 1;
    }
  }
  return {
    mae: sumDiff / Math.max(1, totalHalfPx),
    maxDiff,
    badOver0p1,
  };
}
