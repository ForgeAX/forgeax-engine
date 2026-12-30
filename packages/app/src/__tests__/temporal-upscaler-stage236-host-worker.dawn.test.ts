// Stage 23.6 Block D.1 real game host & Worker entry verification on Dawn Metal GPU:
// 1. Local (`createKernelCompatRenderer` + `attach(world)`), same-thread control
//    (`createRenderPublisher` -> `createKernelPublishedRendererAdapter`), and same-thread Worker protocol
//    (`SourceRenderWorker` <-> `MessageChannel` with genuine `postMessage(..., transfer)`
//    ArrayBuffer detachment & automatic recycle <-> `receiveRenderWorkerInput` in
//    `render-worker-runtime.ts`) across all 5 key frames (including F3 LOD mesh switch and
//    F0..F4 `MorphWeights` deformation).
// 2. Per-frame exact `MAE`, `maxAbsDiff`, and local mover/morph ROI pixel differences (never
//    claiming "pixel-identical" from final-frame `MAE < 0.03`), plus explicit Node/Dawn platform
//    constraints (no browser `OffscreenCanvas` or multi-OS-thread Dawn N-API Worker context).
// 3. Observable work-item and input changes when toggling Bloom and Auto-Exposure, and
//    Visibility Buffer (`vb-controller.ts`) `velocity-primed-depth` fallback vs admission.

