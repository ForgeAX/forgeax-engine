import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  decodeTape,
  openReplayOnGpu,
  type RecorderAttachment,
  replayTemporalUpscalerDiagnosticGrid,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import {
  buildTemporalUpscalerFeatureFlagsMask,
  computeTemporalUpscalerPrevAtomicBufferBytes,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { half, unhalf } from './temporal-upscaler-feedback';
import {
  createTemporalUpscalerClearPrevProgram,
  createTemporalUpscalerProgram,
  createTemporalUpscalerRasterProgram,
  flickerTerms,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
  type TemporalUpscalerStage,
  temporalUpscalerStageStorageBindings,
  temporalUpscalerStageWorkgroupSize,
} from './temporal-upscaler-program.fixture';
import type { BindGroup, RhiDevice, Texture, TextureView } from './test-rhi-types.fixture';

interface TestTex {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba16float' | 'rgba8unorm';
}

interface IndependentLayoutOracleInput {
  readonly mask: number;
  readonly inW: number;
  readonly inH: number;
  readonly prevInW: number;
  readonly prevInH: number;
  readonly outW: number;
  readonly outH: number;
  readonly prevTexW: number;
  readonly prevTexH: number;
  readonly histW: number;
  readonly histH: number;
  readonly jitterUv: readonly [number, number];
  readonly prevJitterUv: readonly [number, number];
  readonly analyzePixel: readonly [number, number];
  readonly reconstructHistPixel: readonly [number, number];
  readonly analyzeMotionUv: readonly [number, number];
  readonly reconstructMotionUv: readonly [number, number];
}

function computeIndependentAddressingOracle(cfg: IndependentLayoutOracleInput) {
  const inputDilatedPrev = (cfg.mask & 1) !== 0;
  const prevExtentW = inputDilatedPrev ? Math.max(1, cfg.prevInW) : cfg.prevTexW;
  const prevExtentH = inputDilatedPrev ? Math.max(1, cfg.prevInH) : cfg.prevTexH;
  const velScaleW = inputDilatedPrev ? cfg.outW : cfg.prevTexW;
  const velScaleH = inputDilatedPrev ? cfg.outH : cfg.prevTexH;
  const appliedPrevJitterX = inputDilatedPrev ? cfg.prevJitterUv[0] : 0;
  const appliedPrevJitterY = inputDilatedPrev ? cfg.prevJitterUv[1] : 0;

  const evalTap = (prevUvX: number, prevUvY: number) => {
    const posX = (prevUvX + appliedPrevJitterX) * prevExtentW - 0.5;
    const posY = (prevUvY + appliedPrevJitterY) * prevExtentH - 0.5;
    const baseX = Math.floor(posX);
    const baseY = Math.floor(posY);
    const nearX = posX - baseX >= 0.5 ? 1 : 0;
    const nearY = posY - baseY >= 0.5 ? 1 : 0;
    const clampX = (v: number) => Math.min(prevExtentW - 1, Math.max(0, v));
    const clampY = (v: number) => Math.min(prevExtentH - 1, Math.max(0, v));
    return {
      pos: [posX, posY] as const,
      base: [baseX, baseY] as const,
      nearest: [clampX(baseX + nearX), clampY(baseY + nearY)] as const,
      taps: [
        [clampX(baseX), clampY(baseY)],
        [clampX(baseX + 1), clampY(baseY)],
        [clampX(baseX), clampY(baseY + 1)],
        [clampX(baseX + 1), clampY(baseY + 1)],
      ] as const,
    };
  };

  const analyzeUvX = (cfg.analyzePixel[0] + 0.5) / cfg.inW;
  const analyzeUvY = (cfg.analyzePixel[1] + 0.5) / cfg.inH;
  const analyzePrevUvX = analyzeUvX - cfg.analyzeMotionUv[0];
  const analyzePrevUvY = analyzeUvY - cfg.analyzeMotionUv[1];

  const reconUvX = (cfg.reconstructHistPixel[0] + 0.5) / cfg.histW;
  const reconUvY = (cfg.reconstructHistPixel[1] + 0.5) / cfg.histH;
  const reconPrevUvX = reconUvX - cfg.reconstructMotionUv[0];
  const reconPrevUvY = reconUvY - cfg.reconstructMotionUv[1];

  return {
    inputDilatedPrev,
    prevExtent: [prevExtentW, prevExtentH] as const,
    velScale: [velScaleW, velScaleH] as const,
    appliedPrevJitter: [appliedPrevJitterX, appliedPrevJitterY] as const,
    analyzePrevUv: [analyzePrevUvX, analyzePrevUvY] as const,
    reconstructPrevUv: [reconPrevUvX, reconPrevUvY] as const,
    analyze: evalTap(analyzePrevUvX, analyzePrevUvY),
    reconstruct: evalTap(reconPrevUvX, reconPrevUvY),
  };
}

function makeGpuTex(
  device: RhiDevice,
  pool: TestTex[],
  label: string,
  width: number,
  height: number,
  format: TestTex['format'],
  execution: 'compute' | 'raster',
): TestTex {
  const texture = device
    .createTexture({
      label,
      size: { width, height },
      format,
      usage: 1 | 2 | 4 | (execution === 'compute' ? 8 : 16),
    })
    .unwrap();
  const entry: TestTex = {
    texture,
    view: device.createTextureView(texture, {}).unwrap(),
    width,
    height,
    format,
  };
  pool.push(entry);
  return entry;
}

function uploadGpuTex(device: RhiDevice, target: TestTex, rgbaValues: readonly number[]): void {
  const bpp = target.format === 'rgba16float' ? 8 : 4;
  const data =
    target.format === 'rgba16float'
      ? new Uint16Array(rgbaValues.map(half))
      : new Uint8Array(rgbaValues.map((v) => Math.max(0, Math.min(255, Math.round(v * 255)))));
  device.queue
    .writeTexture(
      { texture: target.texture },
      data,
      { bytesPerRow: target.width * bpp, rowsPerImage: target.height },
      { width: target.width, height: target.height },
    )
    .unwrap();
}

async function readGpuTex(device: RhiDevice, target: TestTex): Promise<Float32Array> {
  const bpp = target.format === 'rgba16float' ? 8 : 4;
  const rowBytes = Math.ceil((target.width * bpp) / 256) * 256;
  const buf = device
    .createBuffer({ label: `${target.format}.read`, size: rowBytes * target.height, usage: 1 | 8 })
    .unwrap();
  try {
    const enc = device.createCommandEncoder().unwrap();
    enc.copyTextureToBuffer(
      { texture: target.texture },
      { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: target.height },
      { width: target.width, height: target.height },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();
    const mapped = (await buf.mapAsync(1)).unwrap();
    const raw = mapped.getMappedRange().unwrap().slice(0);
    mapped.unmap();
    const out = new Float32Array(target.width * target.height * 4);
    for (let y = 0; y < target.height; y++) {
      const off = y * rowBytes;
      if (target.format === 'rgba16float') {
        const u16 = new Uint16Array(raw, off, target.width * 4);
        for (let i = 0; i < u16.length; i++) out[y * target.width * 4 + i] = unhalf(u16[i] ?? 0);
      } else {
        const u8 = new Uint8Array(raw, off, target.width * 4);
        for (let i = 0; i < u8.length; i++) out[y * target.width * 4 + i] = (u8[i] ?? 0) / 255;
      }
    }
    return out;
  } finally {
    device.destroyBuffer(buf).unwrap();
  }
}

function buildAddressingParamsBuffer(opts: {
  readonly inW: number;
  readonly inH: number;
  readonly prevInW: number;
  readonly prevInH: number;
  readonly outW: number;
  readonly outH: number;
  readonly histScale?: number;
  readonly jitterUv?: readonly [number, number];
  readonly prevJitterUv?: readonly [number, number];
  readonly mask: number;
  readonly hasSecondary?: boolean;
  readonly hasCoverage?: boolean;
}): Uint8Array {
  const buf = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  const jx = opts.jitterUv?.[0] ?? 0;
  const jy = opts.jitterUv?.[1] ?? 0;
  const pjx = opts.prevJitterUv?.[0] ?? 0;
  const pjy = opts.prevJitterUv?.[1] ?? 0;
  f32.set([jx, jy, pjx, pjy, opts.inW, opts.inH, opts.prevInW, opts.prevInH]);
  u32[8] = 1;
  u32[9] = 1;
  u32[10] = 4;
  u32[11] = opts.hasSecondary ? 1 : 0;
  u32[12] = opts.hasCoverage ? 1 : 0;
  f32[13] = 1 / 60;
  f32[14] = opts.outW;
  f32[15] = opts.outH;
  f32[16] = 0.001;
  f32[19] = opts.histScale ?? 1;
  const ft = flickerTerms(1 / 60, opts.inW);
  f32[20] = ft.invThreshold;
  f32[21] = ft.invMaxParallax;
  f32[22] = 1.0;
  f32[23] = 1.0;
  for (const base of [24, 40, 60]) {
    for (let i = 0; i < 4; i++) f32[base + i * 5] = 1;
  }
  f32.set([0, 0.1, -1, 0], 56);
  u32[78] = opts.mask >>> 0;
  f32[80] = 1.0;
  f32[81] = 1.0;
  f32[82] = 1.0;
  return new Uint8Array(buf);
}

interface ProbeCaseConfig {
  readonly execution: 'compute' | 'raster';
  readonly inW: number;
  readonly inH: number;
  readonly prevInW?: number;
  readonly prevInH?: number;
  readonly outW: number;
  readonly outH: number;
  readonly histScale?: 1 | 2;
  readonly mask: number;
  readonly jitterUv?: readonly [number, number];
  readonly prevJitterUv?: readonly [number, number];
  readonly motionUv?: readonly [number, number];
  readonly fillDilated?: (x: number, y: number) => readonly [number, number, number, number];
  readonly fillPrevGuide?: (x: number, y: number) => readonly [number, number, number, number];
  readonly fillPrevMoire?: (x: number, y: number) => readonly [number, number, number, number];
  readonly fillPrevTemporal: (x: number, y: number) => readonly [number, number, number, number];
}

function encodeProbeCompute(
  device: RhiDevice,
  frame: RenderPipelineFrame,
  enc: ReturnType<RhiDevice['createCommandEncoder']> extends { unwrap(): infer T } ? T : never,
  inW: number,
  inH: number,
  histW: number,
  histH: number,
  leanRecon: boolean,
  paramsBuf: ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never,
  prevAtomicsBuf: ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never,
  reprojFieldBuf: ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never,
  sceneTemporalInput: TestTex,
  dilatedOut: TestTex,
  dilateEdgeOut: TestTex,
  analyzeReads: TestTex[],
  analyzeWrites: TestTex[],
  reconReads: TestTex[],
  reconWrites: TestTex[],
): void {
  const pClear = createTemporalUpscalerClearPrevProgram(frame);
  const pDilate = createTemporalUpscalerProgram(frame, 'dilate');
  const pAnalyze = createTemporalUpscalerProgram(frame, 'analyze');
  const pRecon = createTemporalUpscalerProgram(frame, 'reconstruct', false, false, leanRecon);
  const mkBg = (
    stage: TemporalUpscalerStage,
    prog: ReturnType<typeof createTemporalUpscalerProgram>,
    reads: TestTex[],
    writes: TestTex[],
  ): BindGroup =>
    device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          ...reads.map((r, i) => ({
            binding: i,
            resource: { kind: 'textureView' as const, value: r.view },
          })),
          { binding: reads.length, resource: { kind: 'sampler', value: prog.sampler } },
          {
            binding: reads.length + 1,
            resource: { kind: 'buffer', value: { buffer: paramsBuf } },
          },
          ...writes.map((w, i) => ({
            binding: reads.length + 2 + i,
            resource: { kind: 'textureView' as const, value: w.view },
          })),
          ...temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, reprojFieldBuf),
        ],
      })
      .unwrap();

  const p0 = enc.beginComputePass({ label: 'temporal-upscaler-clear-prev-textures' });
  p0.setPipeline(pClear.pipeline);
  p0.setBindGroup(
    0,
    device
      .createBindGroup({
        layout: pClear.layout,
        entries: [
          { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
        ],
      })
      .unwrap(),
  );
  p0.dispatchWorkgroups(Math.ceil(inW / 8), Math.ceil(inH / 8));
  p0.end();

  const p1 = enc.beginComputePass({ label: 'temporal-upscaler-dilate' });
  p1.setPipeline(pDilate.pipeline);
  p1.setBindGroup(0, mkBg('dilate', pDilate, [sceneTemporalInput], [dilatedOut, dilateEdgeOut]));
  p1.dispatchWorkgroups(Math.ceil(inW / 8), Math.ceil(inH / 8));
  p1.end();

  const p2 = enc.beginComputePass({ label: 'temporal-upscaler-analyze' });
  const gA = temporalUpscalerStageWorkgroupSize('analyze');
  p2.setPipeline(pAnalyze.pipeline);
  p2.setBindGroup(0, mkBg('analyze', pAnalyze, analyzeReads, analyzeWrites));
  p2.dispatchWorkgroups(Math.ceil(inW / gA), Math.ceil(inH / gA));
  p2.end();

  const p3 = enc.beginComputePass({ label: 'temporal-upscaler-reconstruct' });
  p3.setPipeline(pRecon.pipeline);
  p3.setBindGroup(0, mkBg('reconstruct', pRecon, reconReads, reconWrites));
  p3.dispatchWorkgroups(Math.ceil(histW / (leanRecon ? 16 : 8)), Math.ceil(histH / 8));
  p3.end();
}

