import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Stage 23.6 Blocks D.1–D.3 & Block E Dawn Metal GPU verification:
// 1. Custom game velocity (`SCENE_VELOCITY_EXTRA_KEY`) & material classification
//    (`TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY`) replacement across valid addressing and invalid inputs.
// 2. Complete format & VRAM byte ledger (`computeTemporalUpscalerHistoryBudget`, `inspectHistoryBudget`,
//    `inspectResidentTextureLifecycle`, `inspectAtomicOcclusion`), separating 1080p descriptor
//    budget projections from real short-trajectory GPU texture lifecycle (pre-submit coexistence,
//    submit failure abort, back-to-back replacement, commit & GPU completion), plus pre-allocation
//    `rg11b10ufloat -> rgba16float` fallback and `1x` default preset (`epic / 2`).
// 3. Multi-camera view isolation (dual-camera interleaving, single-camera disable -> re-enable,
//    active-camera switch without cameraEntity, camera entity despawn & generational slot ID
//    reuse), TemporalUpscaler-off zero residual history & auxiliary resources (preserving sibling/other
//    features), and diagnostics-off zero extra textures/passes/readbacks.
// 4. Same-machine matched-trajectory whole-frame CPU, queue wait, serial completion, actual submit
//    interval, GPU timestamp availability, p50/p95/p99 tails, actual pool bytes, 1080p descriptor
//    projections, and side-by-side quality error vs 2x supersampled reference across native-100,
//    toggles-off 1x, default 1x, 1x thin-on, 2x thin-off, and 2x thin-on.

import { performance } from 'node:perf_hooks';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  attachGpuDeviceRecorder,
  type RecorderAttachment,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { Transform } from '@forgeax/engine-scene';
