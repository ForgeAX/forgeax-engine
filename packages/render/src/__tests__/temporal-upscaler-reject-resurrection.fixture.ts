import { halfFloat } from '@forgeax/engine-math';
import {
  computeTemporalUpscalerPrevAtomicBufferWords,
  TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_WGSL,
  TEMPORAL_UPSCALER_OPAQUE_WGSL,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import type { TextureFormat } from '@forgeax/engine-types';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import {
  createTemporalUpscalerClearPrevProgram,
  createTemporalUpscalerProgram,
  createTemporalUpscalerRasterProgram,
  flickerTerms,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
  temporalUpscalerStageStorageBindings,
} from './temporal-upscaler-program.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

type Rgba = readonly [number, number, number, number];
type RhiTexture = ReturnType<RhiDevice['createTexture']> extends { unwrap(): infer T } ? T : never;
type RhiBuffer = ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never;

export interface RejectTileLabOptions {
  readonly inW: number;
  readonly inH: number;
  readonly raster?: boolean;
  readonly resurrectionAvailable?: boolean;
  readonly resurrectionWFlags?: number;
  readonly codeMutator?: (code: string) => string;
  readonly rawPrev: (x: number, y: number) => Rgba;
  readonly deltaPrev?: (x: number, y: number) => Rgba;
  readonly rawRes: (x: number, y: number) => Rgba;
  readonly deltaRes?: (x: number, y: number) => Rgba;
  readonly inputGcs?: (x: number, y: number) => Rgba;
  readonly historyGcs?: (x: number, y: number) => Rgba;
  readonly resurrectGcs?: (x: number, y: number) => Rgba;
  readonly decimate?: (x: number, y: number) => Rgba;
}

export interface SnapshotOverwriteLabOptions {
  readonly inW: number;
  readonly inH: number;
  readonly near: number;
  readonly far: number;
  readonly fovXRad: number;
  readonly clipToResClip: readonly number[];
  readonly exposure?: number;
  readonly preExposure?: number;
  readonly prevExposure?: number;
  readonly prevPreExposure?: number;
  readonly resExposure?: number;
  readonly resPreExposure?: number;
  readonly skipOverwriteMutation?: boolean;
  readonly viewDepthAt: (x: number, y: number) => number;
  readonly sceneColorAt: (x: number, y: number) => Rgba;
  readonly prevGuideAt: (x: number, y: number) => Rgba;
  readonly resGuideAt: (x: number, y: number) => Rgba;
  readonly resColorAt: (x: number, y: number) => Rgba;
  readonly prevColorAt?: (x: number, y: number) => Rgba;
}

function writeHalfTex(
  device: RhiDevice,
  tex: RhiTexture,
  w: number,
  h: number,
  fn: (x: number, y: number) => Rgba,
): void {
  const u16 = new Uint16Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const o = (y * w + x) * 4;
      u16[o] = halfFloat.f32ToF16(c[0]);
      u16[o + 1] = halfFloat.f32ToF16(c[1]);
      u16[o + 2] = halfFloat.f32ToF16(c[2]);
      u16[o + 3] = halfFloat.f32ToF16(c[3]);
    }
  }
  device.queue
    .writeTexture(
      { texture: tex },
      new Uint8Array(u16.buffer),
      { bytesPerRow: w * 8, rowsPerImage: h },
      { width: w, height: h },
    )
    .unwrap();
}

function writeU8Tex(
  device: RhiDevice,
  tex: RhiTexture,
  w: number,
  h: number,
  fn: (x: number, y: number) => Rgba,
): void {
  const u8 = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const o = (y * w + x) * 4;
      u8[o] = Math.max(0, Math.min(255, Math.round(c[0] * 255)));
      u8[o + 1] = Math.max(0, Math.min(255, Math.round(c[1] * 255)));
      u8[o + 2] = Math.max(0, Math.min(255, Math.round(c[2] * 255)));
      u8[o + 3] = Math.max(0, Math.min(255, Math.round(c[3] * 255)));
    }
  }
  device.queue
    .writeTexture(
      { texture: tex },
      u8,
      { bytesPerRow: w * 4, rowsPerImage: h },
      { width: w, height: h },
    )
    .unwrap();
}

async function readMappedBytes(buf: RhiBuffer): Promise<ArrayBuffer> {
  const m = (await buf.mapAsync(1)).unwrap();
  const out = m.getMappedRange().unwrap().slice(0);
  m.unmap();
  return out;
}