function encodeProbeRaster(
  device: RhiDevice,
  frame: RenderPipelineFrame,
  enc: ReturnType<RhiDevice['createCommandEncoder']> extends { unwrap(): infer T } ? T : never,
  inW: number,
  inH: number,
  histW: number,
  histH: number,
  paramsBuf: ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never,
  analyzeReads: TestTex[],
  analyzeWrites: TestTex[],
  reconReads: TestTex[],
  reconWrites: TestTex[],
): void {
  const runRaster = (
    stage: TemporalUpscalerStage,
    reads: TestTex[],
    writes: TestTex[],
    w: number,
    h: number,
  ) => {
    const prog = createTemporalUpscalerRasterProgram(frame, stage);
    const bg = device
      .createBindGroup({
        layout: prog.layout,
        entries: [
          ...reads.map((r, i) => ({
            binding: i,
            resource: { kind: 'textureView' as const, value: r.view },
          })),
          { binding: reads.length, resource: { kind: 'sampler', value: prog.sampler } },
          {
            binding: reads.length + 1,
            resource: { kind: 'buffer', value: { buffer: paramsBuf } },
          },
        ],
      })
      .unwrap();
    const rp = enc.beginRenderPass({
      colorAttachments: writes.map((t) => ({
        view: t.view,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      })),
    });
    rp.setViewport(0, 0, w, h, 0, 1);
    rp.setScissorRect(0, 0, w, h);
    rp.setPipeline(prog.pipeline);
    rp.setBindGroup(0, bg);
    rp.draw(3);
    rp.end();
  };
  runRaster('analyze', analyzeReads, analyzeWrites, inW, inH);
  runRaster('reconstruct', reconReads, reconWrites, histW, histH);
}