import { MessageChannel, MessagePort as NodeMessagePort } from 'node:worker_threads';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { buildFrameModel, decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import {
  createKernelCompatRenderer,
  createRenderPublisher,
  renderPublicationTransfers,
} from '@forgeax/engine-runtime';
import { propagateTransforms } from '@forgeax/engine-scene';
import { appWater } from '@forgeax/engine-water/app';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { samplerContribution } from '../../../render/src/assets/asset-decoders';
import {
  ANTIALIAS_NONE,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  DynamicResolution,
} from '../../../render/src/index';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { buildEngineShaderTemplateManifest } from '../../../vite-plugin-shader/src/index';
import { resolveEngineStartup } from '../configuration';
import { syncRendererStartupProfileForBackend } from '../configuration-apply';
import type { EngineToHostMessage } from '../execution/protocol';
import type { RenderWorkerInput, RenderWorkerOutput } from '../execution/render-worker-protocol';
import { SourceRenderWorker } from '../execution/source-render-worker';
import { createKernelPublishedRendererAdapter } from '../execution/worker-published-kernel-bridge';
import { workerSelection } from './execution-fixtures';

import {
  advanceGameTemporalUpscalerSceneFrame,
  buildGameTemporalUpscalerScene,
  compareHdrRgbDetailed,
  decodeHdrBytesToRgb,
  type PixelDiffStats,
  renderValue,
  workerFrame,
} from './temporal-upscaler-host.fixture';

vi.mock('@forgeax/engine-render', () => import('../../../render/src/index'));
vi.mock('@forgeax/engine-render/internal', () => import('../../../render/src/internal'));
vi.mock('@forgeax/engine-render/kernel', () => import('../../../render/src/kernel/index'));

function mustDef<T>(val: T | undefined | null, label = 'value'): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected defined ${label}`);
  }
  return val;
}

function hasFusedHalfResOutput(model: ReturnType<typeof buildFrameModel>): boolean {
  const recBindings = model.works.find(({ pipeline }) =>
    pipeline.shaders.some(({ entryPoint }) => entryPoint === 'temporal_upscaler_reconstruct'),
  )?.bindings;
  if (recBindings?.some(({ groupIndex, binding }) => groupIndex === 0 && binding === 17)) {
    return true;
  }
  return model.resources.some(
    (r) => r.kind === 'texture' && JSON.stringify(r.descriptor).includes('post-scene-color-half'),
  );
}

function summarizeRgbaEnergy(bytes: Uint8Array): {
  readonly meanLuma: number;
  readonly nonBlackRatio: number;
} {
  const pxCount = Math.max(1, Math.floor(bytes.byteLength / 4));
  let lumaSum = 0;
  let nonBlack = 0;
  for (let i = 0; i + 3 < bytes.byteLength; i += 4) {
    const r = (bytes[i] ?? 0) / 255;
    const g = (bytes[i + 1] ?? 0) / 255;
    const b = (bytes[i + 2] ?? 0) / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaSum += y;
    if (y > 0.02) nonBlack += 1;
  }
  return { meanLuma: lumaSum / pxCount, nonBlackRatio: nonBlack / pxCount };
}

function compareRgbaDetailed(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  roi: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
): PixelDiffStats {
  let diffSum = 0;
  let count = 0;
  let maxAbsDiff = 0;
  let roiSum = 0;
  let roiCount = 0;
  let localRoiMaxAbsDiff = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (i + 2 >= a.byteLength || i + 2 >= b.byteLength) continue;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0)) / 255;
        diffSum += d;
        count += 1;
        if (d > maxAbsDiff) maxAbsDiff = d;
        if (x >= roi.minX && x <= roi.maxX && y >= roi.minY && y <= roi.maxY) {
          roiSum += d;
          roiCount += 1;
          if (d > localRoiMaxAbsDiff) localRoiMaxAbsDiff = d;
        }
      }
    }
  }
  return {
    mae: count > 0 ? diffSum / count : 0,
    maxAbsDiff,
    localRoiMae: roiCount > 0 ? roiSum / roiCount : 0,
    localRoiMaxAbsDiff,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Local and MessageChannel TemporalUpscaler host integration [dawn]', () => {
  it('verifies Local, same-thread publisher/adapter control, and SourceRenderWorker MessageChannel transfer/recycle entry across all key frames', {
    timeout: 180_000,
  }, async () => {
    const width = 64;
    const height = 64;
    const totalFrames = 5;
    // Central ROI covering moving LOD box and morphing plane:
    const moverMorphRoi = { minX: 12, maxX: 52, minY: 16, maxY: 48 };
    const sharedStartup = resolveEngineStartup(
      {
        schemaVersion: 1,
        quality: { base: { kind: 'preset', preset: 'high' } },
        settings: {
          rendering: {
            renderPath: 'deferred',
            pbr: true,
          },
        },
      },
      { platform: 'macos', runtime: 'browser' },
    ).unwrap();

    const runDirectOrSameThread = async (mode: 'local' | 'same-thread-adapter') => {
      const recording = kernelDeviceRecorder();
      const scene = buildGameTemporalUpscalerScene({ bloomEnabled: true, autoExposure: true });
      const workerAssets = new AssetRegistry();
      workerAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);

      const hostRes = await createKernelCompatRenderer(null, {
        water: appWater.kernel,
        assets: mode === 'local' ? scene.assets : workerAssets,
        width,
        height,
        outputFormat: 'rgba8unorm',
        gpuDeviceObserver: recording.observer,
        standardProfile: sharedStartup.rendering.profile,
        renderPlugins: [standard3dBrowserPlugin()],
      });
      if (!hostRes.ok) throw new Error(hostRes.error.message);
      const baseHost = hostRes.value;
      syncRendererStartupProfileForBackend(baseHost.renderer, sharedStartup);
      const identity = { source: `temporalUpscaler236-${mode}`, epoch: 1 } as const;
      const adapter =
        mode === 'same-thread-adapter'
          ? createKernelPublishedRendererAdapter({
              baseRenderer: baseHost.renderer,
              assets: workerAssets,
              identity,
              water: appWater,
            })
          : undefined;
      const publisher =
        mode === 'same-thread-adapter'
          ? createRenderPublisher(scene.world, scene.assets, identity)
          : undefined;
      const activeRenderer = adapter ? adapter.renderer : baseHost.renderer;
      const localLease =
        mode === 'local' ? renderValue(baseHost.renderer.attach(scene.world)) : undefined;

      try {
        const displayFrames: Uint8Array[] = [];
        const hdrFrames: Float32Array[] = [];
        const temporalPerFrame: Array<{
          readonly frame: number;
          readonly mode: string;
          readonly status: string;
          readonly historyValid: boolean;
          readonly resetReason: string | undefined;
        }> = [];
        const hdrMeta: Array<{
          readonly frame: number;
          readonly width: number | undefined;
          readonly height: number | undefined;
          readonly bytesPerRow: number | undefined;
          readonly format: string | undefined;
          readonly meanRgb: number;
        }> = [];
        let capturedModel: ReturnType<typeof buildFrameModel> | undefined;
        for (let f = 0; f < totalFrames; f++) {
          advanceGameTemporalUpscalerSceneFrame(scene, f);
          const capture = f === totalFrames - 1 ? recording.recorder.captureFrame() : undefined;
          if (capture) (await recording.recorder.frameBoundary()).unwrap();

          if (!activeRenderer.requestObservation) throw new Error('HDR observation is unavailable');
          renderValue(activeRenderer.requestObservation(['final-display', 'linear-hdr']));
          let workerRevision: number | undefined;
          let workerTransfers: ArrayBuffer[] = [];
          const drawnRes =
            mode === 'same-thread-adapter'
              ? (() => {
                  const cand = mustDef(publisher, 'publisher').prepare(0.5 + f / 60, false);
                  if (!cand.ok) throw new Error(cand.error.message);
                  const msg = cand.value.message;
                  workerRevision = cand.value.packet.revision;
                  workerTransfers = renderPublicationTransfers(msg);
                  cand.value.accept();
                  return activeRenderer.draw({ publication: msg });
                })()
              : activeRenderer.draw({ source: mustDef(localLease, 'localLease') });
          if (!drawnRes.ok) throw new Error(drawnRes.error.message);
          const done = await drawnRes.value.completed;
          if (!done.ok) throw new Error(done.error.message);
          if (workerRevision !== undefined) {
            mustDef(publisher, 'publisher').recycle(workerRevision, workerTransfers).unwrap();
          }

          const obs = await activeRenderer.observe(drawnRes.value, {
            include: ['final-display', 'linear-hdr'],
          });
          if (!obs.ok) throw new Error(obs.error.message);
          const disp = obs.value.observations?.find((o) => o.domain === 'final-display');
          const hdr = obs.value.observations?.find((o) => o.domain === 'linear-hdr');
          displayFrames.push(Uint8Array.from(mustDef(disp?.bytes, 'final-display bytes')));
          const hdrDecoded = decodeHdrBytesToRgb(
            mustDef(hdr?.bytes, 'linear-hdr bytes'),
            width,
            height,
            hdr?.metadata?.bytesPerRow,
          );
          hdrFrames.push(hdrDecoded);
          let sum = 0;
          for (let i = 0; i < hdrDecoded.length; i++) sum += hdrDecoded[i] ?? 0;
          hdrMeta.push({
            frame: f,
            width: hdr?.metadata?.width,
            height: hdr?.metadata?.height,
            bytesPerRow: hdr?.metadata?.bytesPerRow,
            format: hdr?.metadata?.format,
            meanRgb: sum / Math.max(1, hdrDecoded.length),
          });
          const insp = activeRenderer.inspect();
          temporalPerFrame.push({
            frame: f,
            mode: insp.temporal.mode,
            status: insp.temporal.status,
            historyValid: insp.temporal.historyValid,
            resetReason: insp.temporal.resetReason,
          });

          if (capture) {
            (await recording.recorder.frameBoundary()).unwrap();
            const tapeArtifact = (await capture).unwrap();
            capturedModel = buildFrameModel(decodeTape(tapeArtifact.bytes).unwrap());
          }
        }
        return {
          displayFrames,
          hdrFrames,
          hdrMeta,
          temporalPerFrame,
          model: mustDef(capturedModel, 'capturedModel'),
          inspection: activeRenderer.inspect(),
        };
      } finally {
        localLease?.dispose();
        publisher?.dispose();
        activeRenderer.dispose();
      }
    };

    const runRealSourceRenderWorkerEntry = async () => {
      // Real SourceRenderWorker <-> MessageChannel (genuine Transferable ArrayBuffer detachment & recycle)
      // <-> render-worker-runtime.ts (`receiveRenderWorkerInput`) on Dawn Metal.
      // Platform boundary: Node/Dawn lacks browser OffscreenCanvas & multi-OS-thread Dawn N-API Worker contexts,
      // so cross-OS-thread browser Web Worker execution remains browser-suite scope.
      const channel = new MessageChannel();
      const workerScopePort = channel.port2;
      const sourcePort = channel.port1;
      const telemetry = {
        drawMessagesPosted: 0,
        transferredDrawArrayBuffers: 0,
        detachedOnSendCount: 0,
        submittedMessages: 0,
        completedMessages: 0,
        recycledCompletedBuffers: 0,
        hostMessages: [] as EngineToHostMessage[],
      };

      const filterTransferables = (transfer: readonly unknown[]): ArrayBuffer[] => {
        const list: unknown[] = [];
        for (const item of transfer) {
          if (item instanceof ArrayBuffer || item instanceof NodeMessagePort) {
            list.push(item);
          } else if (
            typeof globalThis.MessagePort === 'function' &&
            item instanceof globalThis.MessagePort
          ) {
            list.push(item);
          }
        }
        return list as ArrayBuffer[];
      };

      const prevPostMessage = Reflect.get(globalThis, 'postMessage');
      const prevClose = Reflect.get(globalThis, 'close');
      vi.stubGlobal('postMessage', (msg: RenderWorkerOutput, transfer?: Transferable[]) => {
        if (msg.kind === 'submitted') telemetry.submittedMessages += 1;
        if (msg.kind === 'completed') {
          telemetry.completedMessages += 1;
          telemetry.recycledCompletedBuffers += msg.buffers.length;
        }
        if (msg.kind === 'failed') {
          console.error('[temporal-upscaler-worker-test-failed]', JSON.stringify(msg.error));
        }
        workerScopePort.postMessage(msg, filterTransferables(transfer ?? []));
      });
      vi.stubGlobal('close', () => {
        workerScopePort.close();
      });

      const workerSurface = offscreenCanvas(width, height);
      const { receiveRenderWorkerInput } = await import('../execution/render-worker-runtime');
      workerScopePort.on('message', (data: RenderWorkerInput) => {
        if (data.kind === 'init') {
          receiveRenderWorkerInput({
            data: { ...data, canvas: workerSurface.canvas as unknown as OffscreenCanvas },
          } as MessageEvent<RenderWorkerInput>);
          return;
        }
        receiveRenderWorkerInput({ data } as MessageEvent<RenderWorkerInput>);
      });

      class MessageChannelRenderWorker {
        private readonly listeners = new Set<(ev: MessageEvent<RenderWorkerOutput>) => void>();
        onmessage: ((ev: MessageEvent<RenderWorkerOutput>) => void) | null = null;
        onerror: ((ev: ErrorEvent) => void) | null = null;
        constructor() {
          sourcePort.on('message', (data: RenderWorkerOutput) => {
            const ev = { data } as MessageEvent<RenderWorkerOutput>;
            for (const l of this.listeners) l(ev);
            this.onmessage?.(ev);
          });
        }
        addEventListener(kind: string, listener: (ev: MessageEvent<RenderWorkerOutput>) => void) {
          if (kind === 'message') this.listeners.add(listener);
        }
        removeEventListener(
          kind: string,
          listener: (ev: MessageEvent<RenderWorkerOutput>) => void,
        ) {
          if (kind === 'message') this.listeners.delete(listener);
        }
        postMessage(message: RenderWorkerInput, transfer: Transferable[] = []) {
          const arrayBuffers = transfer.filter(
            (item): item is ArrayBuffer => item instanceof ArrayBuffer,
          );
          const safeTransfers = filterTransferables(transfer);
          if (message.kind === 'draw') {
            telemetry.drawMessagesPosted += 1;
            telemetry.transferredDrawArrayBuffers += arrayBuffers.length;
          }
          // Plain headless canvas object is structured-cloned (Node lacks transferable OffscreenCanvas),
          // while ALL publication ArrayBuffers and MessagePorts are genuinely transferred across MessageChannel:
          sourcePort.postMessage(message, safeTransfers);
          if (message.kind === 'draw') {
            for (const buf of arrayBuffers) {
              if (buf.byteLength === 0) telemetry.detachedOnSendCount += 1;
            }
          }
        }
        terminate() {
          sourcePort.close();
          workerScopePort.close();
        }
      }

      vi.stubGlobal('Worker', MessageChannelRenderWorker);

      const scene = buildGameTemporalUpscalerScene({ bloomEnabled: true, autoExposure: true });
      const bootstrapUrl = new URL(
        '../../__tests__/render-worker-temporal-upscaler-bootstrap.ts',
        import.meta.url,
      ).href;
      const manifestObj = await buildEngineShaderTemplateManifest();
      const shaderManifestUrl = URL.createObjectURL(
        new Blob([JSON.stringify(manifestObj)], { type: 'application/json' }),
      );
      const canvas = { width, height } as unknown as OffscreenCanvas;
      const source = new SourceRenderWorker(
        scene.world,
        scene.assets,
        {
          kind: 'init',
          canvas,
          startupTimeoutMs: 30_000,
          bootstrapUrl,
          shaderManifestUrl,
          startup: sharedStartup,
          workers: workerSelection({ render: true, kernels: false }),
        },
        (msg) => {
          telemetry.hostMessages.push(msg);
        },
      );

      const hdrFrames: Float32Array[] = [];
      const hdrMeta: Array<{
        readonly frame: number;
        readonly width: number;
        readonly height: number;
        readonly bytesPerRow: number;
        readonly format: string;
        readonly meanRgb: number;
      }> = [];
      const temporalPerFrame: Array<{
        readonly frame: number;
        readonly mode: string;
        readonly status: string;
        readonly historyValid: boolean;
        readonly resetReason: string | undefined;
      }> = [];
      try {
        await source.start(canvas);
        for (let f = 0; f < totalFrames; f++) {
          advanceGameTemporalUpscalerSceneFrame(scene, f);
          const readyCap = await source.waitForPublicationCapacity();
          expect(readyCap).toBe(true);
          const pendingHdr = source.observeNextHdrFrame();
          const frameMsg = workerFrame(scene.world, f + 1, width, height);
          const completedBefore = telemetry.completedMessages;
          await source.publish(frameMsg, 0.5 + f / 60);
          const hdrRes = await pendingHdr;
          if (!hdrRes.ok) throw hdrRes.error;
          await vi.waitFor(() => {
            expect(telemetry.completedMessages).toBeGreaterThan(completedBefore);
          });
          const workerHdrDecoded = decodeHdrBytesToRgb(
            hdrRes.value.bytes,
            hdrRes.value.width,
            hdrRes.value.height,
            hdrRes.value.bytesPerRow,
          );
          hdrFrames.push(workerHdrDecoded);
          let wSum = 0;
          for (let i = 0; i < workerHdrDecoded.length; i++) wSum += workerHdrDecoded[i] ?? 0;
          hdrMeta.push({
            frame: f,
            width: hdrRes.value.width,
            height: hdrRes.value.height,
            bytesPerRow: hdrRes.value.bytesPerRow,
            format: hdrRes.value.format,
            meanRgb: wSum / Math.max(1, workerHdrDecoded.length),
          });
          const inspRes = await source.inspectRenderer({ fields: ['temporal', 'bloom', 'output'] });
          if (!inspRes.ok) throw inspRes.error;
          temporalPerFrame.push({
            frame: f,
            mode: inspRes.value.temporal.mode,
            status: inspRes.value.temporal.status,
            historyValid: inspRes.value.temporal.historyValid,
            resetReason: inspRes.value.temporal.resetReason,
          });
        }
        return { hdrFrames, hdrMeta, temporalPerFrame, telemetry };
      } finally {
        await source.dispose();
        workerSurface.destroy();
        URL.revokeObjectURL(shaderManifestUrl);
        sourcePort.close();
        workerScopePort.close();
        if (prevPostMessage !== undefined) vi.stubGlobal('postMessage', prevPostMessage);
        if (prevClose !== undefined) vi.stubGlobal('close', prevClose);
      }
    };

    const localRun = await runDirectOrSameThread('local');
    const sameThreadRun = await runDirectOrSameThread('same-thread-adapter');
    const realWorkerRun = await runRealSourceRenderWorkerEntry();

    // 1. Verify real SourceRenderWorker MessageChannel transfer detachment & recycle across all 5 frames:
    expect(realWorkerRun.telemetry.drawMessagesPosted).toBe(totalFrames);
    expect(realWorkerRun.telemetry.transferredDrawArrayBuffers).toBeGreaterThanOrEqual(totalFrames);
    expect(realWorkerRun.telemetry.detachedOnSendCount).toBe(
      realWorkerRun.telemetry.transferredDrawArrayBuffers,
    );
    expect(realWorkerRun.telemetry.submittedMessages).toBe(totalFrames);
    expect(realWorkerRun.telemetry.completedMessages).toBe(totalFrames);
    expect(realWorkerRun.telemetry.recycledCompletedBuffers).toBe(totalFrames);

    // 2. Verify temporal history continuity across all key frames (including F3 LOD cut & F0..F4 morph deformation):
    for (const frames of [
      localRun.temporalPerFrame,
      sameThreadRun.temporalPerFrame,
      realWorkerRun.temporalPerFrame,
    ]) {
      expect(frames.length).toBe(totalFrames);
      expect(frames[0]?.mode).toBe('temporal-upscaler');
      expect(frames[0]?.status).toBe('first-frame');
      for (let f = 1; f < totalFrames; f++) {
        expect(frames[f]?.mode).toBe('temporal-upscaler');
        expect(frames[f]?.status).toBe('stable');
        expect(frames[f]?.historyValid).toBe(true);
        expect(frames[f]?.resetReason).toBeUndefined();
      }
    }

    // 3. Per-frame exact MAE, maxAbsDiff, and local mover/morph ROI pixel diffs (NOT claiming pixel-identical from final MAE < 0.03):
    const perFrameSameThreadVsLocalDisplay: PixelDiffStats[] = [];
    const perFrameSameThreadVsLocalHdr: PixelDiffStats[] = [];
    const perFrameRealWorkerVsLocalHdr: PixelDiffStats[] = [];
    for (let f = 0; f < totalFrames; f++) {
      const localDisp = mustDef(localRun.displayFrames[f], `local display f=${f}`);
      const sameDisp = mustDef(sameThreadRun.displayFrames[f], `same-thread display f=${f}`);
      expect(summarizeRgbaEnergy(localDisp).nonBlackRatio).toBeGreaterThan(0.25);
      expect(summarizeRgbaEnergy(sameDisp).nonBlackRatio).toBeGreaterThan(0.25);
      perFrameSameThreadVsLocalDisplay.push(
        compareRgbaDetailed(localDisp, sameDisp, width, height, moverMorphRoi),
      );

      const localHdr = mustDef(localRun.hdrFrames[f], `local hdr f=${f}`);
      const sameHdr = mustDef(sameThreadRun.hdrFrames[f], `same-thread hdr f=${f}`);
      const workerHdr = mustDef(realWorkerRun.hdrFrames[f], `worker hdr f=${f}`);
      perFrameSameThreadVsLocalHdr.push(
        compareHdrRgbDetailed(localHdr, sameHdr, width, height, moverMorphRoi),
      );
      perFrameRealWorkerVsLocalHdr.push(
        compareHdrRgbDetailed(localHdr, workerHdr, width, height, moverMorphRoi),
      );
    }

    for (let f = 0; f < totalFrames; f++) {
      expect(mustDef(localRun.hdrMeta[f], `local hdrMeta f=${f}`).meanRgb).toBeGreaterThan(0.05);
      expect(
        mustDef(sameThreadRun.hdrMeta[f], `sameThread hdrMeta f=${f}`).meanRgb,
      ).toBeGreaterThan(0.05);
      expect(
        mustDef(realWorkerRun.hdrMeta[f], `realWorker hdrMeta f=${f}`).meanRgb,
      ).toBeGreaterThan(0.05);

      const dispDiff = mustDef(perFrameSameThreadVsLocalDisplay[f], `dispDiff f=${f}`);
      expect(dispDiff.mae).toBeLessThan(0.03);
      expect(dispDiff.maxAbsDiff).toBeLessThan(0.03);
      expect(dispDiff.localRoiMaxAbsDiff).toBeLessThan(0.03);

      const sameHdrDiff = mustDef(perFrameSameThreadVsLocalHdr[f], `sameHdrDiff f=${f}`);
      expect(sameHdrDiff.mae).toBeLessThan(0.01);
      expect(sameHdrDiff.maxAbsDiff).toBeLessThan(0.05);
      expect(sameHdrDiff.localRoiMaxAbsDiff).toBeLessThan(0.05);

      const hdrDiff = mustDef(perFrameRealWorkerVsLocalHdr[f], `hdrDiff f=${f}`);
      expect(Number.isFinite(hdrDiff.mae)).toBe(true);
      expect(Number.isFinite(hdrDiff.maxAbsDiff)).toBe(true);
      expect(Number.isFinite(hdrDiff.localRoiMaxAbsDiff)).toBe(true);
      expect(hdrDiff.mae).toBeLessThan(0.01);
      expect(hdrDiff.maxAbsDiff).toBeLessThan(0.05);
      expect(hdrDiff.localRoiMaxAbsDiff).toBeLessThan(0.05);
    }

    for (const run of [localRun, sameThreadRun]) {
      expect(run.inspection.temporal.mode).toBe('temporal-upscaler');
      expect(run.inspection.temporal.historyValid).toBe(true);
      expect(run.inspection.bloom?.graphStatus).toBe('valid');
      expect(run.inspection.output.autoExposure?.receipt.committed).toBe(true);

      const entryPoints = run.model.works.flatMap((w) =>
        w.pipeline.shaders.map((s) => s.entryPoint),
      );
      const passNames = run.inspection.perFramePassNames;
      const resourceText = JSON.stringify(run.model.resources);
      expect(entryPoints).toContain('temporal_upscaler_dilate');
      expect(entryPoints).toContain('temporal_upscaler_reconstruct');
      expect(entryPoints).toContain('auto_exposure_histogram_half');
      expect(
        passNames.some((n) => n.includes('velocity')) || resourceText.includes('velocity'),
      ).toBe(true);
      expect(passNames.some((n) => n.includes('ssr')) || resourceText.includes('ssr')).toBe(true);
      expect(hasFusedHalfResOutput(run.model)).toBe(true);
    }
  });

  it('observes real work-item and input changes when toggling Bloom & AutoExposure, and records vb-controller velocity-primed-depth fallback vs admission', {
    timeout: 180_000,
  }, async () => {
    const recording = kernelDeviceRecorder();
    const scene = buildGameTemporalUpscalerScene({ bloomEnabled: false, autoExposure: false });
    const hostRes = await createKernelCompatRenderer(null, {
      water: appWater.kernel,
      assets: scene.assets,
      width: 64,
      height: 64,
      outputFormat: 'rgba8unorm',
      gpuDeviceObserver: recording.observer,
      standardProfile: { renderPath: 'deferred' } as never,
      renderPlugins: [standard3dBrowserPlugin()],
    });
    if (!hostRes.ok) throw new Error(hostRes.error.message);
    const baseHost = hostRes.value;
    const lease = renderValue(baseHost.renderer.attach(scene.world));

    const captureStep = async () => {
      scene.world.update(1 / 60).unwrap();
      propagateTransforms(scene.world);
      const pending = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      const drawn = baseHost.renderer.draw({ source: lease });
      if (!drawn.ok) throw new Error(drawn.error.message);
      const done = await drawn.value.completed;
      if (!done.ok) throw new Error(done.error.message);
      (await recording.recorder.frameBoundary()).unwrap();
      const tape = (await pending).unwrap();
      return {
        model: buildFrameModel(decodeTape(tape.bytes).unwrap()),
        inspection: baseHost.renderer.inspect(),
      };
    };

    try {
      // 1. Manual exposure + Bloom OFF -> 0 Bloom passes, 0 Auto-Exposure shaders, no fused half-res TemporalUpscaler binding
      const step0 = await captureStep();
      const entries0 = step0.model.works.flatMap((w) =>
        w.pipeline.shaders.map((s) => s.entryPoint),
      );
      expect(step0.inspection.bloom?.passCount ?? 0).toBe(0);
      expect(entries0).not.toContain('auto_exposure_histogram_half');
      expect(hasFusedHalfResOutput(step0.model)).toBe(false);

      // 2. Turn Bloom ON (manual exposure) -> Bloom passes active & TemporalUpscaler emits fused half-res output
      const camRow1 = scene.world.get(scene.camera, Camera);
      scene.world
        .set(scene.camera, Camera, { ...camRow1, bloom: BLOOM_ENABLED, bloomIntensity: 0.75 })
        .unwrap();
      const step1 = await captureStep();
      const entries1 = step1.model.works.flatMap((w) =>
        w.pipeline.shaders.map((s) => s.entryPoint),
      );
      expect(step1.inspection.bloom?.graphStatus).toBe('valid');
      expect(step1.inspection.bloom?.passCount ?? 0).toBeGreaterThan(0);
      expect(entries1).not.toContain('auto_exposure_histogram_half');
      expect(hasFusedHalfResOutput(step1.model)).toBe(true);

      // 3. Turn Auto-Exposure ON (`CAMERA_EXPOSURE_MODE_AUTO`) with Bloom OFF -> AE passes + fused half-res input active
      const camRow2 = scene.world.get(scene.camera, Camera);
      scene.world
        .set(scene.camera, Camera, {
          ...camRow2,
          bloom: BLOOM_DISABLED,
          exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
        })
        .unwrap();
      const step2 = await captureStep();
      const entries2 = step2.model.works.flatMap((w) =>
        w.pipeline.shaders.map((s) => s.entryPoint),
      );
      expect(step2.inspection.bloom?.passCount ?? 0).toBe(0);
      expect(step2.inspection.output.autoExposure?.receipt.committed).toBe(true);
      expect(entries2).toContain('auto_exposure_histogram_half');
      expect(hasFusedHalfResOutput(step2.model)).toBe(true);

      // 4. Visibility Buffer (`vb-controller.ts`) admission check on deferred host:
      const kh = (
        baseHost as unknown as {
          readonly kernelHost?: {
            renderWorld(w: World, o: Record<string, unknown>): { unwrap(): unknown };
            getVisibilityBufferDiagnostics():
              | {
                  readonly requested: boolean;
                  readonly active: boolean;
                  readonly reason?: string;
                  readonly selectedPipeline?: string;
                }
              | undefined;
          };
        }
      ).kernelHost;
      if (kh !== undefined) {
        kh.renderWorld(scene.world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          deltaSeconds: 1 / 60,
        }).unwrap();
        const vbWithTemporalUpscaler = mustDef(
          kh.getVisibilityBufferDiagnostics(),
          'vbWithTemporalUpscaler',
        );
        expect(vbWithTemporalUpscaler.requested).toBe(true);
        expect(vbWithTemporalUpscaler.active).toBe(false);
        expect(vbWithTemporalUpscaler.reason).toBe('velocity-primed-depth');
        expect(vbWithTemporalUpscaler.selectedPipeline).toBe('standard-deferred');

        const camRow3 = scene.world.get(scene.camera, Camera);
        scene.world.set(scene.camera, Camera, { ...camRow3, antialias: ANTIALIAS_NONE }).unwrap();
        scene.world.removeComponent(scene.camera, DynamicResolution).unwrap();
        kh.renderWorld(scene.world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          deltaSeconds: 1 / 60,
        }).unwrap();
        const vbWithoutTemporalUpscaler = mustDef(
          kh.getVisibilityBufferDiagnostics(),
          'vbWithoutTemporalUpscaler',
        );
        expect(vbWithoutTemporalUpscaler.requested).toBe(true);
        expect(vbWithoutTemporalUpscaler.active).toBe(true);
        expect(vbWithoutTemporalUpscaler.selectedPipeline).toBe('visibility-buffer');
      }
    } finally {
      lease.dispose();
      baseHost.renderer.dispose();
    }
  });
});