export async function runLumaMeasureGpu(
  device: RhiDevice,
  colors: readonly (readonly [number, number, number])[],
  exposure = 1.0,
  preExposure = 1.0,
): Promise<Uint8Array> {
  const w = colors.length;
  const h = 1;
  const shader = webgpu
    .createShaderModuleImmediate(device, {
      label: 'temporal_upscaler_opaque',
      code: TEMPORAL_UPSCALER_OPAQUE_WGSL,
    })
    .unwrap();
  const bgl = device
    .createBindGroupLayout({
      label: 'luma.bgl',
      entries: [
        {
          binding: 0,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
        { binding: 2, visibility: 4, buffer: { type: 'uniform' } },
      ],
    })
    .unwrap();
  const pl = device.createPipelineLayout({ bindGroupLayouts: [bgl] }).unwrap();
  const pipe = device
    .createComputePipeline({
      label: 'luma.pipe',
      layout: pl,
      compute: { module: shader, entryPoint: 'temporal_upscaler_measure_opaque' },
    })
    .unwrap();
  const sceneTex = device
    .createTexture({
      label: 'luma.scene',
      size: { width: w, height: h },
      format: 'rgba16float',
      usage: 1 | 2 | 4,
    })
    .unwrap();
  const outTex = device
    .createTexture({
      label: 'luma.out',
      size: { width: w, height: h },
      format: 'rgba8unorm',
      usage: 1 | 4 | 8,
    })
    .unwrap();
  const paramsBuf = device.createBuffer({ label: 'luma.params', size: 16, usage: 64 | 8 }).unwrap();
  const bpr = Math.ceil((w * 4) / 256) * 256;
  const rb = device.createBuffer({ label: 'luma.rb', size: bpr * h, usage: 8 | 1 }).unwrap();

  try {
    writeHalfTex(device, sceneTex, w, h, (x) => {
      const c = colors[x] ?? [0, 0, 0];
      return [c[0] * preExposure, c[1] * preExposure, c[2] * preExposure, 1];
    });
    const pf = new Float32Array([exposure, 1 / preExposure, 0, 0]);
    device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pf.buffer)).unwrap();

    const bg = device
      .createBindGroup({
        layout: bgl,
        entries: [
          {
            binding: 0,
            resource: {
              kind: 'textureView',
              value: device.createTextureView(sceneTex, {}).unwrap(),
            },
          },
          {
            binding: 1,
            resource: { kind: 'textureView', value: device.createTextureView(outTex, {}).unwrap() },
          },
          { binding: 2, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    const pass = enc.beginComputePass({});
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(w / 8), 1);
    pass.end();
    enc.copyTextureToBuffer(
      { texture: outTex },
      { buffer: rb, bytesPerRow: bpr, rowsPerImage: h },
      { width: w, height: h },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();
    const mapped = new Uint8Array(await readMappedBytes(rb));
    const out = new Uint8Array(w);
    for (let x = 0; x < w; x++) out[x] = mapped[x * 4] ?? 0;
    return out;
  } finally {
    device.destroyBuffer(rb).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyTexture(sceneTex).unwrap();
    device.destroyTexture(outTex).unwrap();
  }
}

function unpackRejectTileReadback(
  inW: number,
  inH: number,
  bpr: number,
  guideBpr: number,
  mapped: Uint8Array,
  guideMapped: Uint8Array,
) {
  const guideDv = new DataView(guideMapped.buffer, guideMapped.byteOffset, guideMapped.byteLength);
  const decisionU8 = new Uint8Array(inW * inH * 4);
  const guideU16 = new Uint16Array(inW * inH * 4);
  for (let y = 0; y < inH; y++) {
    for (let x = 0; x < inW; x++) {
      const dst = (y * inW + x) * 4;
      const src = y * bpr + x * 4;
      decisionU8.set(mapped.subarray(src, src + 4), dst);
      const gSrc = y * guideBpr + x * 8;
      guideU16[dst] = guideDv.getUint16(gSrc, true);
      guideU16[dst + 1] = guideDv.getUint16(gSrc + 2, true);
      guideU16[dst + 2] = guideDv.getUint16(gSrc + 4, true);
      guideU16[dst + 3] = guideDv.getUint16(gSrc + 6, true);
    }
  }
  return {
    decisionU8,
    guideU16,
    pixelAt(x: number, y: number) {
      const o = (y * inW + x) * 4;
      const bits = decisionU8[o + 3] ?? 0;
      const r0 = decisionU8[o] ?? 0;
      return {
        rejection: r0 / 255,
        rejectionU8: r0,
        bits,
        resurrected: (bits & 2) !== 0,
        guideU16: [
          guideU16[o] ?? 0,
          guideU16[o + 1] ?? 0,
          guideU16[o + 2] ?? 0,
          guideU16[o + 3] ?? 0,
        ] as const,
      };
    },
  };
}

export async function runRejectTileLab(device: RhiDevice, opts: RejectTileLabOptions) {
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
  };
  const pW = opts.physW ?? opts.inW;
  const pH = opts.physH ?? opts.inH;
  const texs: RhiTexture[] = [];
  const mk = (label: string, format: TextureFormat) => {
    const t = device
      .createTexture({
        label,
        size: { width: pW, height: pH },
        format,
        usage: 1 | 2 | 4 | 8 | 16,
      })
      .unwrap();
    texs.push(t);
    return { t, view: device.createTextureView(t, {}).unwrap() };
  };

  const inGcs = mk('rt.in', 'rgba16float');
  const histGcs = mk('rt.hist', 'rgba16float');
  const rawPrev = mk('rt.rawP', 'rgba16float');
  const deltaPrev = mk('rt.delP', 'rgba16float');
  const decimate = mk('rt.dec', 'rgba8unorm');
  const resGcs = mk('rt.res', 'rgba16float');
  const rawRes = mk('rt.rawR', 'rgba16float');
  const deltaRes = mk('rt.delR', 'rgba16float');
  const guideOut = mk('rt.gOut', 'rgba16float');
  const decOut = mk('rt.dOut', 'rgba8unorm');

  const rfBuf = device
    .createBuffer({
      label: 'rt.rf',
      size: Math.max(16, opts.inW * opts.inH * 16),
      usage: 128 | 8 | 4,
    })
    .unwrap();
  const paramsBuf = device
    .createBuffer({ label: 'rt.params', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const bpr = Math.ceil((opts.inW * 4) / 256) * 256;
  const guideBpr = Math.ceil((opts.inW * 8) / 256) * 256;
  const decRb = device
    .createBuffer({ label: 'rt.decRb', size: bpr * opts.inH, usage: 8 | 1 })
    .unwrap();
  const guideRb = device
    .createBuffer({ label: 'rt.guideRb', size: guideBpr * opts.inH, usage: 8 | 1 })
    .unwrap();

  try {
    writeHalfTex(device, inGcs.t, opts.inW, opts.inH, opts.inputGcs ?? (() => [0.8, 0.8, 0.8, 1]));
    writeHalfTex(
      device,
      histGcs.t,
      opts.inW,
      opts.inH,
      opts.historyGcs ?? (() => [0.1, 0.1, 0.1, 1]),
    );
    writeHalfTex(device, rawPrev.t, opts.inW, opts.inH, opts.rawPrev);
    writeHalfTex(device, deltaPrev.t, opts.inW, opts.inH, opts.deltaPrev ?? (() => [1, 1, 1, 1]));
    writeU8Tex(device, decimate.t, opts.inW, opts.inH, opts.decimate ?? (() => [1, 1, 0, 0]));
    writeHalfTex(
      device,
      resGcs.t,
      opts.inW,
      opts.inH,
      opts.resurrectGcs ?? (() => [0.8, 0.8, 0.8, 0.5]),
    );
    writeHalfTex(device, rawRes.t, opts.inW, opts.inH, opts.rawRes);
    writeHalfTex(device, deltaRes.t, opts.inW, opts.inH, opts.deltaRes ?? (() => [1, 1, 1, 1]));

    const pb = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
    const pf = new Float32Array(pb);
    const pu = new Uint32Array(pb);
    pf[4] = opts.inW;
    pf[5] = opts.inH;
    pf[6] = opts.inW;
    pf[7] = opts.inH;
    pu[8] = 1;
    pu[9] = 1;
    pu[10] = 2;
    pf[13] = 1 / 60;
    pf[14] = opts.inW;
    pf[15] = opts.inH;
    pf[22] = 1;
    pf[23] = 1;
    for (const base of [24, 40, 60]) {
      for (let i = 0; i < 4; i++) pf[base + i * 5] = 1;
    }
    pf.set([0, 0.5, -1, 0], 56);
    pu[76] = opts.resurrectionAvailable === false ? 0 : 1;
    pu[77] = new Uint32Array(new Float32Array([1.0]).buffer)[0] ?? 0;
    pu[78] = 10;
    pu[79] = opts.resurrectionWFlags ?? 0;
    pf[80] = 1;
    pf[81] = 1;
    pf[82] = 1;
    device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pb)).unwrap();

    const sampledViews = [inGcs, histGcs, rawPrev, deltaPrev, decimate, resGcs, rawRes, deltaRes];
    const enc = device.createCommandEncoder().unwrap();
    if (opts.raster === true) {
      const prog = createTemporalUpscalerRasterProgram(frame, 'reject');
      const bg = device
        .createBindGroup({
          layout: prog.layout,
          entries: [
            ...sampledViews.map((v, i) => ({
              binding: i,
              resource: { kind: 'textureView' as const, value: v.view },
            })),
            { binding: 8, resource: { kind: 'sampler', value: prog.sampler } },
            { binding: 9, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          ],
        })
        .unwrap();
      const rp = enc.beginRenderPass({
        colorAttachments: [
          {
            view: guideOut.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
          {
            view: decOut.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      rp.setViewport(0, 0, opts.inW, opts.inH, 0, 1);
      rp.setScissorRect(0, 0, opts.inW, opts.inH);
      rp.setPipeline(prog.pipeline);
      rp.setBindGroup(0, bg);
      rp.draw(3);
      rp.end();
    } else {
      const prog = createTemporalUpscalerProgram(frame, 'reject');
      const bg = device
        .createBindGroup({
          layout: prog.layout,
          entries: [
            ...sampledViews.map((v, i) => ({
              binding: i,
              resource: { kind: 'textureView' as const, value: v.view },
            })),
            { binding: 8, resource: { kind: 'sampler', value: prog.sampler } },
            { binding: 9, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
            { binding: 10, resource: { kind: 'textureView', value: guideOut.view } },
            { binding: 11, resource: { kind: 'textureView', value: decOut.view } },
            { binding: 20, resource: { kind: 'buffer', value: { buffer: rfBuf } } },
          ],
        })
        .unwrap();
      const cp = enc.beginComputePass({});
      cp.setPipeline(prog.pipeline);
      cp.setBindGroup(0, bg);
      cp.dispatchWorkgroups(Math.ceil(opts.inW / 16), Math.ceil(opts.inH / 16));
      cp.end();
    }
    enc.copyTextureToBuffer(
      { texture: decOut.t },
      { buffer: decRb, bytesPerRow: bpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: guideOut.t },
      { buffer: guideRb, bytesPerRow: guideBpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const mapped = new Uint8Array(await readMappedBytes(decRb));
    const guideMapped = new Uint8Array(await readMappedBytes(guideRb));
    return unpackRejectTileReadback(opts.inW, opts.inH, bpr, guideBpr, mapped, guideMapped);
  } finally {
    device.destroyBuffer(decRb).unwrap();
    device.destroyBuffer(guideRb).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(rfBuf).unwrap();
    for (const t of texs) device.destroyTexture(t).unwrap();
  }
}

function unpackSnapshotOverwriteReadback(
  inW: number,
  inH: number,
  colBpr: number,
  decBpr: number,
  preExp: number,
  colRaw: Uint8Array,
  decRaw: Uint8Array,
) {
  const colorRgba = new Float32Array(inW * inH * 4);
  for (let y = 0; y < inH; y++) {
    const row = new Uint16Array(colRaw.buffer, colRaw.byteOffset + y * colBpr, inW * 4);
    for (let x = 0; x < inW; x++) {
      const o = (y * inW + x) * 4;
      colorRgba[o] = halfFloat.f16ToF32(row[x * 4] ?? 0) / preExp;
      colorRgba[o + 1] = halfFloat.f16ToF32(row[x * 4 + 1] ?? 0) / preExp;
      colorRgba[o + 2] = halfFloat.f16ToF32(row[x * 4 + 2] ?? 0) / preExp;
      colorRgba[o + 3] = halfFloat.f16ToF32(row[x * 4 + 3] ?? 0);
    }
  }
  const decisionU8 = new Uint8Array(inW * inH * 4);
  for (let y = 0; y < inH; y++) {
    for (let x = 0; x < inW; x++) {
      const dst = (y * inW + x) * 4;
      const src = y * decBpr + x * 4;
      decisionU8.set(decRaw.subarray(src, src + 4), dst);
    }
  }
  return { colorRgba, decisionU8 };
}

export async function runSnapshotOverwriteLab(
  device: RhiDevice,
  opts: SnapshotOverwriteLabOptions,
) {
  const frame: RenderPipelineFrame = {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) =>
          webgpu.createShaderModuleImmediate(
            device,
            opts.skipOverwriteMutation === true && d.label === 'temporal_upscaler_reject'
              ? {
                  ...d,
                  code: d.code.replace(
                    'temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel, resurrect);',
                    '// overwrite intentionally disabled for negative control',
                  ),
                }
              : d,
          ),
      },
    },
  };

  const pClear = createTemporalUpscalerClearPrevProgram(frame);
  const pDilate = createTemporalUpscalerProgram(frame, 'dilate', false);
  const pAnalyze = createTemporalUpscalerProgram(frame, 'analyze');
  const pResGuide = createTemporalUpscalerProgram(frame, 'resurrectGuide');
  const pClamp = createTemporalUpscalerProgram(frame, 'clamp');
  const pMeasure = createTemporalUpscalerProgram(frame, 'measure');
  const pResClamp = createTemporalUpscalerProgram(frame, 'resurrectClamp');
  const pResMeasure = createTemporalUpscalerProgram(frame, 'resurrectMeasure');
  const pReject = createTemporalUpscalerProgram(frame, 'reject');
  const pSpatial = createTemporalUpscalerProgram(frame, 'spatial');
  const pRecon = createTemporalUpscalerProgram(frame, 'reconstruct', false, false, false);

  const pW = opts.physW ?? opts.inW;
  const pH = opts.physH ?? opts.inH;
  const texs: RhiTexture[] = [];
  const mk = (label: string, format: TextureFormat) => {
    const t = device
      .createTexture({
        label,
        size: { width: pW, height: pH },
        format,
        usage: 1 | 2 | 4 | 8,
      })
      .unwrap();
    texs.push(t);
    return { t, view: device.createTextureView(t, {}).unwrap() };
  };

  const sceneTemporal = mk('so.tempIn', 'rgba16float');
  const scene = mk('so.scene', 'rgba16float');
  const dilated = mk('so.dilated', 'rgba16float');
  const dilateEdge = mk('so.edge', 'rgba8unorm');
  const prevGuide = mk('so.pGuide', 'rgba16float');
  const prevMoire = mk('so.pMoire', 'rgba16float');
  const prevTemp = mk('so.pTemp', 'rgba16float');
  const coverage = mk('so.cov', 'rgba16float');
  const secondary = mk('so.sec', 'rgba8unorm');
  const resGuideSnap = mk('so.rGuideS', 'rgba16float');
  const resGuideReproj = mk('so.rGuideR', 'rgba16float');
  const inGcs = mk('so.inGcs', 'rgba16float');
  const histGcs = mk('so.hGcs', 'rgba16float');
  const moireOut = mk('so.mOut', 'rgba16float');
  const decOut = mk('so.dec', 'rgba8unorm');
  const clampIn = mk('so.cIn', 'rgba16float');
  const clampHist = mk('so.cHist', 'rgba16float');
  const rawPrev = mk('so.rawP', 'rgba16float');
  const deltaPrev = mk('so.delP', 'rgba16float');
  const resClampIn = mk('so.rcIn', 'rgba16float');
  const resClampHist = mk('so.rcHist', 'rgba16float');
  const rawRes = mk('so.rawR', 'rgba16float');
  const deltaRes = mk('so.delR', 'rgba16float');
  const guideOut = mk('so.gOut', 'rgba16float');
  const decisionOut = mk('so.decis', 'rgba8unorm');
  const spatialOut = mk('so.spa', 'rgba8unorm');
  const prevColor = mk('so.pCol', 'rgba16float');
  const prevMeta = mk('so.pMeta', 'rgba8unorm');
  const resColor = mk('so.rCol', 'rgba16float');
  const resMeta = mk('so.rMeta', 'rgba8unorm');
  const colorOut = mk('so.colOut', 'rgba16float');
  const tempOut = mk('so.tOut', 'rgba16float');
  const metaOut = mk('so.mOut2', 'rgba8unorm');

  const atomicWords = computeTemporalUpscalerPrevAtomicBufferWords(opts.inW, opts.inH);
  const prevAtomicsBuf = device
    .createBuffer({ label: 'so.atom', size: atomicWords * 4, usage: 128 | 8 | 4 })
    .unwrap();
  const rfBytes = opts.inW * opts.inH * 16;
  const rfBuf = device.createBuffer({ label: 'so.rf', size: rfBytes, usage: 128 | 8 | 4 }).unwrap();
  const rfBeforeRb = device
    .createBuffer({ label: 'so.rfPre', size: rfBytes, usage: 8 | 1 })
    .unwrap();
  const rfAfterRb = device
    .createBuffer({ label: 'so.rfPost', size: rfBytes, usage: 8 | 1 })
    .unwrap();
  const paramsBuf = device
    .createBuffer({ label: 'so.params', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const colBpr = Math.ceil((opts.inW * 8) / 256) * 256;
  const colRb = device
    .createBuffer({ label: 'so.colRb', size: colBpr * opts.inH, usage: 8 | 1 })
    .unwrap();
  const decBpr = Math.ceil((opts.inW * 4) / 256) * 256;
  const decisRb = device
    .createBuffer({ label: 'so.decRb', size: decBpr * opts.inH, usage: 8 | 1 })
    .unwrap();

  try {
    const p22 = opts.near / (opts.far - opts.near);
    const p32 = (opts.far * opts.near) / (opts.far - opts.near);

    const exp = opts.exposure ?? 1.0;
    const preExp = opts.preExposure ?? 1.0;
    const prevExp = opts.prevExposure ?? 1.0;
    const prevPreExp = opts.prevPreExposure ?? 1.0;
    const resExp = opts.resExposure ?? 1.0;
    const resPreExp = opts.resPreExposure ?? 1.0;

    writeHalfTex(device, sceneTemporal.t, opts.inW, opts.inH, (x, y) => [
      0,
      0,
      Math.log2(1 + opts.viewDepthAt(x, y)),
      0,
    ]);
    writeHalfTex(device, scene.t, opts.inW, opts.inH, (x, y) => {
      const c = opts.sceneColorAt(x, y);
      return [c[0] * preExp, c[1] * preExp, c[2] * preExp, c[3]];
    });
    writeHalfTex(device, prevGuide.t, opts.inW, opts.inH, opts.prevGuideAt);
    writeHalfTex(device, prevMoire.t, opts.inW, opts.inH, () => [0, 0, 0, 0]);
    writeHalfTex(device, resGuideSnap.t, opts.inW, opts.inH, opts.resGuideAt);
    writeHalfTex(device, prevColor.t, opts.inW, opts.inH, (x, y) => {
      const c = (opts.prevColorAt ?? opts.prevGuideAt)(x, y);
      return [c[0] * prevPreExp, c[1] * prevPreExp, c[2] * prevPreExp, 1];
    });
    writeHalfTex(device, resColor.t, opts.inW, opts.inH, (x, y) => {
      const c = opts.resColorAt(x, y);
      return [c[0] * resPreExp, c[1] * resPreExp, c[2] * resPreExp, 1];
    });
    writeU8Tex(device, prevMeta.t, opts.inW, opts.inH, () => [0.9, 0, 0, 1]);
    writeU8Tex(device, resMeta.t, opts.inW, opts.inH, () => [0.95, 0, 0, 1]);
    writeHalfTex(device, prevTemp.t, opts.inW, opts.inH, (x, y) => [
      0,
      0,
      Math.log2(1 + opts.viewDepthAt(x, y)),
      0,
    ]);
    writeHalfTex(device, coverage.t, opts.inW, opts.inH, () => [0, 0, -1, 0]);
    writeU8Tex(device, secondary.t, opts.inW, opts.inH, () => [0, 0, 0, 0]);

    const pb = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
    const pf = new Float32Array(pb);
    const pu = new Uint32Array(pb);
    pf.set([0, 0, 0, 0, opts.inW, opts.inH, opts.inW, opts.inH], 0);
    pu[8] = 1;
    pu[9] = 1;
    pu[10] = 4;
    pu[11] = 1;
    pu[12] = 0;
    pf[13] = 1 / 60;
    pf[14] = opts.inW;
    pf[15] = opts.inH;
    pf[16] = Math.tan(opts.fovXRad * 0.5) / opts.inW;
    const ft = flickerTerms(1 / 60, opts.inW);
    pf[20] = ft.invThreshold;
    pf[21] = ft.invMaxParallax;
    pf[22] = exp;
    pf[23] = prevExp;
    for (const base of [24, 40]) {
      for (let i = 0; i < 4; i++) pf[base + i * 5] = 1;
    }
    pf.set([p22, p32, -1, 0], 56);
    pf.set(opts.clipToResClip, 60);
    pu[76] = 1;
    pu[77] = new Uint32Array(new Float32Array([resExp]).buffer)[0] ?? 0;
    pu[78] = 10;
    pf[80] = 1 / preExp;
    pf[81] = preExp / prevPreExp;
    pf[82] = preExp / resPreExp;
    device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pb)).unwrap();

    const enc = device.createCommandEncoder().unwrap();

    const dispatch = (
      prog: ReturnType<typeof createTemporalUpscalerProgram>,
      sampled: readonly { view: typeof scene.view }[],
      outputs: readonly { view: typeof scene.view }[],
      wg: 8 | 16,
      stage?: Parameters<typeof temporalUpscalerStageStorageBindings>[0],
    ) => {
      const s = sampled.length;
      const bg = device
        .createBindGroup({
          layout: prog.layout,
          entries: [
            ...sampled.map((v, i) => ({
              binding: i,
              resource: { kind: 'textureView' as const, value: v.view },
            })),
            { binding: s, resource: { kind: 'sampler' as const, value: prog.sampler } },
            { binding: s + 1, resource: { kind: 'buffer' as const, value: { buffer: paramsBuf } } },
            ...outputs.map((v, i) => ({
              binding: s + 2 + i,
              resource: { kind: 'textureView' as const, value: v.view },
            })),
            ...(stage ? temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, rfBuf) : []),
          ],
        })
        .unwrap();
      const cp = enc.beginComputePass({});
      cp.setPipeline(prog.pipeline);
      cp.setBindGroup(0, bg);
      cp.dispatchWorkgroups(Math.ceil(opts.inW / wg), Math.ceil(opts.inH / wg));
      cp.end();
    };

    const bgClear = device
      .createBindGroup({
        layout: pClear.layout,
        entries: [
          { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
        ],
      })
      .unwrap();
    {
      const cp = enc.beginComputePass({});
      cp.setPipeline(pClear.pipeline);
      cp.setBindGroup(0, bgClear);
      cp.dispatchWorkgroups(Math.ceil(opts.inW / 8), Math.ceil(opts.inH / 8));
      cp.end();
    }

    dispatch(pDilate, [sceneTemporal], [dilated, dilateEdge], 8, 'dilate');
    dispatch(
      pAnalyze,
      [scene, dilated, prevGuide, prevMoire, prevTemp, coverage, dilateEdge],
      [inGcs, histGcs, moireOut, decOut],
      8,
      'analyze',
    );
    enc.copyBufferToBuffer(rfBuf, 0, rfBeforeRb, 0, rfBytes);

    dispatch(pResGuide, [dilated, resGuideSnap], [resGuideReproj], 8);
    dispatch(pClamp, [inGcs, histGcs], [clampIn, clampHist], 16);
    dispatch(pMeasure, [inGcs, clampIn, clampHist, moireOut], [rawPrev, deltaPrev], 16);
    dispatch(pResClamp, [inGcs, resGuideReproj, deltaPrev], [resClampIn, resClampHist], 16);
    dispatch(pResMeasure, [inGcs, resClampIn, resClampHist, deltaPrev], [rawRes, deltaRes], 16);
    dispatch(
      pReject,
      [inGcs, histGcs, rawPrev, deltaPrev, decOut, resGuideReproj, rawRes, deltaRes],
      [guideOut, decisionOut],
      16,
      'reject',
    );
    enc.copyBufferToBuffer(rfBuf, 0, rfAfterRb, 0, rfBytes);

    dispatch(pSpatial, [scene, decisionOut], [spatialOut], 8);
    dispatch(
      pRecon,
      [
        scene,
        dilated,
        prevColor,
        prevTemp,
        prevMeta,
        decisionOut,
        secondary,
        coverage,
        spatialOut,
        resColor,
        resMeta,
        dilateEdge,
      ],
      [colorOut, tempOut, metaOut],
      8,
      'reconstruct',
    );
    enc.copyTextureToBuffer(
      { texture: colorOut.t },
      { buffer: colRb, bytesPerRow: colBpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: decisionOut.t },
      { buffer: decisRb, bytesPerRow: decBpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const rfBefore = new Uint32Array(await readMappedBytes(rfBeforeRb));
    const rfAfter = new Uint32Array(await readMappedBytes(rfAfterRb));

    const colRaw = new Uint8Array(await readMappedBytes(colRb));
    const decRaw = new Uint8Array(await readMappedBytes(decisRb));
    const { colorRgba, decisionU8 } = unpackSnapshotOverwriteReadback(
      opts.inW,
      opts.inH,
      colBpr,
      decBpr,
      preExp,
      colRaw,
      decRaw,
    );
    return { rfBefore, rfAfter, colorRgba, decisionU8 };
  } finally {
    device.destroyBuffer(decisRb).unwrap();
    device.destroyBuffer(colRb).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(rfAfterRb).unwrap();
    device.destroyBuffer(rfBeforeRb).unwrap();
    device.destroyBuffer(rfBuf).unwrap();
    device.destroyBuffer(prevAtomicsBuf).unwrap();
    for (const t of texs) device.destroyTexture(t).unwrap();
  }
}

export async function runComposeTranslucencyGpu(
  device: RhiDevice,
  opts: {
    readonly inW: number;
    readonly inH: number;
    readonly physW?: number;
    readonly physH?: number;
    readonly raster?: boolean;
    readonly validRect: readonly [number, number, number, number];
    readonly hasSeparateOpaque?: boolean;
    readonly hasTransAnim?: boolean;
    readonly opaqueAt: (x: number, y: number) => Rgba;
    readonly transAt: (x: number, y: number) => Rgba;
    readonly pixelAnimAt?: (x: number, y: number) => boolean;
    readonly transAnimAt?: (x: number, y: number) => boolean;
  },
) {
  const isRaster = opts.raster === true;
  const vis = isRaster ? 2 : 4;
  const shader = webgpu
    .createShaderModuleImmediate(device, {
      label: 'temporal_upscaler_compose_translucency',
      code: isRaster
        ? TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL
        : TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_WGSL,
    })
    .unwrap();
  const bgl = device
    .createBindGroupLayout({
      label: 'compose.bgl',
      entries: [
        {
          binding: 0,
          visibility: vis,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: vis,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: vis,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 3,
          visibility: vis,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        { binding: 4, visibility: vis, sampler: { type: 'filtering' } },
        { binding: 5, visibility: vis, buffer: { type: 'uniform' } },
        ...(isRaster
          ? []
          : [
              {
                binding: 6,
                visibility: 4,
                storageTexture: {
                  access: 'write-only' as const,
                  format: 'rgba16float' as const,
                  viewDimension: '2d' as const,
                },
              },
              {
                binding: 7,
                visibility: 4,
                storageTexture: {
                  access: 'write-only' as const,
                  format: 'rgba16float' as const,
                  viewDimension: '2d' as const,
                },
              },
            ]),
      ],
    })
    .unwrap();
  const pl = device.createPipelineLayout({ bindGroupLayouts: [bgl] }).unwrap();
  const pipe = isRaster
    ? device
        .createRenderPipeline({
          label: 'compose.raster.pipe',
          layout: pl,
          vertex: { module: shader, entryPoint: 'temporal_upscaler_fullscreen' },
          fragment: {
            module: shader,
            entryPoint: 'temporal_upscaler_compose_translucency_fragment',
            targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
          },
        })
        .unwrap()
    : device
        .createComputePipeline({
          label: 'compose.pipe',
          layout: pl,
          compute: { module: shader, entryPoint: 'temporal_upscaler_compose_translucency' },
        })
        .unwrap();
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' }).unwrap();
  const pW = opts.physW ?? opts.inW;
  const pH = opts.physH ?? opts.inH;
  const texs: RhiTexture[] = [];
  const mk = (label: string, format: TextureFormat) => {
    const t = device
      .createTexture({
        label,
        size: { width: pW, height: pH },
        format,
        usage: 1 | 2 | 4 | (isRaster ? 16 : 8),
      })
      .unwrap();
    texs.push(t);
    return { t, view: device.createTextureView(t, {}).unwrap() };
  };
  const opaque = mk('ct.op', 'rgba16float');
  const trans = mk('ct.tr', 'rgba16float');
  const dec = mk('ct.dec', 'rgba8unorm');
  const tAnim = mk('ct.ta', 'rgba8unorm');
  const outGcs = mk('ct.gcs', 'rgba16float');
  const outScene = mk('ct.scn', 'rgba16float');
  const paramsBuf = device
    .createBuffer({ label: 'ct.p', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const bpr = Math.ceil((opts.inW * 8) / 256) * 256;
  const gcsRb = device
    .createBuffer({ label: 'ct.gRb', size: bpr * opts.inH, usage: 8 | 1 })
    .unwrap();
  const scnRb = device
    .createBuffer({ label: 'ct.sRb', size: bpr * opts.inH, usage: 8 | 1 })
    .unwrap();

  try {
    writeHalfTex(device, opaque.t, pW, pH, opts.opaqueAt);
    writeHalfTex(device, trans.t, pW, pH, opts.transAt);
    writeU8Tex(device, dec.t, pW, pH, (x, y) => [1, 1, opts.pixelAnimAt?.(x, y) ? 4 / 255 : 0, 0]);
    writeU8Tex(device, tAnim.t, pW, pH, (x, y) => [opts.transAnimAt?.(x, y) ? 1 : 0, 0, 0, 0]);

    const pb = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
    const pf = new Float32Array(pb);
    const pu = new Uint32Array(pb);
    pf[4] = opts.inW;
    pf[5] = opts.inH;
    pf[6] = opts.inW;
    pf[7] = opts.inH;
    pf[14] = opts.inW;
    pf[15] = opts.inH;
    pf[22] = 1;
    pf[23] = 1;
    const [minX, minY, maxX, maxY] = opts.validRect;
    const trFlags = 1 | (opts.hasSeparateOpaque !== false ? 2 : 0) | (opts.hasTransAnim ? 4 : 0);
    pu[78] = (10 | ((minX & 0x3fff) << 4) | ((minY & 0x3fff) << 18)) >>> 0;
    pu[79] = (trFlags | ((maxX & 0x3fff) << 4) | ((maxY & 0x3fff) << 18)) >>> 0;
    pf[80] = 1;
    pf[81] = 1;
    pf[82] = 1;
    device.queue.writeBuffer(paramsBuf, 0, new Uint8Array(pb)).unwrap();

    const bg = device
      .createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: { kind: 'textureView', value: opaque.view } },
          { binding: 1, resource: { kind: 'textureView', value: trans.view } },
          { binding: 2, resource: { kind: 'textureView', value: dec.view } },
          { binding: 3, resource: { kind: 'textureView', value: tAnim.view } },
          { binding: 4, resource: { kind: 'sampler', value: sampler } },
          { binding: 5, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
          ...(isRaster
            ? []
            : [
                { binding: 6, resource: { kind: 'textureView' as const, value: outGcs.view } },
                { binding: 7, resource: { kind: 'textureView' as const, value: outScene.view } },
              ]),
        ],
      })
      .unwrap();
    const enc = device.createCommandEncoder().unwrap();
    if (isRaster) {
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: outGcs.view, loadOp: 'clear', storeOp: 'store' },
          { view: outScene.view, loadOp: 'clear', storeOp: 'store' },
        ],
      });
      rp.setPipeline(
        pipe as ReturnType<RhiDevice['createRenderPipeline']> extends { unwrap(): infer P }
          ? P
          : never,
      );
      rp.setBindGroup(0, bg);
      rp.draw(3);
      rp.end();
    } else {
      const cp = enc.beginComputePass({});
      cp.setPipeline(
        pipe as ReturnType<RhiDevice['createComputePipeline']> extends { unwrap(): infer P }
          ? P
          : never,
      );
      cp.setBindGroup(0, bg);
      cp.dispatchWorkgroups(Math.ceil(opts.inW / 8), Math.ceil(opts.inH / 8));
      cp.end();
    }
    enc.copyTextureToBuffer(
      { texture: outGcs.t },
      { buffer: gcsRb, bytesPerRow: bpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: outScene.t },
      { buffer: scnRb, bytesPerRow: bpr, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const decodeHalf = async (rb: RhiBuffer) => {
      const raw = new Uint8Array(await readMappedBytes(rb));
      const out = new Float32Array(opts.inW * opts.inH * 4);
      for (let y = 0; y < opts.inH; y++) {
        const row = new Uint16Array(raw.buffer, raw.byteOffset + y * bpr, opts.inW * 4);
        for (let x = 0; x < opts.inW; x++) {
          const o = (y * opts.inW + x) * 4;
          out[o] = halfFloat.f16ToF32(row[x * 4] ?? 0);
          out[o + 1] = halfFloat.f16ToF32(row[x * 4 + 1] ?? 0);
          out[o + 2] = halfFloat.f16ToF32(row[x * 4 + 2] ?? 0);
          out[o + 3] = halfFloat.f16ToF32(row[x * 4 + 3] ?? 0);
        }
      }
      return out;
    };
    const gcsRgba = await decodeHalf(gcsRb);
    const sceneRgba = await decodeHalf(scnRb);
    return {
      gcsRgba,
      sceneRgba,
      gcsAt: (x: number, y: number): readonly [number, number, number, number] => {
        const o = (y * opts.inW + x) * 4;
        return [gcsRgba[o] ?? 0, gcsRgba[o + 1] ?? 0, gcsRgba[o + 2] ?? 0, gcsRgba[o + 3] ?? 0];
      },
    };
  } finally {
    device.destroyBuffer(scnRb).unwrap();
    device.destroyBuffer(gcsRb).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    for (const t of texs) device.destroyTexture(t).unwrap();
  }
}
