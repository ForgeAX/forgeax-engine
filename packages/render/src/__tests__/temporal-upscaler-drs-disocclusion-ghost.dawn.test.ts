import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, MeshFilter, MeshRenderer, perspective } from '../components/index.js';
import { Materials } from '../index';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { half, unhalf } from './temporal-upscaler-feedback';
import {
  createTemporalUpscalerClearPrevProgram,
  createTemporalUpscalerProgram,
  flickerTerms,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_ANALYSIS_FORMATS,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
  type TemporalUpscalerStage,
  temporalUpscalerStageStorageBindings,
  temporalUpscalerStageWorkgroupSize,
} from './temporal-upscaler-program.fixture';

function halton(index: number, base: number): number {
  let f = 1;
  let r = 0;
  let i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

function smcs(c: number): number {
  const g = c / (c + 0.17);
  return g * g;
}

function buildInputFrameData(
  inW: number,
  inH: number,
  bgLin: number,
  mvU: number,
): { sceneData: number[]; opaqueData: number[]; tempData: number[] } {
  const sceneData: number[] = [];
  const opaqueData: number[] = [];
  const tempData: number[] = [];
  const luma = Math.sqrt(smcs(bgLin));
  const bgDepth = Math.log2(1 + 10.0);
  for (let i = 0; i < inW * inH; i++) {
    sceneData.push(bgLin, bgLin, bgLin, 1);
    opaqueData.push(luma, 0, 0, 1);
    tempData.push(mvU, 0, bgDepth, 0);
  }
  return { sceneData, opaqueData, tempData };
}

function buildCoverageData(outW: number, outH: number, mvU: number): number[] {
  const covData: number[] = [];
  const bgDepth = Math.log2(1 + 10.0);
  for (let i = 0; i < outW * outH; i++) {
    covData.push(mvU, 0, bgDepth, 0);
  }
  return covData;
}

function buildDisocclusionPatch(
  outW: number,
  outH: number,
  bgLin: number,
  ghostLin: number,
  bgSpeedOut: number,
  mvU: number,
): { patch: number[]; prevTempPatch: number[] } {
  const patch: number[] = [];
  const prevTempPatch: number[] = [];
  const fgMvU = (bgSpeedOut * 5.0) / outW;
  const fgDepth = Math.log2(1 + 2.0);
  const bgDepth = Math.log2(1 + 10.0);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const fg = x >= 20 && x < 60;
      const c = fg ? ghostLin : bgLin;
      patch.push(c, c, c, 1);
      prevTempPatch.push(fg ? fgMvU : mvU, 0, fg ? fgDepth : bgDepth, 0);
    }
  }
  return { patch, prevTempPatch };
}

function buildTemporalUpscalerParamsBuffer(
  f: number,
  inW: number,
  inH: number,
  outW: number,
  outH: number,
  jx: number,
  jy: number,
  prevJx: number,
  prevJy: number,
): ArrayBuffer {
  const data = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
  const fl = new Float32Array(data);
  const u32 = new Uint32Array(data);
  fl.set([jx, jy, prevJx, prevJy, inW, inH, inW, inH]);
  fl[14] = outW;
  fl[15] = outH;
  const hasHistory = f > 0 ? 1 : 0;
  u32[8] = hasHistory;
  u32[9] = hasHistory;
  u32[10] = f;
  u32[11] = 0;
  u32[12] = 1; // hasCoverage = 1 (output-res opaque-depth coverage)
  fl[13] = 1 / 60;
  fl[16] = 0.0013;
  const ft = flickerTerms(1 / 60, inW);
  fl[20] = ft.invThreshold;
  fl[21] = ft.invMaxParallax;
  fl[22] = 1.0;
  for (let i = 0; i < 4; i++) {
    fl[24 + i * 5] = 1;
    fl[40 + i * 5] = 1;
  }
  fl[58] = -1;
  return data;
}

function measureDisocclusionRegion(
  outColor: number[],
  outW: number,
  bgLin: number,
  shift: number,
): { maxGhostErr: number; maxCheckerDelta: number } {
  let maxGhostErr = 0;
  let maxCheckerDelta = 0;
  for (let y = 12; y < 16; y++) {
    for (let x = 28 + shift; x < 44 + shift; x++) {
      const v = outColor[(y * outW + x) * 4] ?? 0;
      maxGhostErr = Math.max(maxGhostErr, Math.abs(v - bgLin));
      const right = outColor[(y * outW + x + 1) * 4] ?? 0;
      const down = outColor[((y + 1) * outW + x) * 4] ?? 0;
      maxCheckerDelta = Math.max(maxCheckerDelta, Math.abs(v - right), Math.abs(v - down));
    }
  }
  return { maxGhostErr, maxCheckerDelta };
}