function fillGridRgba(
  w: number,
  h: number,
  fn: (x: number, y: number) => readonly [number, number, number, number],
): number[] {
  const arr: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = fn(x, y);
      arr.push(t[0], t[1], t[2], t[3]);
    }
  }
  return arr;
}

async function runAnalyzeAndReconstructProbe(device: RhiDevice, cfg: ProbeCaseConfig) {
  const frame: RenderPipelineFrame = {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) => webgpu.createShaderModuleImmediate(device, d),
      },
    },
  };
  const histScale = cfg.histScale ?? 1;
  const histW = cfg.outW * histScale;
  const histH = cfg.outH * histScale;
  const prevInW = cfg.prevInW ?? cfg.inW;
  const prevInH = cfg.prevInH ?? cfg.inH;
  const prevTexW = (cfg.mask & 1) !== 0 ? cfg.outW : histW;
  const prevTexH = (cfg.mask & 1) !== 0 ? cfg.outH : histH;
  const pool: TestTex[] = [];
  const paramsBuf = device
    .createBuffer({ label: 'addr.params', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const prevAtomicsWords = Math.ceil(cfg.inW / 8) * Math.ceil(cfg.inH / 8) * 64 * 2;
  const prevAtomicsBuf = device
    .createBuffer({
      label: 'addr.prevAtomics',
      size: Math.max(8, prevAtomicsWords * 4),
      usage: 128 | 8 | 4,
    })
    .unwrap();
  const reprojFieldBuf = device
    .createBuffer({
      label: 'addr.reprojField',
      size: Math.max(16, cfg.inW * cfg.inH * 16),
      usage: 128 | 8 | 4,
    })
    .unwrap();

  try {
    const mk = (label: string, w: number, h: number, fmt: TestTex['format']) =>
      makeGpuTex(device, pool, label, w, h, fmt, cfg.execution);

    const curDepthEnc = Math.log2(1 + 2.0);
    const defaultMotion = cfg.motionUv ?? [0, 0];
    const guideG = 0.8 / (0.8 + 0.17);
    const scene = mk('scene', cfg.inW, cfg.inH, 'rgba16float');
    const sceneTemporalIn = mk('sceneTemporalIn', cfg.inW, cfg.inH, 'rgba16float');
    const dilated = mk('dilated', cfg.inW, cfg.inH, 'rgba16float');
    const dilateEdge = mk('dilateEdge', cfg.inW, cfg.inH, 'rgba8unorm');
    const prevGuide = mk('prevGuide', cfg.outW, cfg.outH, 'rgba16float');
    const prevMoire = mk('prevMoire', cfg.outW, cfg.outH, 'rgba16float');
    const prevTemporal = mk('prevTemporal', prevTexW, prevTexH, 'rgba16float');
    const coverage = mk('coverage', cfg.outW, cfg.outH, 'rgba16float');
    const secondary = mk('secondary', cfg.outW, cfg.outH, 'rgba8unorm');
    const decision = mk('decision', cfg.inW, cfg.inH, 'rgba8unorm');
    const spatial = mk('spatial', cfg.inW, cfg.inH, 'rgba8unorm');
    const prevColor = mk('prevColor', histW, histH, 'rgba16float');
    const prevMeta = mk('prevMeta', histW, histH, 'rgba8unorm');
    const resColor = mk('resColor', histW, histH, 'rgba16float');
    const resMeta = mk('resMeta', histW, histH, 'rgba8unorm');

    const inputGcs = mk('inputGcs', cfg.inW, cfg.inH, 'rgba16float');
    const historyGcs = mk('historyGcs', cfg.inW, cfg.inH, 'rgba16float');
    const moireOut = mk('moireOut', cfg.inW, cfg.inH, 'rgba16float');
    const decimateOut = mk('decimateOut', cfg.inW, cfg.inH, 'rgba8unorm');
    const colorOut = mk('colorOut', histW, histH, 'rgba16float');
    const tempOut = mk('tempOut', histW, histH, 'rgba16float');
    const metaOut = mk('metaOut', histW, histH, 'rgba8unorm');

    uploadGpuTex(
      device,
      scene,
      fillGridRgba(cfg.inW, cfg.inH, () => [0.1, 0.1, 0.1, 1]),
    );
    const temporalData = fillGridRgba(
      cfg.inW,
      cfg.inH,
      cfg.fillDilated ?? (() => [defaultMotion[0], defaultMotion[1], curDepthEnc, 0]),
    );
    uploadGpuTex(device, sceneTemporalIn, temporalData);
    uploadGpuTex(device, dilated, temporalData);
    uploadGpuTex(
      device,
      dilateEdge,
      fillGridRgba(cfg.inW, cfg.inH, () => [1, 0, 0, 0]),
    );
    uploadGpuTex(
      device,
      prevGuide,
      fillGridRgba(cfg.outW, cfg.outH, cfg.fillPrevGuide ?? (() => [guideG, guideG, guideG, 0.5])),
    );
    uploadGpuTex(
      device,
      prevMoire,
      fillGridRgba(cfg.outW, cfg.outH, cfg.fillPrevMoire ?? (() => [guideG, 0.5, 0, 0])),
    );
    uploadGpuTex(
      device,
      decision,
      fillGridRgba(cfg.inW, cfg.inH, () => [1, 1, 0, 0]),
    );
    uploadGpuTex(
      device,
      spatial,
      fillGridRgba(cfg.inW, cfg.inH, () => [0, 0, 0, 0]),
    );
    uploadGpuTex(
      device,
      prevColor,
      fillGridRgba(histW, histH, () => [0.8, 0.8, 0.8, 1]),
    );
    uploadGpuTex(
      device,
      prevMeta,
      fillGridRgba(histW, histH, () => [0.9, 0, 0, 1]),
    );
    uploadGpuTex(
      device,
      secondary,
      fillGridRgba(cfg.outW, cfg.outH, () => [0, 0, 0, 0]),
    );
    uploadGpuTex(
      device,
      coverage,
      fillGridRgba(cfg.outW, cfg.outH, () => [0, 0, -1, 0]),
    );
    uploadGpuTex(device, prevTemporal, fillGridRgba(prevTexW, prevTexH, cfg.fillPrevTemporal));

    const paramsBytes = buildAddressingParamsBuffer({
      inW: cfg.inW,
      inH: cfg.inH,
      prevInW,
      prevInH,
      outW: cfg.outW,
      outH: cfg.outH,
      histScale,
      jitterUv: cfg.jitterUv,
      prevJitterUv: cfg.prevJitterUv,
      mask: cfg.mask,
      hasSecondary: (cfg.mask & 1) === 0,
      hasCoverage: false,
    });
    device.queue.writeBuffer(paramsBuf, 0, paramsBytes).unwrap();

    const analyzeReads = [scene, dilated, prevGuide, prevMoire, prevTemporal, coverage, dilateEdge];
    const analyzeWrites = [inputGcs, historyGcs, moireOut, decimateOut];
    const reconReads = [
      scene,
      dilated,
      prevColor,
      prevTemporal,
      prevMeta,
      decision,
      secondary,
      coverage,
      spatial,
      resColor,
      resMeta,
      dilateEdge,
    ];
    const leanRecon = cfg.execution === 'compute' && (cfg.mask & 1) !== 0;
    const reconWrites = leanRecon ? [colorOut, metaOut] : [colorOut, tempOut, metaOut];

    const enc = device.createCommandEncoder().unwrap();
    if (cfg.execution === 'compute') {
      encodeProbeCompute(
        device,
        frame,
        enc,
        cfg.inW,
        cfg.inH,
        histW,
        histH,
        leanRecon,
        paramsBuf,
        prevAtomicsBuf,
        reprojFieldBuf,
        sceneTemporalIn,
        dilated,
        dilateEdge,
        analyzeReads,
        analyzeWrites,
        reconReads,
        reconWrites,
      );
    } else {
      encodeProbeRaster(
        device,
        frame,
        enc,
        cfg.inW,
        cfg.inH,
        histW,
        histH,
        paramsBuf,
        analyzeReads,
        analyzeWrites,
        reconReads,
        reconWrites,
      );
    }

    device.queue.submit([enc.finish().unwrap()]).unwrap();
    return {
      historyGcs: await readGpuTex(device, historyGcs),
      moireOut: await readGpuTex(device, moireOut),
      colorOut: await readGpuTex(device, colorOut),
      metaOut: await readGpuTex(device, metaOut),
    };
  } finally {
    for (const t of pool) device.destroyTexture(t.texture).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(prevAtomicsBuf).unwrap();
    device.destroyBuffer(reprojFieldBuf).unwrap();
  }
}

async function captureHostDiagnosticGrid(
  native: GPUDevice,
  recorder: RecorderAttachment,
  renderStep: () => void,
) {
  await native.queue.onSubmittedWorkDone();
  const pending = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  renderStep();
  await native.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const tapeBytes = (await pending).unwrap().bytes;
  const tape = decodeTape(tapeBytes).unwrap();
  const gpuLike = (globalThis as unknown as { navigator: { gpu: GPU } }).navigator.gpu;
  const replay = (await openReplayOnGpu(tape, gpuLike)).unwrap();
  try {
    return await replayTemporalUpscalerDiagnosticGrid(tape, replay.replay);
  } finally {
    replay.dispose();
  }
}

describe('TemporalUpscaler 23.1 history layout addressing, three-stream contract & DRS valid-rect remapping', () => {
  let device: RhiDevice;

  beforeAll(async () => {
    device = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  });

  afterAll(() => {
    if (device !== undefined) webgpu.disposeDevice(device);
  });

  it('aligns analyze and reconstruct column addressing across masks 0, 1, 10, 11 and swapped columns 12 vs 25', {
    timeout: 240_000,
  }, async () => {
    const inW = 32;
    const inH = 8;
    const outW = 64;
    const outH = 16;
    const motionX = -3 / 512;
    const matchDepth = Math.log2(1 + 2.0);
    const mismatchDepth = Math.log2(1 + 20.0);
    const observedRows: {
      mask: number;
      swapped: boolean;
      expectedCol: number;
      expectedMatch: boolean;
      analyzeAlpha: number;
      reconValidity: number;
      reconColorR: number;
    }[] = [];

    for (const mask of [0, 1, 10, 11] as const) {
      const oracle = computeIndependentAddressingOracle({
        mask,
        inW,
        inH,
        prevInW: inW,
        prevInH: inH,
        outW,
        outH,
        prevTexW: outW,
        prevTexH: outH,
        histW: outW,
        histH: outH,
        jitterUv: [0, 0],
        prevJitterUv: [0, 0],
        analyzePixel: [12, 4],
        reconstructHistPixel: [25, 8],
        analyzeMotionUv: [motionX, 0],
        reconstructMotionUv: [motionX, 0],
      });

      const expectedCol = oracle.inputDilatedPrev ? 12 : 25;
      expect(oracle.analyze.nearest[0]).toBe(expectedCol);
      expect(oracle.reconstruct.nearest[0]).toBe(expectedCol);

      for (const swapped of [false, true] as const) {
        const matchCols = swapped ? new Set([12, 13]) : new Set([24, 25, 26]);
        const expectedMatch = swapped ? oracle.inputDilatedPrev : !oracle.inputDilatedPrev;

        const res = await runAnalyzeAndReconstructProbe(device, {
          execution: 'compute',
          inW,
          inH,
          outW,
          outH,
          mask,
          motionUv: [motionX, 0],
          fillPrevTemporal: (x) =>
            matchCols.has(x) ? [motionX, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
        });

        observedRows.push({
          mask,
          swapped,
          expectedCol,
          expectedMatch,
          analyzeAlpha: Number((res.historyGcs[(4 * inW + 12) * 4 + 3] ?? -1).toFixed(4)),
          reconValidity: Number((res.metaOut[(8 * outW + 25) * 4] ?? -1).toFixed(4)),
          reconColorR: Number((res.colorOut[(8 * outW + 25) * 4] ?? -1).toFixed(4)),
        });
      }
    }

    const failures = observedRows.filter((r) => {
      const expectedAnalyze = (r.mask & 2) !== 0 ? 1 : r.expectedMatch ? 1 : 0;
      const analyzeOk = Math.abs(r.analyzeAlpha - expectedAnalyze) < 1e-2;
      const reconOk = r.expectedMatch
        ? r.reconValidity > 0.5 && r.reconColorR > 0.5
        : r.reconValidity < 0.1 && r.reconColorR < 0.2;
      return !analyzeOk || !reconOk;
    });
    expect(failures, JSON.stringify(observedRows)).toEqual([]);
  });

  it('verifies non-zero jitter, distinct subpixel Jacobian landings, 2x history velocity units, odd extents (63x47), valid-rect border clamp, and raster fallback', {
    timeout: 240_000,
  }, async () => {
    const matchDepth = Math.log2(1 + 2.0);
    const mismatchDepth = Math.log2(1 + 20.0);

    // 1. Non-zero previousJitter under mask=10 vs mask=11
    const prevJitterX = 4.0 / 32.0;
    const jitterMask10 = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      mask: 10,
      prevJitterUv: [prevJitterX, 0],
      motionUv: [-3 / 512, 0],
      fillPrevTemporal: (x) =>
        x >= 24 && x <= 26 ? [-3 / 512, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(jitterMask10.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(jitterMask10.metaOut[(8 * 64 + 25) * 4]).toBeGreaterThan(0.5);

    const oracleMask11Jitter = computeIndependentAddressingOracle({
      mask: 11,
      inW: 32,
      inH: 8,
      prevInW: 32,
      prevInH: 8,
      outW: 64,
      outH: 16,
      prevTexW: 64,
      prevTexH: 16,
      histW: 64,
      histH: 16,
      jitterUv: [0, 0],
      prevJitterUv: [prevJitterX, 0],
      analyzePixel: [12, 4],
      reconstructHistPixel: [25, 8],
      analyzeMotionUv: [-3 / 512, 0],
      reconstructMotionUv: [-3 / 512, 0],
    });
    expect(oracleMask11Jitter.analyze.nearest[0]).toBe(16);
    expect(oracleMask11Jitter.reconstruct.nearest[0]).toBe(16);
    const jitterMask11 = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      mask: 11,
      prevJitterUv: [prevJitterX, 0],
      motionUv: [-3 / 512, 0],
      fillPrevTemporal: (x) =>
        x >= 16 && x <= 17 ? [-3 / 512, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(jitterMask11.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(jitterMask11.metaOut[(8 * 64 + 25) * 4]).toBeGreaterThan(0.5);

    // 2. Intentional distinct landings between analyze and reconstruct under reprojectionField Jacobian + current jitter
    // Horizontal gradient: vx(px) = (px - 12) * (-2.0 / 32.0) -> jE.x = -2.0 px/input-texel (clamped [-2, 2]).
    // At ox=25 (reconUv.x = 25.5/64), curJitter.x = +0.125/32 -> curUv.x = 12.875/32 -> inPx=12, rawDko.x = +0.375.
    // Analyze at px=12 has vx(12)=0 -> analyzePrevUv.x = 12.5/32 -> pos64 = 24.5 (taps cols 24, 25).
    // Reconstruct at ox=25 has corrUv.x = (-2.0 * 0.375)/32 = -0.75/32 = -1.5/64 -> reconPrevUv.x = 25.5/64 - (-1.5/64) = 27.0/64 -> pos64 = 26.5 (taps cols 26, 27)!
    const curJitX = 0.125 / 32;
    const slopeUv = -2.0 / 32.0;
    const distinctOracle = computeIndependentAddressingOracle({
      mask: 10,
      inW: 32,
      inH: 8,
      prevInW: 32,
      prevInH: 8,
      outW: 64,
      outH: 16,
      prevTexW: 64,
      prevTexH: 16,
      histW: 64,
      histH: 16,
      jitterUv: [curJitX, 0],
      prevJitterUv: [0, 0],
      analyzePixel: [12, 4],
      reconstructHistPixel: [25, 8],
      analyzeMotionUv: [0, 0],
      reconstructMotionUv: [(-2.0 * 0.375) / 32, 0],
    });
    expect(distinctOracle.analyze.taps[0][0]).toBe(24);
    expect(distinctOracle.reconstruct.taps[0][0]).toBe(26);

    const onlyAnalyzeCols = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      mask: 10,
      jitterUv: [curJitX, 0],
      fillDilated: (x) => [(x - 12) * slopeUv, 0, matchDepth, 0],
      fillPrevTemporal: (x) =>
        x === 24 || x === 25 ? [0, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(onlyAnalyzeCols.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(onlyAnalyzeCols.metaOut[(8 * 64 + 25) * 4]).toBeLessThan(0.1);

    const onlyReconCols = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      mask: 10,
      jitterUv: [curJitX, 0],
      fillDilated: (x, y) =>
        x === 28 && y === 4
          ? [16 / 32, 0, Math.log2(1 + 0.35), 0]
          : [(x - 12) * slopeUv, 0, matchDepth, 0],
      fillPrevTemporal: (x) =>
        x === 26 || x === 27
          ? [(-2.0 * 0.375) / 32, 0, matchDepth, 0]
          : [0.25, 0, mismatchDepth, 0],
    });
    expect(onlyReconCols.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(0.0, 3);
    expect(onlyReconCols.metaOut[(8 * 64 + 25) * 4]).toBeGreaterThan(0.5);

    // 3. historyScale = 2 (histW=128) under mask=10 addresses col 50..51 in 128-wide previousTemporal
    const hist2Res = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      histScale: 2,
      mask: 10,
      motionUv: [-3 / 512, 0],
      fillPrevTemporal: (x) =>
        x >= 50 && x <= 52 ? [-3 / 512, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(hist2Res.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(hist2Res.metaOut[(16 * 128 + 51) * 4]).toBeGreaterThan(0.5);

    // 3b. Two-sided velocity-scale bracket under historyScale=2 (histW=128, outW=64) and mask=10:
    // Use tapDepth = log2(1 + 2.5) (depthRejection = 0 against expectedDepth 2.0) so acceptance depends strictly
    // on minMask = saturate(1.0 - length((tapVel - motionUv) * velScaleF) * 4.0) >= 0.5 (vDiff <= 0.125 px).
    // - deltaUv = 0.75 / 1024 -> vDiff@128 = 0.09375 <= 0.125 -> ACCEPTED (would fail if velScale were 256);
    // - deltaUv = 1.60 / 1024 -> vDiff@128 = 0.20000 >  0.125 -> REJECTED (would falsely accept if velScale were 64!).
    const velOnlyDepth = Math.log2(1 + 2.5);
    const hist2VelBracketPass = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      histScale: 2,
      mask: 10,
      motionUv: [-4 / 64, 0],
      fillPrevTemporal: (x) =>
        x >= 57 && x <= 61
          ? [-4 / 64 + 0.75 / 1024, 0, velOnlyDepth, 0]
          : [0.25, 0, mismatchDepth, 0],
    });
    const hist2VelBracketFailAt128 = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 8,
      outW: 64,
      outH: 16,
      histScale: 2,
      mask: 10,
      motionUv: [-4 / 64, 0],
      fillPrevTemporal: (x) =>
        x >= 57 && x <= 61
          ? [-4 / 64 + 1.6 / 1024, 0, velOnlyDepth, 0]
          : [0.25, 0, mismatchDepth, 0],
    });
    expect(hist2VelBracketPass.metaOut[(16 * 128 + 51) * 4]).toBeGreaterThan(0.5);
    expect(hist2VelBracketFailAt128.metaOut[(16 * 128 + 51) * 4]).toBeLessThan(0.15);

    // 4. Odd extents (63x47 output, 32x24 input) + border pixel (31, 23) / (62, 46)
    const oddRes = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 32,
      inH: 24,
      outW: 63,
      outH: 47,
      mask: 10,
      motionUv: [0, 0],
      fillPrevTemporal: (x) =>
        (x >= 23 && x <= 25) || x >= 61 ? [0, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(oddRes.historyGcs[(10 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(oddRes.historyGcs[(23 * 32 + 31) * 4 + 3]).toBeCloseTo(1.0, 3);
    expect(oddRes.metaOut[(20 * 63 + 24) * 4]).toBeGreaterThan(0.5);
    expect(oddRes.metaOut[(46 * 63 + 62) * 4]).toBeGreaterThan(0.5);

    // 5. Dynamic resolution 50% -> 100% (prevIn=32x8, in=64x16, out=64x16): outer [32..63] guide/moire poison must not leak
    const cleanG = 0.25 / (0.25 + 0.17);
    const drsClampRes = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 64,
      inH: 16,
      prevInW: 32,
      prevInH: 8,
      outW: 64,
      outH: 16,
      mask: 11,
      motionUv: [0, 0],
      fillPrevGuide: (x, y) => (x < 32 && y < 8 ? [cleanG, cleanG, cleanG, 0.5] : [1, 1, 1, 1]),
      fillPrevMoire: (x, y) => (x < 32 && y < 8 ? [cleanG, 0.5, 0, 0] : [1, 1, 1, 1]),
      fillPrevTemporal: (x, y) =>
        x < 32 && y < 8 ? [0, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    const borderGuideR = drsClampRes.historyGcs[(15 * 64 + 63) * 4] ?? 1;
    const borderMoireR = drsClampRes.moireOut[(15 * 64 + 63) * 4] ?? 1;
    expect(borderGuideR).toBeCloseTo(cleanG, 2);
    expect(borderMoireR).toBeCloseTo(cleanG, 2);

    // 5b. Extreme finite FP16 max (65504) at x>=32 and IEEE NaN beyond bilinear border at x>=33
    const drsExtremePoison = await runAnalyzeAndReconstructProbe(device, {
      execution: 'compute',
      inW: 64,
      inH: 16,
      prevInW: 32,
      prevInH: 8,
      outW: 64,
      outH: 16,
      mask: 11,
      motionUv: [0, 0],
      fillPrevGuide: (x, y) =>
        x < 32 && y < 8
          ? [cleanG, cleanG, cleanG, 0.5]
          : x === 32 || y === 8
            ? [65504, 65504, 65504, 1]
            : [Number.NaN, Number.NaN, Number.NaN, Number.NaN],
      fillPrevMoire: (x, y) =>
        x < 32 && y < 8 ? [cleanG, 0.5, 0, 0] : [Number.NaN, Number.NaN, Number.NaN, Number.NaN],
      fillPrevTemporal: (x, y) =>
        x < 32 && y < 8 ? [0, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
    });
    expect(Number.isFinite(drsExtremePoison.historyGcs[(15 * 64 + 63) * 4] ?? Number.NaN)).toBe(
      true,
    );
    expect(drsExtremePoison.historyGcs[(15 * 64 + 63) * 4]).toBeCloseTo(cleanG, 2);
    expect(drsExtremePoison.moireOut[(15 * 64 + 63) * 4]).toBeCloseTo(cleanG, 2);

    // 6. Raster fallback under mask=0 and mask=10 + raster flag-mask contract
    expect(buildTemporalUpscalerFeatureFlagsMask(false, true, false, true, true)).toBe(10);
    for (const rasterMask of [0, 10] as const) {
      const rasterRes = await runAnalyzeAndReconstructProbe(device, {
        execution: 'raster',
        inW: 32,
        inH: 8,
        outW: 64,
        outH: 16,
        mask: rasterMask,
        motionUv: [-3 / 512, 0],
        fillPrevTemporal: (x) =>
          x >= 24 && x <= 26 ? [-3 / 512, 0, matchDepth, 0] : [0.25, 0, mismatchDepth, 0],
      });
      expect(rasterRes.historyGcs[(4 * 32 + 12) * 4 + 3]).toBeCloseTo(1.0, 3);
      expect(rasterRes.metaOut[(8 * 64 + 25) * 4]).toBeGreaterThan(0.5);
    }
  });

  it('verifies real KernelRenderHost flag upload (mask=11 vs SSR mask=10), DRS 50%<->100% round-trip, and three-stream coverage contracts', {
    timeout: 240_000,
  }, async () => {
    expect(computeTemporalUpscalerPrevAtomicBufferBytes(64, 64)).toBe(32768);
    expect(computeTemporalUpscalerPrevAtomicBufferBytes(32, 32)).toBe(8192);
    expect(computeTemporalUpscalerPrevAtomicBufferBytes(9, 9)).toBe(2048);

    const runHostScenario = async (withSsrSecondary: boolean) => {
      let recorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        async deviceCreated(dev) {
          recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
        },
      });
      if (!recorder) throw new Error('Expected Dawn recorder attachment');
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(2, 2, 0.2).unwrap()).unwrap();
      const mat = assets.create(Materials.standard({ baseColor: [0.6, 0.7, 0.8, 1] })).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
              clearColor: new Float32Array([0.05, 0.06, 0.08, 1]),
            },
          },
        )
        .unwrap();

      const temporalUpscalerHandle = host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();
      const pathOpts = withSsrSecondary
        ? { renderPath: 'deferred' as const, deferredSsr: { enabled: true } }
        : {};

      try {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 0.5, ...pathOpts }).unwrap();
        const grid50 = await captureHostDiagnosticGrid(native, recorder, () => {
          host
            .renderWorld(world, { width: 64, height: 64, renderScale: 0.5, ...pathOpts })
            .unwrap();
        });
        const grid100 = await captureHostDiagnosticGrid(native, recorder, () => {
          host
            .renderWorld(world, { width: 64, height: 64, renderScale: 1.0, ...pathOpts })
            .unwrap();
        });
        const atomicUp100 = temporalUpscalerHandle.inspectAtomicOcclusion();
        const gridBack50 = await captureHostDiagnosticGrid(native, recorder, () => {
          host
            .renderWorld(world, { width: 64, height: 64, renderScale: 0.5, ...pathOpts })
            .unwrap();
        });
        const atomicDown50 = temporalUpscalerHandle.inspectAtomicOcclusion();
        return { grid50, grid100, gridBack50, atomicUp100, atomicDown50 };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    // Real host Path A: standard 50% TemporalUpscaler without secondary reactivity -> leanTemporal=true -> mask=11
    const leanHost = await runHostScenario(false);
    expect(leanHost.grid50.params.hasCoverage).toBe(false);
    expect(leanHost.grid50.params.hasSecondary).toBe(false);
    expect(leanHost.grid50.params.featureFlagsMask).toBe(11);
    const traceLean = traceSinglePixelOnGrid(leanHost.grid50, undefined, 1, 'primary', 25, 32);
    expect(traceLean.addressing.rawFeatureFlagsMask).toBe(11);
    expect(traceLean.addressing.validRects.previousTemporal).toEqual([0, 0, 32, 32]);
    // Each input-sized history still reads the last submitted frame during a resize.
    for (const [grid, size] of [
      [leanHost.grid50, 32],
      [leanHost.grid100, 32],
      [leanHost.gridBack50, 64],
    ] as const) {
      const trace = traceSinglePixelOnGrid(grid, undefined, 1, 'primary', 25, 32);
      expect(trace.addressing.physicalTextureSizes).toMatchObject({
        previousTemporal: [size, size],
        previousGuide: [64, 64],
        previousMoire: [size, size],
      });
      expect(grid.params.historyValid).toBe(true);
    }
    expect(traceLean.addressing.velocityScaleDomain).toBe('output-extent');
    expect(traceLean.addressing.bitMatch).toEqual({
      layoutBitMatchesSecondaryCoverageContract: null,
      previousTemporalPhysicalCoversValidRect: true,
      analyzeAndReconstructShareLayoutDomain: true,
    });

    // Verify two-domain contract on real GPU allocations: 32->64 uses 32,768 B PrevAtomics & 32x32 PrevGuide, 64->32 uses 8,192 B PrevAtomics & 64x64 PrevGuide
    expect(leanHost.atomicUp100).toMatchObject({
      active: true,
      fallbackReason: null,
      inputExtent: [64, 64],
      inputViewport: [64, 64],
      previousGuideValidRect: [0, 0, 32, 32],
      prevAtomicsBytes: 32768,
    });
    expect(leanHost.atomicDown50).toMatchObject({
      active: true,
      fallbackReason: null,
      inputExtent: [32, 32],
      inputViewport: [32, 32],
      previousGuideValidRect: [0, 0, 64, 64],
      prevAtomicsBytes: 8192,
    });

    // DRS 50% -> 100% -> 50% round-trip preserves historyValid & analysisValid with exact previousInputSize
    expect({
      upIn: leanHost.grid100.params.inputSize,
      upPrevIn: leanHost.grid100.params.previousInputSize,
      upAnalysisValid: leanHost.grid100.params.analysisValid,
      downIn: leanHost.gridBack50.params.inputSize,
      downPrevIn: leanHost.gridBack50.params.previousInputSize,
      downAnalysisValid: leanHost.gridBack50.params.analysisValid,
    }).toEqual({
      upIn: [64, 64],
      upPrevIn: [32, 32],
      upAnalysisValid: true,
      downIn: [32, 32],
      downPrevIn: [64, 64],
      downAnalysisValid: true,
    });

    // Real host Path B: 50% TemporalUpscaler + real SSR secondary-reactivity -> leanTemporal=false -> mask=10 uploaded by host!
    const ssrHost = await runHostScenario(true);
    expect(ssrHost.grid50.params.hasCoverage).toBe(false);
    expect(ssrHost.grid50.params.hasSecondary).toBe(true);
    expect(ssrHost.grid50.params.featureFlagsMask).toBe(10);
    const traceSsr = traceSinglePixelOnGrid(ssrHost.grid50, undefined, 1, 'primary', 25, 32);
    expect(traceSsr.addressing.rawFeatureFlagsMask).toBe(10);
    expect(traceSsr.addressing.flags.inputDilatedPrev).toBe(false);
    expect(traceSsr.addressing.appliedPreviousJitterUv).toEqual([0, 0]);
    expect(traceSsr.addressing.validRects.previousTemporal).toEqual([0, 0, 64, 64]);
    expect(traceSsr.addressing.physicalTextureSizes.previousTemporal).toEqual([64, 64]);
    expect(traceSsr.addressing.velocityScaleDomain).toBe('previous-temporal-texture-extent');
    expect(traceSsr.addressing.bitMatch).toEqual({
      layoutBitMatchesSecondaryCoverageContract: null,
      previousTemporalPhysicalCoversValidRect: true,
      analyzeAndReconstructShareLayoutDomain: true,
    });
  });
});