import {
  computeTemporalUpscalerHistoryBudget,
  computeTemporalUpscalerPrevAtomicBufferBytes,
  computeTemporalUpscalerReprojectionFieldBytes,
  resolveEffectiveTemporalUpscalerHistoryColorFormat,
  resolveTemporalUpscalerPresetDefaults,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import {
  SCENE_VELOCITY_EXTRA_KEY,
  TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-shader/kernel-frame';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { captureHostGrid } from '../../__tests__/temporal-upscaler-occlusion-reprojection.fixture';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TEMPORAL_UPSCALER,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  orthographic,
  perspective,
  TONEMAP_NONE,
} from '../../components/camera';
import {
  AmbientOcclusion,
  DirectionalLight,
  DynamicResolution,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '../../components/index';
import { Materials } from '../../index';
import { setActiveCamera } from '../../systems/active-camera';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function mustDef<T>(val: T | undefined | null, label = 'value'): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected defined ${label}`);
  }
  return val;
}

function encodePackedVelocity2d(dxNdc: number, dyNdc: number): number {
  // 16:16 bias-encoded velocity matching scene-velocity r32uint format (`0` = unwritten background sentinel)
  const clampNorm = (v: number) => Math.max(-2, Math.min(2, v));
  const qx = Math.max(1, Math.min(65535, Math.round((clampNorm(dxNdc) * 0.25 + 0.5) * 65534) + 1));
  const qy = Math.max(1, Math.min(65535, Math.round((clampNorm(dyNdc) * 0.25 + 0.5) * 65534) + 1));
  return ((qx & 0xffff) | ((qy & 0xffff) << 16)) >>> 0;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function summarizeMs(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.length > 0 ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length : 0;
  return {
    meanMs: Number(mean.toFixed(3)),
    p50Ms: Number(quantile(sorted, 0.5).toFixed(3)),
    p95Ms: Number(quantile(sorted, 0.95).toFixed(3)),
    p99Ms: Number(quantile(sorted, 0.99).toFixed(3)),
  };
}

function decodeFp16(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x03ff;
  if (e === 0) return s * 2 ** -14 * (m / 1024);
  if (e === 31) return m === 0 ? s * Number.POSITIVE_INFINITY : Number.NaN;
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

function assertAllFiniteFp16(bytes: Uint8Array): { readonly nonZeroPixels: number } {
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  let nonZero = 0;
  for (let i = 0; i + 3 < u16.length; i += 4) {
    const r = decodeFp16(u16[i] ?? 0);
    const g = decodeFp16(u16[i + 1] ?? 0);
    const b = decodeFp16(u16[i + 2] ?? 0);
    const a = decodeFp16(u16[i + 3] ?? 0);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      throw new Error(`Non-finite FP16 output pixel at index ${i / 4}: [${r}, ${g}, ${b}, ${a}]`);
    }
    if (r + g + b > 0.01) nonZero += 1;
  }
  return { nonZeroPixels: nonZero };
}

describe('Stage 23.6 Blocks D & E: Custom Inputs, Complete VRAM/Format Ledger, Multi-View Isolation & Matched-Quality Benchmark [dawn]', () => {
  it('re-runs addressing and invalid-input regressions after game replacement of custom velocity and material-classification inputs', {
    timeout: 120_000,
  }, async () => {
    let recorder: RecorderAttachment | null = null;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
      autoSyncEcsFeatures: false,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    const outSize = 64;
    const inSize = 32;
    const kernelAssets = (
      host as unknown as {
        readonly assets: {
          createTexture(
            desc: {
              readonly width: number;
              readonly height: number;
              readonly format: number;
              readonly usage: number;
              readonly label: string;
            },
            data: Uint8Array,
          ): { unwrap(): TextureId };
          destroyTexture(id: TextureId): void;
        };
      }
    ).assets;

    // 1. Custom velocity texture: left half valid motion, right quadrant unwritten sentinel 0, corner extreme out-of-range clamp
    const velWords = new Uint32Array(inSize * inSize);
    for (let y = 0; y < inSize; y++) {
      for (let x = 0; x < inSize; x++) {
        const idx = y * inSize + x;
        if (x < 16) {
          velWords[idx] = encodePackedVelocity2d(0.125, 0.0);
        } else if (x >= 24 && y >= 24) {
          velWords[idx] = 0xffff_ffff; // extreme boundary value -> must clamp cleanly without OOB/NaN
        } else {
          velWords[idx] = 0; // unwritten sentinel -> falls back to camera reprojection
        }
      }
    }
    const customVelTex = kernelAssets
      .createTexture(
        {
          width: inSize,
          height: inSize,
          format: TEXTURE_FORMAT_R32_UINT,
          usage: 0x02 | 0x04,
          label: 'game-custom-velocity',
        },
        new Uint8Array(velWords.buffer),
      )
      .unwrap();

    // 2. Custom material classification texture: center strip encoded as subsurface/foliage class (alpha/channel code), borders invalid/zero
    const matBytes = new Uint8Array(inSize * inSize * 4);
    for (let y = 8; y < 24; y++) {
      for (let x = 8; x < 24; x++) {
        const o = (y * inSize + x) * 4;
        matBytes[o + 0] = 255; // subsurface / animated foliage relax marker
        matBytes[o + 1] = 128;
        matBytes[o + 2] = 0;
        matBytes[o + 3] = 255;
      }
    }
    const customMatTex = kernelAssets
      .createTexture(
        {
          width: inSize,
          height: inSize,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: 0x02 | 0x04,
          label: 'game-custom-material-class',
        },
        matBytes,
      )
      .unwrap();

    host
      .installKernelFeature({
        name: 'game.custom-temporal-upscaler-inputs',
        stage: 'before-post',
        before: ['kernel.temporalUpscaler'],
        enabled: true,
        install(builder, targets) {
          const v = builder
            .importTexture('game-vel', { format: 'r32uint' }, () => customVelTex)
            .unwrap();
          const m = builder
            .importTexture('game-mat', { format: 'rgba8unorm' }, () => customMatTex)
            .unwrap();
          targets.setExtra?.(SCENE_VELOCITY_EXTRA_KEY, v);
          targets.setExtra?.(TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY, m);
          return ok(undefined);
        },
      })
      .unwrap();

    const box = assets.create(createBoxGeometry(3.2, 3.2, 0.4).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, -1.5]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: { materials: [assets.create(Materials.unlit([0.75, 0.42, 0.18, 1])).unwrap()] },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 3]) } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();

    host
      .enableTemporalUpscaler({
        renderScale: 0.5,
        reprojectionField: true,
        thinGeometryDetection: true,
        resurrection: true,
      })
      .unwrap();

    try {
      for (let f = 0; f < 3; f++) {
        host
          .renderWorld(world, {
            width: outSize,
            height: outSize,
            renderScale: 0.5,
            deltaSeconds: 1 / 60,
            ...(f === 2 ? { readbackTicketId: 923_601 } : {}),
          })
          .unwrap();
      }
      await native.queue.onSubmittedWorkDone();
      const rb = (await host.readbackTicket(923_601)).unwrap();
      const stats = assertAllFiniteFp16(rb.pixels);
      expect(stats.nonZeroPixels).toBeGreaterThan(512);

      // Capture replayed grid on frame 3 to verify Stage 23.1 dual addressing & Stage 23.5 custom material consumption
      const grid = await captureHostGrid(native, mustDef(recorder, 'recorder'), () => {
        host
          .renderWorld(world, {
            width: outSize,
            height: outSize,
            renderScale: 0.5,
            deltaSeconds: 1 / 60,
          })
          .unwrap();
      });
      const validCustomTrace = traceSinglePixelOnGrid(grid, undefined, 3, 'primary', 20, 32);
      expect(validCustomTrace.addressing.validRects.input).toEqual([0, 0, 32, 32]);
      expect(validCustomTrace.addressing.validRects.output).toEqual([0, 0, 64, 64]);
      expect(validCustomTrace.stage235?.thinGeometryActive).toBe(true);
      expect(validCustomTrace.stage235?.provenance).toBe('measured');

      // Extreme out-of-range velocity corner (58, 58) clamps cleanly with finite output
      const extremeCornerTrace = traceSinglePixelOnGrid(grid, undefined, 3, 'primary', 58, 58);
      const cornerRgb = mustDef(extremeCornerTrace.finalBlend.finalOutputColor.value, 'cornerRgb');
      expect(cornerRgb.every((c) => Number.isFinite(c) && c >= 0)).toBe(true);
    } finally {
      recorder?.dispose();
      kernelAssets.destroyTexture(customVelTex);
      kernelAssets.destroyTexture(customMatTex);
      host.dispose();
      kernel.dispose();
    }
  });

  it('separates 1080p descriptor projections, real format fallbacks, preset defaults, and short-trajectory GPU texture lifecycle (pre-submit, abort, back-to-back, commit)', {
    timeout: 120_000,
  }, async () => {
    // 1. Default preset check: resolveTemporalUpscalerPresetDefaults(undefined) is 1x / epic / 2 (NOT 'high'!)
    expect(resolveTemporalUpscalerPresetDefaults(undefined)).toEqual({
      historyScale: 1,
      historyUpdateQuality: 'epic',
      rejectionAntiAliasingQuality: 2,
    });
    expect(resolveTemporalUpscalerPresetDefaults('high')).toEqual({
      historyScale: 1,
      historyUpdateQuality: 'high',
      rejectionAntiAliasingQuality: 1,
    });
    expect(resolveTemporalUpscalerPresetDefaults('epic')).toEqual({
      historyScale: 2,
      historyUpdateQuality: 'epic',
      rejectionAntiAliasingQuality: 2,
    });

    // 2. Deterministic 1920x1080 @ 50% input (960x540) DESCRIPTOR BUDGET PROJECTIONS (unallocated arithmetic; driver residency unmeasurable)
    const outW = 1920;
    const outH = 1080;
    const outPx = outW * outH; // 2,073,600
    const ledger1xRgba16 = computeTemporalUpscalerHistoryBudget({
      outputWidth: outW,
      outputHeight: outH,
      renderScale: 0.5,
      historyScale: 1,
      useCompute: true,
      hdrFormat: 'rgba16float',
      supportsAlpha: false,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      thinGeometryActive: false,
      diagnosticAllocatedBytes: 0,
    });
    const { width: inW, height: inH } = ledger1xRgba16.inputExtent;
    const inPx = inW * inH;
    expect(ledger1xRgba16.accountingScope).toBe('descriptor-budget-projection');
    expect(ledger1xRgba16.driverResidencyMeasurable).toBe(false);
    expect(ledger1xRgba16.transientAliasingMode).toBe('unaliased-upper-bound');
    expect(ledger1xRgba16.hasExplicitPreviousBytes).toBe(false);
    expect(ledger1xRgba16.historyColorFormat).toBe('rgba16float');
    expect(ledger1xRgba16.historyColorBytesPerPixel).toBe(8);
    expect(ledger1xRgba16.formatFallbackApplied).toBe(false);
    expect(ledger1xRgba16.historyColorFormatPolicy).toBe(
      'webgpu-compute-storage-write-rgba16float',
    );
    expect(ledger1xRgba16.prevAtomicBufferBytes).toBe(
      computeTemporalUpscalerPrevAtomicBufferBytes(inW, inH),
    );
    expect(ledger1xRgba16.reprojectionFieldBytes).toBe(
      computeTemporalUpscalerReprojectionFieldBytes(inW, inH),
    );
    expect(ledger1xRgba16.colorHistoryBytes).toBe(2 * outPx * 8);
    expect(ledger1xRgba16.stabilityHistoryBytes).toBe(2 * outPx * 4);
    expect(ledger1xRgba16.dilatedHistoryBytes).toBe(2 * inPx * 8);
    expect(ledger1xRgba16.guideHistoryBytes).toBe(2 * outPx * 8);
    expect(ledger1xRgba16.moireHistoryBytes).toBe(2 * inPx * 8);
    expect(ledger1xRgba16.coverageHistoryBytes).toBe(0);
    expect(ledger1xRgba16.resurrectionColorBytes).toBe(2 * outPx * 8);
    expect(ledger1xRgba16.resurrectionMetadataBytes).toBe(2 * outPx * 4);
    expect(ledger1xRgba16.resurrectionGuideBytes).toBe(2 * inPx * 8);

    const ledger2xRgba16 = computeTemporalUpscalerHistoryBudget({
      outputWidth: outW,
      outputHeight: outH,
      renderScale: 0.5,
      historyScale: 2,
      useCompute: true,
      hdrFormat: 'rgba16float',
      supportsAlpha: false,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      thinGeometryActive: false,
      diagnosticAllocatedBytes: 0,
    });
    expect(ledger2xRgba16.historyPixelMultiplier).toBe(4);
    // Only the color and stability pairs and their two snapshots grow with history scale.
    expect(ledger2xRgba16.totalPersistentBytes - ledger1xRgba16.totalPersistentBytes).toBe(
      3 * outPx * (8 + 4) * 4,
    );

    // Format capability boundary:
    // (a) Compute shaders bind texture_storage_2d<rgba16float, write>, so rg11b10ufloat is unreachable on compute and falls back to rgba16float before allocation:
    const computeRg11Fallback = computeTemporalUpscalerHistoryBudget({
      outputWidth: outW,
      outputHeight: outH,
      renderScale: 0.5,
      historyScale: 1,
      useCompute: true,
      hdrFormat: 'rg11b10ufloat',
      supportsAlpha: false,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      thinGeometryActive: true,
      diagnosticAllocatedBytes: 0,
    });
    expect(computeRg11Fallback.requestedHistoryColorFormat).toBe('rg11b10ufloat');
    expect(computeRg11Fallback.historyColorFormat).toBe('rgba16float');
    expect(computeRg11Fallback.formatFallbackApplied).toBe(true);
    expect(computeRg11Fallback.historyColorBytesPerPixel).toBe(8);
    expect(computeRg11Fallback.historyColorFormatPolicy).toBe(
      'webgpu-compute-storage-write-rgba16float',
    );
    expect(computeRg11Fallback.coverageHistoryBytes).toBe(2 * outPx * 4);

    // (b) Raster MRT lane can use rg11b10ufloat ONLY when no alpha is required AND rg11b10ufloatRenderable is supported:
    const rasterRg11NoAlpha = computeTemporalUpscalerHistoryBudget({
      outputWidth: outW,
      outputHeight: outH,
      renderScale: 0.5,
      historyScale: 1,
      useCompute: false,
      hdrFormat: 'rg11b10ufloat',
      supportsAlpha: false,
      rg11b10ufloatRenderable: true,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      thinGeometryActive: false,
      diagnosticAllocatedBytes: 0,
    });
    expect(rasterRg11NoAlpha.historyColorFormat).toBe('rg11b10ufloat');
    expect(rasterRg11NoAlpha.historyColorBytesPerPixel).toBe(4);
    expect(rasterRg11NoAlpha.formatFallbackApplied).toBe(false);
    expect(rasterRg11NoAlpha.historyColorFormatPolicy).toBe('no-alpha-rg11b10ufloat');

    const rasterRg11Unsupported = resolveEffectiveTemporalUpscalerHistoryColorFormat({
      requestedHdrFormat: 'rg11b10ufloat',
      useCompute: false,
      supportsAlpha: false,
      rg11b10ufloatRenderable: false,
    });
    expect(rasterRg11Unsupported.effectiveFormat).toBe('rgba16float');
    expect(rasterRg11Unsupported.fallbackApplied).toBe(true);
    expect(rasterRg11Unsupported.policy).toBe('raster-rgba16float');

    const rasterAlphaForcedRgba16 = computeTemporalUpscalerHistoryBudget({
      outputWidth: outW,
      outputHeight: outH,
      renderScale: 0.5,
      historyScale: 1,
      useCompute: false,
      hdrFormat: 'rg11b10ufloat',
      supportsAlpha: true,
      rg11b10ufloatRenderable: true,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      thinGeometryActive: false,
      diagnosticAllocatedBytes: 0,
    });
    expect(rasterAlphaForcedRgba16.historyColorFormat).toBe('rgba16float');
    expect(rasterAlphaForcedRgba16.historyColorBytesPerPixel).toBe(8);
    expect(rasterAlphaForcedRgba16.formatFallbackApplied).toBe(true);
    expect(rasterAlphaForcedRgba16.historyColorFormatPolicy).toBe('alpha-requires-rgba16float');
    expect(rasterAlphaForcedRgba16.colorHistoryBytes).toBe(2 * rasterRg11NoAlpha.colorHistoryBytes);

    // 3. Real Dawn Metal short-trajectory texture lifecycle: pre-allocation fallback, steady state,
    //    pre-submit staged coexistence, submit-failure abort, back-to-back replacement, commit & GPU completion.
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: { materials: [assets.create(Materials.unlit([0.5, 0.7, 0.9, 1])).unwrap()] },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();

    // Request rg11b10ufloat on compute path -> must fall back to rgba16float BEFORE allocation and match actual allocated textures!
    const temporalUpscaler = host
      .enableTemporalUpscaler({
        renderScale: 0.5,
        hdrFormat: 'rg11b10ufloat',
        thinGeometryDetection: true,
        resurrection: true,
        resurrectionInterval: 2,
      })
      .unwrap();

    try {
      for (let f = 0; f < 3; f++) {
        host
          .renderWorld(world, { width: 64, height: 64, renderScale: 0.5, deltaSeconds: 1 / 60 })
          .unwrap();
      }
      await native.queue.onSubmittedWorkDone();

      const budget64 = temporalUpscaler.inspectHistoryBudget(64, 64, 0.5);
      const atom64 = temporalUpscaler.inspectAtomicOcclusion();
      const steady64 = temporalUpscaler.inspectResidentTextureLifecycle();
      expect(steady64.effectivePath).toBe('compute');
      expect(steady64.requestedHistoryColorFormat).toBe('rg11b10ufloat');
      expect(steady64.effectiveHistoryColorFormat).toBe('rgba16float');
      expect(steady64.formatFallbackApplied).toBe(true);
      expect(steady64.transientAliasingIncluded).toBe(false);
      expect(steady64.driverResidencyMeasurable).toBe(false);
      expect(atom64.active).toBe(true);
      expect(steady64.atomicPrevBufferBytes).toBe(budget64.prevAtomicBufferBytes);
      expect(steady64.reprojectionFieldBytes).toBe(budget64.reprojectionFieldBytes);
      // 6 ping-pong pairs (color, stab, dilated, guide, moire, coverage = 12) + 2 resurrection slots * 3 = 18 textures
      expect(steady64.committedHistoryTextures).toBe(12);
      expect(steady64.stagedHistoryTextures).toBe(0);
      expect(steady64.committedResurrectionTextures).toBe(6);
      expect(steady64.stagedResurrectionTextures).toBe(0);
      expect(steady64.totalPoolAllocatedTextures).toBe(18);
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(18);

      // (a) Pre-submit resize (64 -> 96) inside uncommitted batch: real pool coexistence of old 64x64 + staged 96x96 textures!
      host.beginFrameBatch();
      host
        .renderWorld(world, { width: 96, height: 96, renderScale: 0.5, deltaSeconds: 1 / 60 })
        .unwrap();
      const preSubmit96 = temporalUpscaler.inspectResidentTextureLifecycle();
      expect(preSubmit96.committedHistoryTextures).toBe(12);
      expect(preSubmit96.stagedHistoryTextures).toBe(12);
      expect(preSubmit96.committedHistoryBytes).toBe(steady64.committedHistoryBytes);
      expect(preSubmit96.stagedHistoryBytes).toBeGreaterThan(preSubmit96.committedHistoryBytes);
      expect(preSubmit96.totalPoolAllocatedTextures).toBeGreaterThanOrEqual(30);

      // (b) Submit failure / abort: staged 96x96 textures are destroyed while committed 64x64 history stays intact!
      host.abortFrameBatch();
      const afterAbort = temporalUpscaler.inspectResidentTextureLifecycle();
      expect(afterAbort.committedHistoryTextures).toBe(12);
      expect(afterAbort.stagedHistoryTextures).toBe(0);
      expect(afterAbort.stagedResurrectionTextures).toBe(0);
      expect(afterAbort.committedHistoryBytes).toBe(steady64.committedHistoryBytes);
      const camEntity = [...world.query({ with: [Camera] }).unwrap()][0]?.entity;
      const poolAfterAbort = mustDef(
        temporalUpscaler
          .getHistoryPool()
          .peek(
            `kernel.temporalUpscaler.camera:${Number(camEntity)}.color-history`,
            `camera:${Number(camEntity)}`,
          ) ?? temporalUpscaler.getHistoryPool().peek('kernel.temporalUpscaler.color-history'),
        'committed 64x64 slot after abort',
      );
      expect(poolAfterAbort.width).toBe(64);
      expect(poolAfterAbort.height).toBe(64);

      // (c) Back-to-back uncommitted replacement (64 -> 96, then 64 -> 80): superseded 96x96 staged pair destroyed before allocating 80x80!
      host.beginFrameBatch();
      host
        .renderWorld(world, { width: 96, height: 96, renderScale: 0.5, deltaSeconds: 1 / 60 })
        .unwrap();
      const staged96Bytes = temporalUpscaler.inspectResidentTextureLifecycle().stagedHistoryBytes;
      host
        .renderWorld(world, { width: 80, height: 80, renderScale: 0.5, deltaSeconds: 1 / 60 })
        .unwrap();
      const backToBack80 = temporalUpscaler.inspectResidentTextureLifecycle();
      expect(backToBack80.committedHistoryTextures).toBe(12);
      expect(backToBack80.stagedHistoryTextures).toBe(12);
      expect(backToBack80.stagedHistoryBytes).toBeLessThan(staged96Bytes);

      // (d) Submit success (endFrameBatch) & GPU completion: old 64x64 destroyed on promotion, pool settles at 80x80!
      host.endFrameBatch();
      await native.queue.onSubmittedWorkDone();
      const afterCommit80 = temporalUpscaler.inspectResidentTextureLifecycle();
      expect(afterCommit80.stagedHistoryTextures).toBe(0);
      expect(afterCommit80.stagedResurrectionTextures).toBe(0);
      expect(afterCommit80.committedHistoryTextures).toBe(12);
      expect(afterCommit80.totalPoolAllocatedTextures).toBeLessThanOrEqual(18);
      const poolColor80 = mustDef(
        temporalUpscaler
          .getHistoryPool()
          .peek(
            `kernel.temporalUpscaler.camera:${Number(camEntity)}.color-history`,
            `camera:${Number(camEntity)}`,
          ) ?? temporalUpscaler.getHistoryPool().peek('kernel.temporalUpscaler.color-history'),
        'committed 80x80 slot',
      );
      expect(poolColor80.width).toBe(80);
      expect(poolColor80.height).toBe(80);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('isolates multi-camera interleaving, active-camera switches, camera despawn & generational ID reuse, and enforces zero residual TemporalUpscaler/diagnostic resources when disabled', {
    timeout: 120_000,
  }, async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    const box = assets.create(createBoxGeometry(1.2, 1.2, 1.2).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets
                .create(Materials.standard({ baseColor: [0.85, 0.45, 0.2, 1], roughness: 0.5 }))
                .unwrap(),
            ],
          },
        },
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([2, 4, 3]),
            quat: quat.fromLookAt(quat.create(), [2, 4, 3], [0, 0, 0], [0, 1, 0]),
          },
        },
        { component: DirectionalLight, data: { intensity: 2.2 } },
      )
      .unwrap();
    // Shared non-TemporalUpscaler feature (GTAO) must survive when TemporalUpscaler or one camera is disabled
    world.spawn({ component: AmbientOcclusion, data: { radius: 0.6, intensity: 1.0 } }).unwrap();

    const spawnTemporalUpscalerCamera = (
      xOffset: number,
      exposureMode = CAMERA_EXPOSURE_MODE_AUTO,
    ) =>
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([xOffset, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [xOffset, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              antialias: ANTIALIAS_TEMPORAL_UPSCALER,
              exposureMode,
              tonemap: TONEMAP_NONE,
            },
          },
          { component: DynamicResolution, data: { minScale: 0.5, maxScale: 0.5 } },
        )
        .unwrap();

    const camA = spawnTemporalUpscalerCamera(-0.8);
    const camB = spawnTemporalUpscalerCamera(0.8);

    try {
      // 1. Interleave camA and camB for 3 rounds
      for (let i = 0; i < 3; i++) {
        host
          .renderWorld(world, { width: 48, height: 48, cameraEntity: camA, deltaSeconds: 1 / 60 })
          .unwrap();
        host
          .renderWorld(world, { width: 48, height: 48, cameraEntity: camB, deltaSeconds: 1 / 60 })
          .unwrap();
      }
      await native.queue.onSubmittedWorkDone();

      type TemporalUpscalerHandle = Exclude<
        ReturnType<KernelRenderHost['enableTemporalUpscaler']> extends { ok: true; value: infer V }
          ? V
          : never,
        undefined
      >;
      const temporalUpscaler = mustDef(
        (
          host as unknown as {
            readonly featureSuite: { readonly temporalUpscaler?: TemporalUpscalerHandle };
          }
        ).featureSuite.temporalUpscaler,
        'autowired temporalUpscaler',
      );
      const twoCamTextures = temporalUpscaler.getResidentHistoryTextureCount();
      // Each camera owns 10 history textures (5 ping-pong pairs) + 6 resurrection textures = 16 -> 32 total
      expect(twoCamTextures).toBe(32);

      // 2. Disable TemporalUpscaler on camB (`ANTIALIAS_NONE`), render camB via setActiveCamera (no options.cameraEntity!),
      // then switch back to camA via setActiveCamera -> camA's 16 textures & historyValid must remain intact!
      const camBRow = world.get(camB, Camera);
      world.set(camB, Camera, { ...camBRow, antialias: ANTIALIAS_NONE }).unwrap();
      setActiveCamera(world, camB);
      host.renderWorld(world, { width: 48, height: 48, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(16);

      setActiveCamera(world, camA);
      host.renderWorld(world, { width: 48, height: 48, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getLastResetReason()).toBeUndefined();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(16);

      // Re-enable TemporalUpscaler on camB -> allocates camB's 16 textures again (total 32)
      world.set(camB, Camera, { ...camBRow, antialias: ANTIALIAS_TEMPORAL_UPSCALER }).unwrap();
      host
        .renderWorld(world, { width: 48, height: 48, cameraEntity: camB, deltaSeconds: 1 / 60 })
        .unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(32);

      // 3. Despawn camB (`world.despawn(camB)`): next render automatically prunes camB's 16 textures!
      const oldSlotIdx = Number(camB) & 0xffffff;
      const oldGen = (Number(camB) >>> 24) & 0xff;
      world.despawn(camB).unwrap();
      host
        .renderWorld(world, { width: 48, height: 48, cameraEntity: camA, deltaSeconds: 1 / 60 })
        .unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(16);

      // Spawn a new camera reusing camB's entity index slot with bumped generation: starts fresh (`first-frame`), 0 bleed!
      const camReused = spawnTemporalUpscalerCamera(1.1);
      expect(Number(camReused) & 0xffffff).toBe(oldSlotIdx);
      expect((Number(camReused) >>> 24) & 0xff).toBe(oldGen + 1);
      expect(Number(camReused)).not.toBe(Number(camB));
      host
        .renderWorld(world, {
          width: 48,
          height: 48,
          cameraEntity: camReused,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      expect(temporalUpscaler.getLastResetReason()).toBe('first-frame');
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(32);

      // 4. Diagnostics-off zero overhead check while TemporalUpscaler is active
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      expect(
        host.inspectGraph()?.passes.some((p) => p.name.startsWith('temporal-upscaler-diagnostic-')),
      ).toBe(false);

      // 5. Disable TemporalUpscaler across all cameras -> 0 history textures, 0 auxiliary resources, 0 TemporalUpscaler passes,
      // while GTAO & Auto-Exposure remain active and intact!
      for (const c of [camA, camReused]) {
        const row = world.get(c, Camera);
        world.set(c, Camera, { ...row, antialias: ANTIALIAS_NONE }).unwrap();
        world.removeComponent(c, DynamicResolution).unwrap();
      }
      host
        .renderWorld(world, { width: 48, height: 48, cameraEntity: camA, deltaSeconds: 1 / 60 })
        .unwrap();
      host
        .renderWorld(world, {
          width: 48,
          height: 48,
          cameraEntity: camReused,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();

      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(0);
      expect(temporalUpscaler.getResidentAuxiliaryResourceCount()).toBe(0);
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
      const passesAfterOff = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
      expect(passesAfterOff.some((n) => n.startsWith('temporal-upscaler-'))).toBe(false);
      // Sibling / other features (GTAO & Auto-Exposure) remain healthy and active
      expect(passesAfterOff.some((n) => n.includes('ao') || n.includes('gtao'))).toBe(true);
      expect(passesAfterOff.some((n) => n.includes('auto-exposure'))).toBe(true);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});

interface BenchVariant {
  readonly id: string;
  readonly temporalUpscaler: null | {
    readonly renderScale: number;
    readonly historyScale: 1 | 2;
    readonly reprojectionField: boolean;
    readonly pixelAnimationClamping: boolean;
    readonly thinGeometryDetection: boolean;
    readonly resurrection: boolean;
  };
}

function buildBenchScene() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const box = assets.create(createBoxGeometry(0.75, 0.75, 0.75).unwrap()).unwrap();
  const slat = assets.create(createBoxGeometry(0.08, 2.6, 0.08).unwrap()).unwrap();
  for (let i = 0; i < 20; i++) {
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([
              ((i % 5) - 2) * 0.95,
              (Math.floor(i / 5) - 1.5) * 0.85,
              -0.6 - (i % 3) * 0.35,
            ]),
          },
        },
        { component: MeshFilter, data: { assetHandle: i % 4 === 0 ? slat : box } },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets
                .create(
                  Materials.standard({
                    baseColor: [
                      0.2 + ((i * 31) % 70) / 100,
                      0.25 + ((i * 47) % 65) / 100,
                      0.3 + ((i * 23) % 60) / 100,
                      1,
                    ],
                    roughness: 0.45,
                    metallic: 0.15,
                  }),
                )
                .unwrap(),
            ],
          },
        },
      )
      .unwrap();
  }
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([3, 5, 4]),
          quat: quat.fromLookAt(quat.create(), [3, 5, 4], [0, 0, 0], [0, 1, 0]),
        },
      },
      { component: DirectionalLight, data: { intensity: 2.5 } },
    )
    .unwrap();
  world.spawn({ component: Skylight, data: { intensity: 0.35 } }).unwrap();
  const cam = world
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
        },
      },
    )
    .unwrap();
  return { world, cam };
}

function decodeFp16DownsampleRgb(
  bytes: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const factorX = Math.max(1, Math.floor(srcW / dstW));
  const factorY = Math.max(1, Math.floor(srcH / dstH));
  const rowBytes = Math.floor(bytes.byteLength / Math.max(1, srcH));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dstW * dstH * 3);
  const inv = 1 / (factorX * factorY);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < factorY; dy++) {
        for (let dx = 0; dx < factorX; dx++) {
          const off = (y * factorY + dy) * rowBytes + (x * factorX + dx) * 8;
          r += decodeFp16(view.getUint16(off + 0, true));
          g += decodeFp16(view.getUint16(off + 2, true));
          b += decodeFp16(view.getUint16(off + 4, true));
        }
      }
      const dst = (y * dstW + x) * 3;
      out[dst + 0] = r * inv;
      out[dst + 1] = g * inv;
      out[dst + 2] = b * inv;
    }
  }
  return out;
}

function compareRgbError(
  actual: Float32Array,
  ref: Float32Array,
): { readonly mae: number; readonly maxAbsDiff: number } {
  const n = Math.min(actual.length, ref.length);
  let sum = 0;
  let maxDiff = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs((actual[i] ?? 0) - (ref[i] ?? 0));
    sum += d;
    if (d > maxDiff) maxDiff = d;
  }
  return {
    mae: Number((sum / Math.max(1, n)).toFixed(5)),
    maxAbsDiff: Number(maxDiff.toFixed(5)),
  };
}

function parseGpuPassTimingSumMs(jsonStr: string): number | null {
  if (!jsonStr || jsonStr.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(jsonStr) as {
      readonly passes?: ReadonlyArray<{ readonly gpuMs?: number; readonly durationMs?: number }>;
      readonly totalGpuMs?: number;
    };
    if (typeof parsed.totalGpuMs === 'number' && Number.isFinite(parsed.totalGpuMs)) {
      return parsed.totalGpuMs;
    }
    if (Array.isArray(parsed.passes) && parsed.passes.length > 0) {
      let sum = 0;
      let count = 0;
      for (const p of parsed.passes) {
        const ms = typeof p.gpuMs === 'number' ? p.gpuMs : p.durationMs;
        if (typeof ms === 'number' && Number.isFinite(ms)) {
          sum += ms;
          count += 1;
        }
      }
      return count > 0 ? sum : null;
    }
  } catch {
    return null;
  }
  return null;
}

async function renderBenchSupersampledReference(
  outW: number,
  outH: number,
  finalFrameIndex: number,
  zoom = 2,
): Promise<Float32Array> {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
    autoSyncEcsFeatures: false,
  }).unwrap();
  const s = buildBenchScene();
  try {
    const cx = Math.sin(finalFrameIndex * 0.14) * 0.35;
    s.world
      .set(s.cam, Transform, {
        pos: new Float32Array([cx, 0, 5]),
        quat: quat.fromLookAt(quat.create(), [cx, 0, 5], [cx * 0.5, 0, 0], [0, 1, 0]),
      })
      .unwrap();
    host
      .renderWorld(s.world, {
        width: outW * zoom,
        height: outH * zoom,
        renderScale: 1.0,
        deltaSeconds: 1 / 60,
        readbackTicketId: 923_900,
      })
      .unwrap();
    await native.queue.onSubmittedWorkDone();
    const rb = (await host.readbackTicket(923_900)).unwrap();
    return decodeFp16DownsampleRgb(rb.pixels, outW * zoom, outH * zoom, outW, outH);
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

function setBenchCameraPose(scene: ReturnType<typeof buildBenchScene>, frameIdx: number): void {
  const cx = Math.sin(frameIdx * 0.14) * 0.35;
  scene.world
    .set(scene.cam, Transform, {
      pos: new Float32Array([cx, 0, 5]),
      quat: quat.fromLookAt(quat.create(), [cx, 0, 5], [cx * 0.5, 0, 0], [0, 1, 0]),
    })
    .unwrap();
}

function summarizeBenchGpuTiming(gpuPassTimestampMs: readonly number[], gpuTimingEnabled: boolean) {
  if (gpuPassTimestampMs.length > 0) {
    return { available: true as const, ...summarizeMs(gpuPassTimestampMs) };
  }
  return {
    available: false as const,
    unavailableReason: gpuTimingEnabled
      ? 'no-resolved-gpu-timestamps-emitted'
      : 'timestamp-query-unavailable-on-device',
  };
}

function computeBenchProjected1080p(v: BenchVariant, scale: number) {
  if (v.temporalUpscaler === null) {
    return {
      scope: 'descriptor-budget-projection' as const,
      driverResidencyMeasurable: false as const,
      persistentBytes: 0,
      unaliasedTransientBytes: 0,
      resizeCoexistenceProjectionBytes: 0,
    };
  }
  const b = computeTemporalUpscalerHistoryBudget({
    outputWidth: 1920,
    outputHeight: 1080,
    renderScale: scale,
    historyScale: v.temporalUpscaler.historyScale,
    useCompute: true,
    hdrFormat: 'rgba16float',
    leanTemporal: true,
    hasTranslucentResponse: false,
    resurrection: v.temporalUpscaler.resurrection,
    thinGeometryActive: v.temporalUpscaler.thinGeometryDetection,
    diagnosticAllocatedBytes: 0,
  });
  return {
    scope: 'descriptor-budget-projection' as const,
    driverResidencyMeasurable: false as const,
    persistentBytes: b.totalPersistentBytes,
    unaliasedTransientBytes:
      b.transientGraphBytes + b.prevAtomicBufferBytes + b.reprojectionFieldBytes,
    resizeCoexistenceProjectionBytes: b.gpuInFlightResizeCoexistencePeakBytes,
  };
}

function sumActiveMeasuredPoolBytes(
  activeLifecycle:
    | ReturnType<
        NonNullable<
          ReturnType<KernelRenderHost['enableTemporalUpscaler']>['value']
        >['inspectResidentTextureLifecycle']
      >
    | undefined,
): number {
  if (activeLifecycle === undefined) return 0;
  return (
    activeLifecycle.committedHistoryBytes +
    activeLifecycle.committedResurrectionBytes +
    activeLifecycle.atomicPrevBufferBytes +
    activeLifecycle.reprojectionFieldBytes
  );
}

async function measureBenchVariant(
  v: BenchVariant,
  outW: number,
  outH: number,
  warmupFrames: number,
  measuredFrames: number,
  referenceRgb: Float32Array,
  ticketBase: number,
) {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
  const gpuTimingEnabled =
    (
      kernel as unknown as {
        enablePassTiming?(maxPasses?: number, maxFrames?: number): boolean;
      }
    ).enablePassTiming?.(64, 4) === true;
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
    autoSyncEcsFeatures: false,
  }).unwrap();
  const s = buildBenchScene();
  const scale = v.temporalUpscaler?.renderScale ?? 1.0;
  const temporalUpscalerHandle =
    v.temporalUpscaler === null
      ? undefined
      : host
          .enableTemporalUpscaler({
            renderScale: v.temporalUpscaler.renderScale,
            historyScale: v.temporalUpscaler.historyScale,
            reprojectionField: v.temporalUpscaler.reprojectionField,
            pixelAnimationClamping: v.temporalUpscaler.pixelAnimationClamping,
            thinGeometryDetection: v.temporalUpscaler.thinGeometryDetection,
            resurrection: v.temporalUpscaler.resurrection,
          })
          .unwrap();

  const cpuEncodeSubmitMs: number[] = [];
  const queueWaitMs: number[] = [];
  const serialCompletionMs: number[] = [];
  const actualSubmitIntervalMs: number[] = [];
  const gpuPassTimestampMs: number[] = [];
  let prevAfterSubmitTs = 0;
  const totalFrames = warmupFrames + measuredFrames;

  try {
    for (let f = 0; f < totalFrames; f++) {
      setBenchCameraPose(s, f);
      const tStart = performance.now();
      host
        .renderWorld(s.world, {
          width: outW,
          height: outH,
          renderScale: scale,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      const tAfterSubmit = performance.now();
      if (f >= warmupFrames && prevAfterSubmitTs > 0) {
        actualSubmitIntervalMs.push(tAfterSubmit - prevAfterSubmitTs);
      }
      prevAfterSubmitTs = tAfterSubmit;
      await native.queue.onSubmittedWorkDone();
      const tAfterGpu = performance.now();
      if (f >= warmupFrames) {
        cpuEncodeSubmitMs.push(tAfterSubmit - tStart);
        queueWaitMs.push(tAfterGpu - tAfterSubmit);
        serialCompletionMs.push(tAfterGpu - tStart);
        if (gpuTimingEnabled) {
          const rawJson =
            (kernel as unknown as { takePassTimingJson?(): string }).takePassTimingJson?.() ?? '';
          const parsed = parseGpuPassTimingSumMs(rawJson);
          if (parsed !== null) gpuPassTimestampMs.push(parsed);
        }
      }
    }

    const qualityFrameIdx = totalFrames;
    setBenchCameraPose(s, qualityFrameIdx);
    host
      .renderWorld(s.world, {
        width: outW,
        height: outH,
        renderScale: scale,
        deltaSeconds: 1 / 60,
        readbackTicketId: ticketBase,
      })
      .unwrap();
    await native.queue.onSubmittedWorkDone();
    const qualityRb = (await host.readbackTicket(ticketBase)).unwrap();
    assertAllFiniteFp16(qualityRb.pixels);
    const qualityVsRef = compareRgbError(
      decodeFp16DownsampleRgb(qualityRb.pixels, outW, outH, outW, outH),
      referenceRgb,
    );

    const activeBudget = temporalUpscalerHandle?.inspectHistoryBudget(outW, outH, scale);
    const activeLifecycle = temporalUpscalerHandle?.inspectResidentTextureLifecycle();
    const temporalUpscalerPasses =
      host.inspectGraph()?.passes.filter((p) => p.name.startsWith('temporal-upscaler-')).length ??
      0;

    return {
      id: v.id,
      outputExtent: [outW, outH],
      renderScale: scale,
      historyScale: activeBudget?.historyScale ?? 0,
      temporalUpscalerPassCount: temporalUpscalerPasses,
      residentHistoryTextures: activeLifecycle?.totalPoolAllocatedTextures ?? 0,
      cpuEncodeSubmit: summarizeMs(cpuEncodeSubmitMs),
      queueWait: summarizeMs(queueWaitMs),
      serialFrameCompletion: summarizeMs(serialCompletionMs),
      actualSubmitInterval: summarizeMs(actualSubmitIntervalMs),
      gpuPassTimestamp: summarizeBenchGpuTiming(gpuPassTimestampMs, gpuTimingEnabled),
      qualityVsSupersampledRef: {
        evaluatedFrame: qualityFrameIdx,
        rgbMae: qualityVsRef.mae,
        maxAbsDiff: qualityVsRef.maxAbsDiff,
      },
      activeMeasuredPoolBytes: sumActiveMeasuredPoolBytes(activeLifecycle),
      projected1080pDescriptorBudget: computeBenchProjected1080p(v, scale),
    };
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

describe('Stage 23.6 Comparable Whole-Frame Cost & Quality Benchmark [dawn]', () => {
  it('reports separated CPU, queue wait, serial completion, submit interval, GPU timestamps, memory, and matched-trajectory quality side-by-side', {
    timeout: 180_000,
  }, async () => {
    const warmupFrames = 6;
    const measuredFrames = 24;
    const referenceRgb = await renderBenchSupersampledReference(
      256,
      256,
      warmupFrames + measuredFrames,
      2,
    );
    const variants: readonly BenchVariant[] = [
      { id: 'native-100-temporal-upscaler-off', temporalUpscaler: null },
      {
        id: 'temporal-upscaler-50-toggles-off-1x',
        temporalUpscaler: {
          renderScale: 0.5,
          historyScale: 1,
          reprojectionField: false,
          pixelAnimationClamping: false,
          thinGeometryDetection: false,
          resurrection: false,
        },
      },
      {
        id: 'temporal-upscaler-50-default-1x-thin-off',
        temporalUpscaler: {
          renderScale: 0.5,
          historyScale: 1,
          reprojectionField: true,
          pixelAnimationClamping: true,
          thinGeometryDetection: false,
          resurrection: true,
        },
      },
      {
        id: 'temporal-upscaler-50-1x-thin-on',
        temporalUpscaler: {
          renderScale: 0.5,
          historyScale: 1,
          reprojectionField: true,
          pixelAnimationClamping: true,
          thinGeometryDetection: true,
          resurrection: true,
        },
      },
      {
        id: 'temporal-upscaler-50-2x-thin-off',
        temporalUpscaler: {
          renderScale: 0.5,
          historyScale: 2,
          reprojectionField: true,
          pixelAnimationClamping: true,
          thinGeometryDetection: false,
          resurrection: true,
        },
      },
      {
        id: 'temporal-upscaler-50-2x-thin-on',
        temporalUpscaler: {
          renderScale: 0.5,
          historyScale: 2,
          reprojectionField: true,
          pixelAnimationClamping: true,
          thinGeometryDetection: true,
          resurrection: true,
        },
      },
    ];

    const results = [];
    for (let i = 0; i < variants.length; i++) {
      results.push(
        await measureBenchVariant(
          mustDef(variants[i], 'variant'),
          256,
          256,
          warmupFrames,
          measuredFrames,
          referenceRgb,
          923_910 + i,
        ),
      );
    }

    expect(results[0]?.temporalUpscalerPassCount).toBe(0);
    expect(results[0]?.activeMeasuredPoolBytes).toBe(0);
    expect(results[2]?.historyScale).toBe(1);
    expect(results[3]?.temporalUpscalerPassCount).toBeGreaterThan(
      results[2]?.temporalUpscalerPassCount ?? 0,
    );
    expect(results[4]?.historyScale).toBe(2);
    expect(results[4]?.projected1080pDescriptorBudget.persistentBytes).toBeGreaterThan(
      results[2]?.projected1080pDescriptorBudget.persistentBytes ?? 0,
    );
    // Every variant reports real matched-trajectory output quality alongside cost (never claiming speedup across differing quality):
    for (const r of results) {
      expect(Number.isFinite(r.qualityVsSupersampledRef.rgbMae)).toBe(true);
      expect(r.qualityVsSupersampledRef.rgbMae).toBeGreaterThanOrEqual(0);
      expect(r.cpuEncodeSubmit.meanMs).toBeGreaterThan(0);
      expect(r.serialFrameCompletion.meanMs).toBeGreaterThanOrEqual(r.cpuEncodeSubmit.meanMs);
      expect(r.actualSubmitInterval.meanMs).toBeGreaterThan(0);
    }
  });
});