describe('TemporalUpscaler 50% DRS disocclusion history clamp regression', () => {
  it('clamps stale output-res history on parallax disocclusion at 50% DRS even when input-res decision sets disableClamp', {
    timeout: 240_000,
  }, async () => {
    const device = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    const createShaderModule = (d: Parameters<typeof webgpu.createShaderModuleImmediate>[1]) =>
      webgpu.createShaderModuleImmediate(device, d);

    const inW = 64;
    const inH = 16;
    const outW = 128;
    const outH = 32;
    const frame = {
      runtime: { device, immediateShaderModuleFactory: { createShaderModule } },
    } as unknown as RenderPipelineFrame;

    const stageNames: readonly TemporalUpscalerStage[] = [
      'dilate',
      'analyze',
      'moireClamp',
      'moireMeasure',
      'moireUpdate',
      'moireHistory',
      'clamp',
      'measure',
      'reject',
      'spatial',
      'reconstruct',
    ];
    const clearPrevProg = createTemporalUpscalerClearPrevProgram(frame);
    const programs = Object.fromEntries(
      stageNames.map((s) => [s, createTemporalUpscalerProgram(frame, s)]),
    ) as Record<TemporalUpscalerStage, ReturnType<typeof createTemporalUpscalerProgram>>;

    const textures: ReturnType<typeof device.createTexture> extends { unwrap(): infer T }
      ? T[]
      : never = [];
    const makeTex = (
      label: string,
      width: number,
      height: number,
      format: 'rgba16float' | 'rgba8unorm',
    ) => {
      const texture = device
        .createTexture({ label, size: { width, height }, format, usage: 1 | 2 | 4 | 8 })
        .unwrap();
      textures.push(texture);
      return {
        texture,
        view: device.createTextureView(texture, {}).unwrap(),
        width,
        height,
        format,
      };
    };

    const paramsBuf = device
      .createBuffer({ label: 'params', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
      .unwrap();
    const prevAtomicsBuf = device
      .createBuffer({
        label: 'prevAtomics',
        size: Math.ceil(inW / 8) * Math.ceil(inH / 8) * 64 * 2 * 4,
        usage: 128 | 8 | 4,
      })
      .unwrap();
    const reprojFieldBuf = device
      .createBuffer({ label: 'reprojField', size: inW * inH * 16, usage: 128 | 8 | 4 })
      .unwrap();

    try {
      const scene = makeTex('scene', inW, inH, 'rgba16float');
      const opaque = makeTex('opaque', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.opaque);
      const sceneTemporal = makeTex('sceneTemporal', inW, inH, 'rgba16float');
      const dilated = makeTex('dilated', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilated);
      const dilateEdge = makeTex(
        'dilateEdge',
        inW,
        inH,
        TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilateEdge,
      );
      const inputGcs = makeTex('inputGcs', inW, inH, 'rgba16float');
      const historyGcs = makeTex('historyGcs', inW, inH, 'rgba16float');
      const reprojectedMoire = makeTex(
        'reprojectedMoire',
        inW,
        inH,
        TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire,
      );
      const decimate = makeTex('decimate', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decimate);
      const resurrected = makeTex('resurrected', inW, inH, 'rgba16float');
      const moireField = makeTex('moireField', inW, inH, 'rgba16float');
      const moireRaw = makeTex('moireRaw', inW, inH, 'rgba16float');
      const moireUpdate = makeTex('moireUpdate', inW, inH, 'rgba16float');
      const moireError = makeTex('moireError', inW, inH, 'rgba16float');
      const clampedInput = makeTex('clampedInput', inW, inH, 'rgba16float');
      const clampedHistory = makeTex('clampedHistory', inW, inH, 'rgba16float');
      const clampEnergy = makeTex('clampEnergy', inW, inH, 'rgba16float');
      const clampDelta = makeTex('clampDelta', inW, inH, 'rgba16float');
      const resEnergy = makeTex('resEnergy', inW, inH, 'rgba16float');
      const resDelta = makeTex('resDelta', inW, inH, 'rgba16float');
      const decision = makeTex('decision', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decision);
      const spatial = makeTex('spatial', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.spatial);
      const secondary = makeTex('secondary', outW, outH, 'rgba8unorm');
      const coverage = makeTex('coverage', outW, outH, 'rgba16float');
      const resColor = makeTex('resColor', outW, outH, 'rgba16float');
      const resMeta = makeTex('resMeta', outW, outH, 'rgba8unorm');

      const makeHist = (i: number) => ({
        color: makeTex(`histColor-${i}`, outW, outH, 'rgba16float'),
        temporal: makeTex(`histTemporal-${i}`, outW, outH, 'rgba16float'),
        meta: makeTex(`histMeta-${i}`, outW, outH, 'rgba8unorm'),
        guide: makeTex(`histGuide-${i}`, inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.guide),
        moire: makeTex(`histMoire-${i}`, inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire),
      });
      const hist = [makeHist(0), makeHist(1)] as const;

      const upload = (t: ReturnType<typeof makeTex>, vals: number[]) => {
        const bpp = t.format === 'rgba16float' ? 2 : 1;
        const data =
          bpp === 2
            ? new Uint16Array(vals.map(half))
            : new Uint8Array(vals.map((v) => Math.max(0, Math.min(255, Math.round(v * 255)))));
        device.queue
          .writeTexture(
            { texture: t.texture },
            data,
            { bytesPerRow: t.width * 4 * bpp, rowsPerImage: t.height },
            { width: t.width, height: t.height },
          )
          .unwrap();
      };

      const readTex = async (t: ReturnType<typeof makeTex>): Promise<number[]> => {
        const bpp = t.format === 'rgba16float' ? 2 : 1;
        const rowBytes = Math.ceil((t.width * 4 * bpp) / 256) * 256;
        const buf = device
          .createBuffer({ label: 'read', size: rowBytes * t.height, usage: 1 | 8 })
          .unwrap();
        try {
          const enc = device.createCommandEncoder().unwrap();
          enc.copyTextureToBuffer(
            { texture: t.texture },
            { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: t.height },
            { width: t.width, height: t.height },
          );
          device.queue.submit([enc.finish().unwrap()]).unwrap();
          const mapped = (await buf.mapAsync(1)).unwrap();
          const raw = mapped.getMappedRange().unwrap().slice(0);
          mapped.unmap();
          const out: number[] = [];
          for (let y = 0; y < t.height; y++) {
            const off = y * rowBytes;
            const u16 = new Uint16Array(raw, off, t.width * 4);
            for (let i = 0; i < u16.length; i++) out.push(unhalf(u16[i] ?? 0));
          }
          return out;
        } finally {
          device.destroyBuffer(buf).unwrap();
        }
      };

      const bind = (
        stage: TemporalUpscalerStage,
        reads: ReturnType<typeof makeTex>[],
        writes: ReturnType<typeof makeTex>[],
      ) => {
        const p = programs[stage];
        const n = reads.length;
        return device
          .createBindGroup({
            layout: p.layout,
            entries: [
              ...reads.map((s, i) => ({
                binding: i,
                resource: { kind: 'textureView' as const, value: s.view },
              })),
              { binding: n, resource: { kind: 'sampler', value: p.sampler } },
              { binding: n + 1, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
              ...writes.map((s, i) => ({
                binding: n + 2 + i,
                resource: { kind: 'textureView' as const, value: s.view },
              })),
              ...temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, reprojFieldBuf),
            ],
          })
          .unwrap();
      };

      let readIdx: 0 | 1 = 0;
      let prevJx = 0;
      let prevJy = 0;
      const bgLin = 0.0005;
      const ghostLin = 0.03;
      const bgSpeedOut = 2.0;

      for (let f = 0; f < 8; f++) {
        const jx = (halton((f % 37) + 1, 2) - 0.5) / inW;
        const jy = (halton((f % 37) + 1, 3) - 0.5) / inH;
        const mvU = f >= 3 ? bgSpeedOut / outW : 0;
        const { sceneData, opaqueData, tempData } = buildInputFrameData(inW, inH, bgLin, mvU);
        upload(scene, sceneData);
        upload(opaque, opaqueData);
        upload(sceneTemporal, tempData);
        upload(coverage, buildCoverageData(outW, outH, mvU));

        // Model an output-res parallax disocclusion at 50% DRS:
        // previous output-res history belonged to a close bright foreground pillar (depth = 2.0,
        // color = ghostLin) that just slid away to reveal the dark background (depth = 10.0,
        // color = bgLin) while input-res guide/decision stayed matched on the background.
        if (f === 3) {
          const { patch, prevTempPatch } = buildDisocclusionPatch(
            outW,
            outH,
            bgLin,
            ghostLin,
            bgSpeedOut,
            mvU,
          );
          upload(hist[readIdx].color, patch);
          upload(hist[readIdx].temporal, prevTempPatch);
        }

        const data = buildTemporalUpscalerParamsBuffer(
          f,
          inW,
          inH,
          outW,
          outH,
          jx,
          jy,
          prevJx,
          prevJy,
        );
        device.queue.writeBuffer(paramsBuf, 0, data).unwrap();

        const r = hist[readIdx];
        const w = hist[readIdx === 0 ? 1 : 0];
        const enc = device.createCommandEncoder().unwrap();
        {
          const cp = enc.beginComputePass();
          cp.setPipeline(clearPrevProg.pipeline);
          cp.setBindGroup(
            0,
            device
              .createBindGroup({
                layout: clearPrevProg.layout,
                entries: [
                  { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
                  { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
                ],
              })
              .unwrap(),
          );
          cp.dispatchWorkgroups(Math.ceil(inW / 8), Math.ceil(inH / 8));
          cp.end();
        }
        const dispatch = (
          stage: TemporalUpscalerStage,
          reads: ReturnType<typeof makeTex>[],
          writes: ReturnType<typeof makeTex>[],
          dw: number,
          dh: number,
        ) => {
          const p = programs[stage];
          const g = temporalUpscalerStageWorkgroupSize(stage);
          const stagePass = enc.beginComputePass();
          stagePass.setPipeline(p.pipeline);
          stagePass.setBindGroup(0, bind(stage, reads, writes));
          stagePass.dispatchWorkgroups(Math.ceil(dw / g), Math.ceil(dh / g));
          stagePass.end();
        };
        dispatch('dilate', [sceneTemporal], [dilated, dilateEdge], inW, inH);
        dispatch(
          'analyze',
          [scene, dilated, r.guide, r.moire, r.temporal, coverage, dilateEdge],
          [inputGcs, historyGcs, reprojectedMoire, decimate],
          inW,
          inH,
        );
        dispatch('moireClamp', [opaque, reprojectedMoire, scene], [moireField], inW, inH);
        dispatch('moireMeasure', [moireField], [moireRaw], inW, inH);
        dispatch('moireUpdate', [moireRaw, moireField, reprojectedMoire], [moireUpdate], inW, inH);
        dispatch(
          'moireHistory',
          [moireUpdate, moireField, reprojectedMoire, historyGcs, dilateEdge],
          [w.moire, moireError],
          inW,
          inH,
        );
        dispatch('clamp', [inputGcs, historyGcs], [clampedInput, clampedHistory], inW, inH);
        dispatch(
          'measure',
          [inputGcs, clampedInput, clampedHistory, moireError],
          [clampEnergy, clampDelta],
          inW,
          inH,
        );
        dispatch(
          'reject',
          [
            inputGcs,
            historyGcs,
            clampEnergy,
            clampDelta,
            decimate,
            resurrected,
            resEnergy,
            resDelta,
          ],
          [w.guide, decision],
          inW,
          inH,
        );
        dispatch('spatial', [scene, decision], [spatial], inW, inH);
        dispatch(
          'reconstruct',
          [
            scene,
            dilated,
            r.color,
            r.temporal,
            r.meta,
            decision,
            secondary,
            coverage,
            spatial,
            resColor,
            resMeta,
            dilateEdge,
          ],
          [w.color, w.temporal, w.meta],
          outW,
          outH,
        );
        device.queue.submit([enc.finish().unwrap()]).unwrap();
        readIdx = readIdx === 0 ? 1 : 0;
        prevJx = jx;
        prevJy = jy;
      }

      const outColor = await readTex(hist[readIdx].color);
      const shift = Math.round(5 * bgSpeedOut);
      const { maxGhostErr, maxCheckerDelta } = measureDisocclusionRegion(
        outColor,
        outW,
        bgLin,
        shift,
      );
      expect(maxGhostErr).toBeLessThan(0.001);
      expect(maxCheckerDelta).toBeLessThan(0.0005);
    } finally {
      for (const t of textures) device.destroyTexture(t).unwrap();
      device.destroyBuffer(paramsBuf).unwrap();
      device.destroyBuffer(prevAtomicsBuf).unwrap();
      device.destroyBuffer(reprojFieldBuf).unwrap();
    }
  });

  it('rescales previous and resurrection GCS guides across auto-exposure changes (PreExposureCorrectGCS)', {
    timeout: 240_000,
  }, async () => {
    const device = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    const createShaderModule = (d: Parameters<typeof webgpu.createShaderModuleImmediate>[1]) =>
      webgpu.createShaderModuleImmediate(device, d);
    const inW = 16;
    const inH = 16;
    const frameStub = {
      runtime: { device, immediateShaderModuleFactory: { createShaderModule } },
    } as unknown as RenderPipelineFrame;
    const programs: Record<
      'dilate' | 'analyze' | 'resurrectGuide',
      ReturnType<typeof createTemporalUpscalerProgram>
    > = {
      dilate: createTemporalUpscalerProgram(frameStub, 'dilate', false),
      analyze: createTemporalUpscalerProgram(frameStub, 'analyze', false),
      resurrectGuide: createTemporalUpscalerProgram(frameStub, 'resurrectGuide', false),
    };
    const textures: ReturnType<typeof device.createTexture>['value'][] = [];
    const makeTex = (label: string, format: 'rgba16float' | 'rgba8unorm') => {
      const tex = device
        .createTexture({
          label,
          size: { width: inW, height: inH, depthOrArrayLayers: 1 },
          format,
          usage: 1 | 2 | 4 | 8,
        })
        .unwrap();
      textures.push(tex);
      return { texture: tex, view: device.createTextureView(tex, { label }).unwrap(), format };
    };
    const clearPrevProg = createTemporalUpscalerClearPrevProgram(frameStub);
    const paramsBuf = device
      .createBuffer({
        label: 'temporal-upscaler-exp-params',
        size: TEMPORAL_UPSCALER_PARAMS_BYTES,
        usage: 64 | 8,
      })
      .unwrap();
    const prevAtomicsBuf = device
      .createBuffer({
        label: 'prevAtomics',
        size: Math.ceil(inW / 8) * Math.ceil(inH / 8) * 64 * 2 * 4,
        usage: 128 | 8 | 4,
      })
      .unwrap();
    const reprojFieldBuf = device
      .createBuffer({ label: 'reprojField', size: inW * inH * 16, usage: 128 | 8 | 4 })
      .unwrap();
    try {
      const scene = makeTex('scene', 'rgba16float');
      const sceneTemporal = makeTex('sceneTemporal', 'rgba16float');
      const prevTemporal = makeTex('prevTemporal', 'rgba16float');
      const dilated = makeTex('dilated', 'rgba16float');
      const dilateEdge = makeTex('dilateEdge', 'rgba8unorm');
      const prevGuide = makeTex('prevGuide', 'rgba16float');
      const prevMoire = makeTex('prevMoire', 'rgba16float');
      const resGuide = makeTex('resGuide', 'rgba16float');
      const inputGcs = makeTex('inputGcs', 'rgba16float');
      const historyGcs = makeTex('historyGcs', 'rgba16float');
      const reprojMoire = makeTex('reprojMoire', 'rgba16float');
      const decimate = makeTex('decimate', 'rgba8unorm');
      const resurrected = makeTex('resurrected', 'rgba16float');

      const upload = (
        t: ReturnType<typeof makeTex>,
        rgba: readonly [number, number, number, number],
      ) => {
        const vals: number[] = [];
        for (let i = 0; i < inW * inH; i++) vals.push(rgba[0], rgba[1], rgba[2], rgba[3]);
        const data = new Uint16Array(vals.map(half));
        device.queue
          .writeTexture(
            { texture: t.texture },
            data,
            { bytesPerRow: inW * 8, rowsPerImage: inH },
            { width: inW, height: inH },
          )
          .unwrap();
      };
      const readCenter = async (t: ReturnType<typeof makeTex>) => {
        const rowBytes = Math.ceil((inW * 8) / 256) * 256;
        const buf = device
          .createBuffer({ label: 'read', size: rowBytes * inH, usage: 1 | 8 })
          .unwrap();
        try {
          const enc = device.createCommandEncoder().unwrap();
          enc.copyTextureToBuffer(
            { texture: t.texture },
            { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: inH },
            { width: inW, height: inH },
          );
          device.queue.submit([enc.finish().unwrap()]).unwrap();
          const mapped = (await buf.mapAsync(1)).unwrap();
          const raw = mapped.getMappedRange().unwrap().slice(0);
          mapped.unmap();
          const u16 = new Uint16Array(raw, Math.floor(inH / 2) * rowBytes, inW * 4);
          const o = Math.floor(inW / 2) * 4;
          return [
            unhalf(u16[o] ?? 0),
            unhalf(u16[o + 1] ?? 0),
            unhalf(u16[o + 2] ?? 0),
            unhalf(u16[o + 3] ?? 0),
          ];
        } finally {
          device.destroyBuffer(buf).unwrap();
        }
      };

      const linear = 0.02;
      const gcsAt = (e: number) => (linear * e) / (linear * e + 0.17);
      const curExp = 8.0;
      const prevExp = 1.0;
      const resExp = 2.0;
      const depth = Math.log2(1 + 5.0);
      upload(scene, [linear, linear, linear, 1]);
      upload(sceneTemporal, [0, 0, depth, 0]);
      upload(prevTemporal, [0, 0, depth, 0]);
      upload(prevGuide, [gcsAt(prevExp), gcsAt(prevExp), gcsAt(prevExp), 1]);
      upload(prevMoire, [gcsAt(prevExp), 0, 0, 0]);
      upload(resGuide, [gcsAt(resExp), gcsAt(resExp), gcsAt(resExp), 1]);

      const data = buildTemporalUpscalerParamsBuffer(2, inW, inH, inW, inH, 0, 0, 0, 0);
      const fl = new Float32Array(data);
      const u32 = new Uint32Array(data);
      u32[12] = 0; // no coverage
      fl[22] = curExp;
      fl[23] = prevExp;
      for (let i = 0; i < 4; i++) fl[60 + i * 5] = 1; // identity clipToResurrectionClip
      u32[76] = 1;
      fl[77] = resExp;
      device.queue.writeBuffer(paramsBuf, 0, data).unwrap();

      const enc = device.createCommandEncoder().unwrap();
      {
        const cp = enc.beginComputePass();
        cp.setPipeline(clearPrevProg.pipeline);
        cp.setBindGroup(
          0,
          device
            .createBindGroup({
              layout: clearPrevProg.layout,
              entries: [
                { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
                { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
              ],
            })
            .unwrap(),
        );
        cp.dispatchWorkgroups(Math.ceil(inW / 8), Math.ceil(inH / 8));
        cp.end();
      }
      const dispatch = (
        stage: keyof typeof programs,
        reads: ReturnType<typeof makeTex>[],
        writes: ReturnType<typeof makeTex>[],
      ) => {
        const p = programs[stage];
        const entries = [
          ...reads.map((t, i) => ({
            binding: i,
            resource: { kind: 'textureView' as const, value: t.view },
          })),
          { binding: reads.length, resource: { kind: 'sampler' as const, value: p.sampler } },
          {
            binding: reads.length + 1,
            resource: { kind: 'buffer' as const, value: { buffer: paramsBuf } },
          },
          ...writes.map((t, i) => ({
            binding: reads.length + 2 + i,
            resource: { kind: 'textureView' as const, value: t.view },
          })),
          ...temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, reprojFieldBuf),
        ];
        const stagePass = enc.beginComputePass();
        stagePass.setPipeline(p.pipeline);
        stagePass.setBindGroup(0, device.createBindGroup({ layout: p.layout, entries }).unwrap());
        const g = temporalUpscalerStageWorkgroupSize(stage);
        stagePass.dispatchWorkgroups(Math.ceil(inW / g), Math.ceil(inH / g));
        stagePass.end();
      };
      dispatch('dilate', [sceneTemporal], [dilated, dilateEdge]);
      dispatch(
        'analyze',
        [scene, dilated, prevGuide, prevMoire, prevTemporal, prevTemporal, dilateEdge],
        [inputGcs, historyGcs, reprojMoire, decimate],
      );
      dispatch('resurrectGuide', [dilated, resGuide], [resurrected]);
      device.queue.submit([enc.finish().unwrap()]).unwrap();

      const expectedGcs = gcsAt(curExp);
      const [inR] = await readCenter(inputGcs);
      const [histR] = await readCenter(historyGcs);
      const [moireR] = await readCenter(reprojMoire);
      const [resR] = await readCenter(resurrected);
      expect(expectedGcs).toBeGreaterThan(0.45);
      expect(Math.abs((inR ?? 0) - expectedGcs)).toBeLessThan(0.003);
      expect(Math.abs((histR ?? 0) - expectedGcs)).toBeLessThan(0.003);
      expect(Math.abs((moireR ?? 0) - expectedGcs)).toBeLessThan(0.003);
      expect(Math.abs((resR ?? 0) - expectedGcs)).toBeLessThan(0.003);
    } finally {
      for (const t of textures) device.destroyTexture(t).unwrap();
      device.destroyBuffer(paramsBuf).unwrap();
      device.destroyBuffer(prevAtomicsBuf).unwrap();
      device.destroyBuffer(reprojFieldBuf).unwrap();
    }
  });

  it('clamps stale output-res history on the standard no-coverage (hasCoverage=0, dilatedPrev=1) 50% DRS path and matches full-coverage clamp', {
    timeout: 240_000,
  }, async () => {
    const device = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    const createShaderModule = (d: Parameters<typeof webgpu.createShaderModuleImmediate>[1]) =>
      webgpu.createShaderModuleImmediate(device, d);

    const inW = 64;
    const inH = 16;
    const outW = 128;
    const outH = 32;
    const frame = {
      runtime: { device, immediateShaderModuleFactory: { createShaderModule } },
    } as unknown as RenderPipelineFrame;

    const stageNames: readonly TemporalUpscalerStage[] = [
      'dilate',
      'analyze',
      'moireClamp',
      'moireMeasure',
      'moireUpdate',
      'moireHistory',
      'clamp',
      'measure',
      'reject',
      'spatial',
      'reconstruct',
    ];
    const programs = Object.fromEntries(
      stageNames.map((s) => [s, createTemporalUpscalerProgram(frame, s)]),
    ) as Record<TemporalUpscalerStage, ReturnType<typeof createTemporalUpscalerProgram>>;

    const textures: ReturnType<typeof device.createTexture> extends { unwrap(): infer T }
      ? T[]
      : never = [];
    const makeTex = (
      label: string,
      width: number,
      height: number,
      format: 'rgba16float' | 'rgba8unorm',
    ) => {
      const texture = device
        .createTexture({ label, size: { width, height }, format, usage: 1 | 2 | 4 | 8 })
        .unwrap();
      textures.push(texture);
      return {
        texture,
        view: device.createTextureView(texture, {}).unwrap(),
        width,
        height,
        format,
      };
    };

    const clearPrevProg = createTemporalUpscalerClearPrevProgram(frame);
    const paramsBuf = device
      .createBuffer({ label: 'params-nocov', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
      .unwrap();
    const prevAtomicsBuf = device
      .createBuffer({
        label: 'atomics-nocov',
        size: Math.max(8, Math.ceil(inW / 8) * Math.ceil(inH / 8) * 64 * 2 * 4),
        usage: 128 | 8 | 4,
      })
      .unwrap();
    const reprojFieldBuf = device
      .createBuffer({
        label: 'rf-nocov',
        size: Math.max(16, inW * inH * 16),
        usage: 128 | 8 | 4,
      })
      .unwrap();

    try {
      const scene = makeTex('scene', inW, inH, 'rgba16float');
      const opaque = makeTex('opaque', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.opaque);
      const sceneTemporal = makeTex('sceneTemporal', inW, inH, 'rgba16float');
      const _dilated = makeTex('dilated', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilated);
      const dilateEdge = makeTex(
        'dilateEdge',
        inW,
        inH,
        TEMPORAL_UPSCALER_ANALYSIS_FORMATS.dilateEdge,
      );
      const inputGcs = makeTex('inputGcs', inW, inH, 'rgba16float');
      const historyGcs = makeTex('historyGcs', inW, inH, 'rgba16float');
      const reprojectedMoire = makeTex(
        'reprojectedMoire',
        inW,
        inH,
        TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire,
      );
      const decimate = makeTex('decimate', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decimate);
      const resurrected = makeTex('resurrected', inW, inH, 'rgba16float');
      const moireField = makeTex('moireField', inW, inH, 'rgba16float');
      const moireRaw = makeTex('moireRaw', inW, inH, 'rgba16float');
      const moireUpdate = makeTex('moireUpdate', inW, inH, 'rgba16float');
      const moireError = makeTex('moireError', inW, inH, 'rgba16float');
      const clampedInput = makeTex('clampedInput', inW, inH, 'rgba16float');
      const clampedHistory = makeTex('clampedHistory', inW, inH, 'rgba16float');
      const clampEnergy = makeTex('clampEnergy', inW, inH, 'rgba16float');
      const clampDelta = makeTex('clampDelta', inW, inH, 'rgba16float');
      const resEnergy = makeTex('resEnergy', inW, inH, 'rgba16float');
      const resDelta = makeTex('resDelta', inW, inH, 'rgba16float');
      const decision = makeTex('decision', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.decision);
      const spatial = makeTex('spatial', inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.spatial);
      const secondary = makeTex('secondary', outW, outH, 'rgba8unorm');
      const dummyCoverage = makeTex('dummyCoverage', inW, inH, 'rgba16float');
      const resColor = makeTex('resColor', outW, outH, 'rgba16float');
      const resMeta = makeTex('resMeta', outW, outH, 'rgba8unorm');
      const outTempScratch = makeTex('outTempScratch', outW, outH, 'rgba16float');

      // Standard host leanTemporal history uses input-res dilated temporal history + output-res color/meta
      const hist = [0, 1].map((idx) => ({
        color: makeTex(`histColor-${idx}`, outW, outH, 'rgba16float'),
        temporal: makeTex(`histDilatedIn-${idx}`, inW, inH, 'rgba16float'),
        meta: makeTex(`histMeta-${idx}`, outW, outH, 'rgba8unorm'),
        guide: makeTex(`histGuide-${idx}`, inW, inH, 'rgba16float'),
        moire: makeTex(`histMoire-${idx}`, inW, inH, TEMPORAL_UPSCALER_ANALYSIS_FORMATS.moire),
      })) as [
        {
          color: ReturnType<typeof makeTex>;
          temporal: ReturnType<typeof makeTex>;
          meta: ReturnType<typeof makeTex>;
          guide: ReturnType<typeof makeTex>;
          moire: ReturnType<typeof makeTex>;
        },
        {
          color: ReturnType<typeof makeTex>;
          temporal: ReturnType<typeof makeTex>;
          meta: ReturnType<typeof makeTex>;
          guide: ReturnType<typeof makeTex>;
          moire: ReturnType<typeof makeTex>;
        },
      ];

      const upload = (t: ReturnType<typeof makeTex>, values: readonly number[]) => {
        const bpp = t.format === 'rgba16float' ? 8 : 4;
        const data =
          t.format === 'rgba16float'
            ? new Uint16Array(values.map(half))
            : new Uint8Array(values.map((v) => Math.max(0, Math.min(255, Math.round(v * 255)))));
        device.queue
          .writeTexture(
            { texture: t.texture },
            data,
            { bytesPerRow: t.width * bpp, rowsPerImage: t.height },
            { width: t.width, height: t.height },
          )
          .unwrap();
      };

      const readTex = async (t: ReturnType<typeof makeTex>) => {
        const rowBytes = Math.ceil((t.width * 8) / 256) * 256;
        const buf = device
          .createBuffer({ label: 'read', size: rowBytes * t.height, usage: 1 | 8 })
          .unwrap();
        try {
          const enc = device.createCommandEncoder().unwrap();
          enc.copyTextureToBuffer(
            { texture: t.texture },
            { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: t.height },
            { width: t.width, height: t.height },
          );
          device.queue.submit([enc.finish().unwrap()]).unwrap();
          const mapped = (await buf.mapAsync(1)).unwrap();
          const raw = mapped.getMappedRange().unwrap().slice(0);
          mapped.unmap();
          const out: number[] = [];
          for (let y = 0; y < t.height; y++) {
            const off = y * rowBytes;
            const u16 = new Uint16Array(raw, off, t.width * 4);
            for (let i = 0; i < u16.length; i++) out.push(unhalf(u16[i] ?? 0));
          }
          return out;
        } finally {
          device.destroyBuffer(buf).unwrap();
        }
      };

      const bind = (
        stage: TemporalUpscalerStage,
        reads: ReturnType<typeof makeTex>[],
        writes: ReturnType<typeof makeTex>[],
      ) => {
        const p = programs[stage];
        const n = reads.length;
        return device
          .createBindGroup({
            layout: p.layout,
            entries: [
              ...reads.map((s, i) => ({
                binding: i,
                resource: { kind: 'textureView' as const, value: s.view },
              })),
              { binding: n, resource: { kind: 'sampler', value: p.sampler } },
              { binding: n + 1, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
              ...writes.map((s, i) => ({
                binding: n + 2 + i,
                resource: { kind: 'textureView' as const, value: s.view },
              })),
              ...temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, reprojFieldBuf),
            ],
          })
          .unwrap();
      };

      let readIdx: 0 | 1 = 0;
      let prevJx = 0;
      let prevJy = 0;
      const bgLin = 0.0005;
      const ghostLin = 0.03;
      const bgSpeedOut = 2.0;

      for (let f = 0; f < 8; f++) {
        const jx = (halton((f % 37) + 1, 2) - 0.5) / inW;
        const jy = (halton((f % 37) + 1, 3) - 0.5) / inH;
        const mvU = f >= 3 ? bgSpeedOut / outW : 0;
        const { sceneData, opaqueData, tempData } = buildInputFrameData(inW, inH, bgLin, mvU);
        upload(scene, sceneData);
        upload(opaque, opaqueData);
        upload(sceneTemporal, tempData);

        const r = hist[readIdx];
        const w = hist[readIdx === 0 ? 1 : 0];

        if (f === 3) {
          const { patch } = buildDisocclusionPatch(outW, outH, bgLin, ghostLin, bgSpeedOut, mvU);
          upload(r.color, patch);
          // Input-res dilated previous temporal history (inW x inH = 64 x 16) matching standard host leanTemporal
          const prevInTemp: number[] = [];
          const fgMvU = (bgSpeedOut * 5.0) / outW;
          const fgDepth = Math.log2(1 + 2.0);
          const bgDepth = Math.log2(1 + 10.0);
          for (let y = 0; y < inH; y++) {
            for (let x = 0; x < inW; x++) {
              const fg = x >= 10 && x < 30;
              prevInTemp.push(fg ? fgMvU : mvU, 0, fg ? fgDepth : bgDepth, 0);
            }
          }
          upload(r.temporal, prevInTemp);
        }

        const data = buildTemporalUpscalerParamsBuffer(
          f,
          inW,
          inH,
          outW,
          outH,
          jx,
          jy,
          prevJx,
          prevJy,
        );
        const u32 = new Uint32Array(data);
        u32[12] = 0; // hasCoverage = 0 (standard host game entry!)
        u32[78] = 1 | 2 | 8; // dilatedPrev = 1 + reprojectionField + pixelAnimClamp
        device.queue.writeBuffer(paramsBuf, 0, data).unwrap();

        const enc = device.createCommandEncoder().unwrap();
        {
          const cp = enc.beginComputePass();
          cp.setPipeline(clearPrevProg.pipeline);
          cp.setBindGroup(
            0,
            device
              .createBindGroup({
                layout: clearPrevProg.layout,
                entries: [
                  { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
                  { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
                ],
              })
              .unwrap(),
          );
          cp.dispatchWorkgroups(Math.ceil(inW / 8), Math.ceil(inH / 8));
          cp.end();
        }
        const dispatch = (
          stage: TemporalUpscalerStage,
          reads: ReturnType<typeof makeTex>[],
          writes: ReturnType<typeof makeTex>[],
          dw: number,
          dh: number,
        ) => {
          const p = programs[stage];
          const g = temporalUpscalerStageWorkgroupSize(stage);
          const stagePass = enc.beginComputePass();
          stagePass.setPipeline(p.pipeline);
          stagePass.setBindGroup(0, bind(stage, reads, writes));
          stagePass.dispatchWorkgroups(Math.ceil(dw / g), Math.ceil(dh / g));
          stagePass.end();
        };
        dispatch('dilate', [sceneTemporal], [w.temporal, dilateEdge], inW, inH);
        dispatch(
          'analyze',
          [scene, w.temporal, r.guide, r.moire, r.temporal, dummyCoverage, dilateEdge],
          [inputGcs, historyGcs, reprojectedMoire, decimate],
          inW,
          inH,
        );
        dispatch('moireClamp', [opaque, reprojectedMoire, scene], [moireField], inW, inH);
        dispatch('moireMeasure', [moireField], [moireRaw], inW, inH);
        dispatch('moireUpdate', [moireRaw, moireField, reprojectedMoire], [moireUpdate], inW, inH);
        dispatch(
          'moireHistory',
          [moireUpdate, moireField, reprojectedMoire, historyGcs, dilateEdge],
          [w.moire, moireError],
          inW,
          inH,
        );
        dispatch('clamp', [inputGcs, historyGcs], [clampedInput, clampedHistory], inW, inH);
        dispatch(
          'measure',
          [inputGcs, clampedInput, clampedHistory, moireError],
          [clampEnergy, clampDelta],
          inW,
          inH,
        );
        dispatch(
          'reject',
          [
            inputGcs,
            historyGcs,
            clampEnergy,
            clampDelta,
            decimate,
            resurrected,
            resEnergy,
            resDelta,
          ],
          [w.guide, decision],
          inW,
          inH,
        );
        dispatch('spatial', [scene, decision], [spatial], inW, inH);
        dispatch(
          'reconstruct',
          [
            scene,
            w.temporal,
            r.color,
            r.temporal,
            r.meta,
            decision,
            secondary,
            dummyCoverage,
            spatial,
            resColor,
            resMeta,
            dilateEdge,
          ],
          [w.color, outTempScratch, w.meta],
          outW,
          outH,
        );
        device.queue.submit([enc.finish().unwrap()]).unwrap();
        readIdx = readIdx === 0 ? 1 : 0;
        prevJx = jx;
        prevJy = jy;
      }

      const outColor = await readTex(hist[readIdx].color);
      const shift = Math.round(5 * bgSpeedOut);
      const { maxGhostErr, maxCheckerDelta } = measureDisocclusionRegion(
        outColor,
        outW,
        bgLin,
        shift,
      );
      expect(maxGhostErr).toBeLessThan(0.001);
      expect(maxCheckerDelta).toBeLessThan(0.0005);
    } finally {
      for (const t of textures) device.destroyTexture(t).unwrap();
      device.destroyBuffer(paramsBuf).unwrap();
      device.destroyBuffer(prevAtomicsBuf).unwrap();
      device.destroyBuffer(reprojFieldBuf).unwrap();
    }
  });

  it('verifies standard KernelRenderHost game entry omits coverage under 50% TemporalUpscaler and eliminates disocclusion ghosting', {
    timeout: 240_000,
  }, async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const size = 128;
    try {
      host.enableTemporalUpscaler({ renderScale: 0.5, resurrection: false }).unwrap();
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, -2]), scale: new Float32Array([14, 14, 0.1]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.04, 0.05, 0.06, 1])).unwrap()] },
          },
        )
        .unwrap();
      const pillar = world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, 1.5]), scale: new Float32Array([1.6, 3.0, 0.3]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.96, 0.92, 0.18, 1])).unwrap()] },
          },
        )
        .unwrap();
      const eye: [number, number, number] = [0, 0, 6];
      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.04, 0.05, 0.06, 1]),
            },
          },
        )
        .unwrap();

      let ticket = 8100;
      const drawAndRead = async (read: boolean) => {
        if (!read) {
          host.renderWorld(world, { width: size, height: size }).unwrap();
          return undefined;
        }
        ticket += 1;
        host.renderWorld(world, { width: size, height: size, readbackTicketId: ticket }).unwrap();
        return (await host.readbackTicket(ticket)).unwrap().pixels;
      };

      // Settle bright pillar in center for 20 frames
      for (let i = 0; i < 20; i++) await drawAndRead(false);
      // Confirm standard host graph omits standard-scene-coverage when TemporalUpscaler is active
      const passNames = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
      expect(passNames.includes('temporal-upscaler-reconstruct')).toBe(true);
      expect(passNames.includes('standard-scene-coverage')).toBe(false);

      // Disocclude pillar while translating camera slightly so coarse leanTemporal border is exercised
      world
        .set(pillar, Transform, {
          pos: new Float32Array([25, 0, 1.5]),
          scale: new Float32Array([1.6, 3.0, 0.3]),
        })
        .unwrap();
      for (let f = 0; f < 4; f++) {
        const cx = (f + 1) * 0.04;
        world
          .set(cam, Transform, {
            pos: new Float32Array([cx, 0, 6]),
            quat: quat.fromLookAt(quat.create(), [cx, 0, 6], [cx, 0, 0], [0, 1, 0]),
          })
          .unwrap();
        const px = await drawAndRead(f === 0 || f === 3);
        if (px !== undefined) {
          // Newly exposed center region [50..78, 50..78] must immediately drop bright yellow pillar radiance
          let maxResidual = 0;
          for (let y = 50; y < 78; y++) {
            for (let x = 50; x < 78; x++) {
              const o = (y * size + x) * 4;
              const r = (px[o] ?? 0) / 255;
              maxResidual = Math.max(maxResidual, r - 0.25);
            }
          }
          expect(maxResidual).toBeLessThan(0.08);
        }
      }
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
