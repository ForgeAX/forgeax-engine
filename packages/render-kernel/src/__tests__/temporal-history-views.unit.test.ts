import { describe, expect, it } from 'vitest';
import type { KernelOwnedAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { TextureId } from '../handles.js';

function createFakeAssets(): {
  readonly assets: KernelOwnedAssetApi;
  readonly created: number[];
  readonly destroyed: number[];
} {
  let nextId = 1;
  const created: number[] = [];
  const destroyed: number[] = [];
  const assets = {
    createTexture: () => {
      const id = nextId++;
      created.push(id);
      return ok(id as TextureId);
    },
    destroyTexture: (id: TextureId) => {
      destroyed.push(id as number);
      return ok(undefined);
    },
  } as unknown as KernelOwnedAssetApi;
  return { assets, created, destroyed };
}

describe('TemporalHistoryPool per-view XR isolation', () => {
  it('isolates ping-pong textures between xr.eye.0 and xr.eye.1 without cross-contamination', () => {
    const { assets } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 1024, height: 1024, format: 'rgba16float' as const };

    const leftF0 = pool.acquire('gtao.history', desc, 'xr.eye.0').unwrap();
    const rightF0 = pool.acquire('gtao.history', desc, 'xr.eye.1').unwrap();

    expect(leftF0.historyValid).toBe(false);
    expect(rightF0.historyValid).toBe(false);
    expect(leftF0.read).not.toBe(rightF0.read);
    expect(leftF0.write).not.toBe(rightF0.write);
    expect(leftF0.read).not.toBe(rightF0.write);
    expect(pool.slotCount).toBe(2);

    pool.advanceFrame();

    const leftF1 = pool.acquire('gtao.history', desc, 'xr.eye.0').unwrap();
    const rightF1 = pool.acquire('gtao.history', desc, 'xr.eye.1').unwrap();
    expect(leftF1.historyValid).toBe(true);
    expect(rightF1.historyValid).toBe(true);
    expect(leftF1.read).toBe(leftF0.write);
    expect(rightF1.read).toBe(rightF0.write);
    expect(leftF1.read).not.toBe(rightF1.read);
  });

  it('invalidates a single view or all views cleanly on XR teleport / recenter', () => {
    const { assets, destroyed } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 512, height: 512, format: 'rgba16float' as const };

    pool.acquire('taa.history', desc, 'xr.eye.0').unwrap();
    pool.acquire('taa.history', desc, 'xr.eye.1').unwrap();
    pool.advanceFrame();

    pool.invalidateView('xr.eye.0');
    expect(pool.peek('taa.history', 'xr.eye.0')?.historyValid).toBe(false);
    expect(pool.peek('taa.history', 'xr.eye.1')?.historyValid).toBe(true);

    pool.invalidateAll();
    expect(pool.peek('taa.history', 'xr.eye.1')?.historyValid).toBe(false);

    pool.releaseView('xr.eye.0');
    expect(pool.slotCount).toBe(1);
    expect(destroyed.length).toBe(2);
    expect(pool.peek('taa.history', 'xr.eye.0')).toBeUndefined();
    expect(pool.peek('taa.history', 'xr.eye.1')).toBeDefined();
  });

  it('keeps default main view backwards-compatible with unscoped keys', () => {
    const { assets } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 256, height: 256, format: 'rgba8unorm' as const };

    const slot = pool.acquire('ssr.history', desc).unwrap();
    expect(slot.key).toBe('ssr.history');
    expect(pool.peek('ssr.history')?.read).toBe(slot.read);
  });
});

import {
  computeTemporalUpscalerHistoryUpdateQuota,
  computeTemporalUpscalerRollingIndexCount,
  computeTemporalUpscalerTheoricRejectionBlend,
  packTemporalUpscalerSecondaryAndQualityWord,
  resolveEffectiveSpatialAaQuality,
  resolveTemporalUpscalerEffectiveHistoryScale,
  selectTemporalUpscalerResurrectionRollingFrame,
  spatialAaQualityToIterations,
  unpackTemporalUpscalerSecondaryAndQualityWord,
} from '../pipeline/features/temporal-upscaler-feature.js';

describe('Stage 23.4 + Review 23.3 batch-scoped temporal commit & rolling resurrection selector', () => {
  it('scopes advanceFrame and discardTouched to touchEpoch/viewKey so failed view A cannot be committed by view B', () => {
    const { assets } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 64, height: 64, format: 'rgba16float' as const };
    const commits: string[] = [];
    const discards: string[] = [];
    pool.registerCommitHook('test-hook', (ctx) => {
      commits.push(`${[...ctx.epochs].join(',')}:${[...ctx.viewKeys].join(',')}`);
    });
    pool.registerDiscardHook('test-hook', (ctx) => {
      discards.push(`${[...ctx.epochs].join(',')}:${[...ctx.viewKeys].join(',')}`);
    });

    // Epoch A1: view-a acquires and fails pre-submit
    const epochA1 = pool.beginTouchEpoch();
    const a1 = pool.acquire('temporalUpscaler.color', desc, 'view-a').unwrap();
    expect(a1.historyValid).toBe(false);
    const a1ReadBefore = a1.read;
    const a1WriteBefore = a1.write;

    // Epoch B1: view-b acquires and commits exclusively for epoch B1 / view-b
    const epochB1 = pool.beginTouchEpoch();
    const b1 = pool.acquire('temporalUpscaler.color', desc, 'view-b').unwrap();
    pool.advanceFrame({ epochs: [epochB1], viewKeys: ['view-b'] });

    // view-b advanced, while view-a MUST remain unseeded and unflipped!
    expect(pool.peek('temporalUpscaler.color', 'view-b')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'view-b')?.read).toBe(b1.write);
    expect(pool.peek('temporalUpscaler.color', 'view-a')?.historyValid).toBe(false);
    expect(pool.peek('temporalUpscaler.color', 'view-a')?.read).toBe(a1ReadBefore);
    expect(pool.peek('temporalUpscaler.color', 'view-a')?.write).toBe(a1WriteBefore);

    // Discard failed epoch A1 explicitly
    pool.discardPendingFrame({ epochs: [epochA1], viewKeys: ['view-a'] });
    expect(commits).toEqual([`${epochB1}:view-b`]);
    expect(discards).toEqual([`${epochA1}:view-a`]);

    // Retry view-a in epoch A2 -> succeeds cleanly
    const epochA2 = pool.beginTouchEpoch();
    const a2 = pool.acquire('temporalUpscaler.color', desc, 'view-a').unwrap();
    expect(a2.historyValid).toBe(false);
    expect(a2.write).toBe(a1WriteBefore);
    pool.advanceFrame({ epochs: [epochA2], viewKeys: ['view-a'] });
    expect(pool.peek('temporalUpscaler.color', 'view-a')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'view-a')?.read).toBe(a1WriteBefore);
  });

  it('matches the 2-slot rolling resurrection selector from F0 through F95 without F93 read/write slot collision', () => {
    expect(computeTemporalUpscalerRollingIndexCount(31)).toBe(62);
    const slots = [
      {
        guideTex: undefined,
        colorTex: undefined,
        metadataTex: undefined,
        width: 64,
        height: 64,
        guideWidth: 64,
        guideHeight: 64,
        viewProjection: new Float32Array(16),
        storedAt: undefined as number | undefined,
        rollingIndex: undefined as number | undefined,
        fromReset: false,
        inputWidth: 64,
        inputHeight: 64,
        exposure: 1,
        preExposure: 1,
      },
      {
        guideTex: undefined,
        colorTex: undefined,
        metadataTex: undefined,
        width: 64,
        height: 64,
        guideWidth: 64,
        guideHeight: 64,
        viewProjection: new Float32Array(16),
        storedAt: undefined as number | undefined,
        rollingIndex: undefined as number | undefined,
        fromReset: false,
        inputWidth: 64,
        inputHeight: 64,
        exposure: 1,
        preExposure: 1,
      },
    ] as const;

    let acc = 0;
    let lastRolling = 0;
    const historyByFrame = new Map<
      number,
      {
        sourceStoredAt: number | undefined;
        sourceSlot: 0 | 1 | undefined;
        storeDue: boolean;
        storeSlot: 0 | 1;
      }
    >();

    for (let f = 0; f <= 95; f++) {
      const reset = f === 0;
      const sel = selectTemporalUpscalerResurrectionRollingFrame({
        enabled: true,
        reset,
        skipTemporal: false,
        interval: 31,
        accumulatedFrameCount: acc,
        lastFrameRollingIndex: lastRolling,
        slots,
        inW: 64,
        inH: 64,
        histW: 64,
        histH: 64,
      });
      const sourceStoredAt =
        sel.sourceSlot !== undefined ? slots[sel.sourceSlot].storedAt : undefined;
      if (sel.storeDue && sel.sourceSlot !== undefined) {
        expect(sel.sourceSlot).not.toBe(sel.storeSlot);
      }
      historyByFrame.set(f, {
        sourceStoredAt,
        sourceSlot: sel.sourceSlot,
        storeDue: sel.storeDue,
        storeSlot: sel.storeSlot,
      });
      if (sel.storeDue) {
        slots[sel.storeSlot].storedAt = f;
        slots[sel.storeSlot].rollingIndex = sel.currentFrameRollingIndex;
        slots[sel.storeSlot].fromReset = reset;
      }
      lastRolling = sel.currentFrameRollingIndex;
      acc = reset ? 1 : acc + 1;
    }

    expect(historyByFrame.get(1)?.sourceStoredAt).toBeUndefined(); // resRolling=0 === prevRolling=0 excluded
    expect(historyByFrame.get(2)?.sourceStoredAt).toBe(0);
    expect(historyByFrame.get(31)).toMatchObject({
      sourceStoredAt: 0,
      sourceSlot: 0,
      storeDue: true,
      storeSlot: 1,
    });
    expect(historyByFrame.get(32)?.sourceStoredAt).toBe(0);
    expect(historyByFrame.get(33)?.sourceStoredAt).toBe(0);
    expect(historyByFrame.get(61)?.sourceStoredAt).toBe(0);
    expect(historyByFrame.get(62)).toMatchObject({
      sourceStoredAt: 31,
      sourceSlot: 1,
      storeDue: true,
      storeSlot: 0,
    });
    expect(historyByFrame.get(63)?.sourceStoredAt).toBe(31);
    expect(historyByFrame.get(64)?.sourceStoredAt).toBe(62);
    expect(historyByFrame.get(72)?.sourceStoredAt).toBe(62);
    expect(historyByFrame.get(93)).toMatchObject({
      sourceStoredAt: 62,
      sourceSlot: 0,
      storeDue: true,
      storeSlot: 1,
    });
    expect(historyByFrame.get(94)?.sourceStoredAt).toBe(62);
    expect(historyByFrame.get(95)?.sourceStoredAt).toBe(93);
  });

  it('computes Stage 23.4 quota (N, h, clamp, invVel, rejectionFactor=0.875) for r=1 vs r=2 decoupled from s and enforces pre-allocation downgrades', () => {
    const q1 = computeTemporalUpscalerHistoryUpdateQuota(1920, 1920, 16);
    expect(q1.actualHistoryRatio).toBe(1);
    expect(q1.sampleCountN).toBe(16);
    expect(q1.hysteresisH).toBe(0.0625);
    expect(q1.velocityClampAmplitude).toBe(0.75);
    expect(q1.invVelocityThreshold).toBe(1.0);
    expect(q1.rejectionFactor).toBe(0.875);

    const q2 = computeTemporalUpscalerHistoryUpdateQuota(3840, 1920, 16);
    expect(q2.actualHistoryRatio).toBe(2);
    expect(q2.sampleCountN).toBe(4);
    expect(q2.hysteresisH).toBe(0.25);
    expect(q2.velocityClampAmplitude).toBe(0.0);
    expect(q2.invVelocityThreshold).toBe(0.5);
    expect(q2.rejectionFactor).toBe(0.875);

    expect(computeTemporalUpscalerTheoricRejectionBlend(960, 1920, 16)).toBeCloseTo(1 / 65, 8);
    expect(computeTemporalUpscalerTheoricRejectionBlend(1920, 1920, 16)).toBeCloseTo(1 / 17, 8);

    const dimDown = resolveTemporalUpscalerEffectiveHistoryScale({
      outputWidth: 4096,
      outputHeight: 2160,
      inputWidth: 2048,
      inputHeight: 1080,
      requestedHistoryScale: 2,
      hdrBpp: 8,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      maxTextureDimension2D: 4096,
    });
    expect(dimDown).toMatchObject({
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      effectiveHistoryRatio: 1,
      historyWidth: 4096,
      downgraded: true,
      downgradeReason: 'max-texture-dimension-exceeded',
    });

    const memDown = resolveTemporalUpscalerEffectiveHistoryScale({
      outputWidth: 1920,
      outputHeight: 1080,
      inputWidth: 1920,
      inputHeight: 1080,
      requestedHistoryScale: 2,
      hdrBpp: 8,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      maxTextureDimension2D: 8192,
      maxHistoryPersistentBytes: 64 * 1024 * 1024,
    });
    expect(memDown).toMatchObject({
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      downgraded: true,
      downgradeReason: 'max-history-budget-exceeded',
    });

    const singleDown = resolveTemporalUpscalerEffectiveHistoryScale({
      outputWidth: 1920,
      outputHeight: 1080,
      inputWidth: 1920,
      inputHeight: 1080,
      requestedHistoryScale: 2,
      hdrBpp: 8,
      leanTemporal: true,
      hasTranslucentResponse: false,
      resurrection: true,
      maxTextureDimension2D: 8192,
      maxSingleResourceBytes: 32 * 1024 * 1024,
    });
    expect(singleDown).toMatchObject({
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      downgraded: true,
      downgradeReason: 'max-single-resource-bytes-exceeded',
    });

    expect(resolveEffectiveSpatialAaQuality('low', 2)).toBe(0);
    expect(spatialAaQualityToIterations(resolveEffectiveSpatialAaQuality('high', 1))).toBe(3);
    expect(spatialAaQualityToIterations(resolveEffectiveSpatialAaQuality('epic', 2))).toBe(8);

    const packed = packTemporalUpscalerSecondaryAndQualityWord(true, 'high', 1, 16);
    expect(unpackTemporalUpscalerSecondaryAndQualityWord(packed)).toEqual({
      hasSecondary: true,
      updateQuality: 'high',
      spatialAaQuality: 1,
      spatialAaIterations: 3,
      maxSampleCount: 16,
    });
  });
});

describe('Review 23.4 Part 0.3: staged resize commit isolation & scopedKey deletion safety', () => {
  it('preserves main view history when a non-main view resizes (scopedKey deletion safety) and isolates failed/aborted/skipped resizes with <= 1 staged pair', () => {
    const { assets, created, destroyed } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const d64 = { width: 64, height: 64, format: 'rgba16float' as const };
    const d48 = { width: 48, height: 48, format: 'rgba16float' as const };
    const d32 = { width: 32, height: 32, format: 'rgba16float' as const };

    // 1. Seed both main and secondary view at 64x64
    const ep0 = pool.beginTouchEpoch();
    pool.acquire('temporalUpscaler.color', d64, 'main').unwrap();
    pool.acquire('temporalUpscaler.color', d64, 'camera:2').unwrap();
    pool.advanceFrame({ epochs: [ep0] });
    const mainCommittedRead = pool.peek('temporalUpscaler.color', 'main')?.read;
    const secCommittedRead = pool.peek('temporalUpscaler.color', 'camera:2')?.read;
    expect(pool.peek('temporalUpscaler.color', 'main')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'camera:2')?.historyValid).toBe(true);

    // Non-main view resizes (unseeded replacement path after invalidation AND committed staged path) -> main view MUST stay intact!
    pool.invalidate('temporalUpscaler.color', 'camera:2');
    const ep1 = pool.beginTouchEpoch();
    pool.acquire('temporalUpscaler.color', d48, 'camera:2').unwrap();
    pool.advanceFrame({ epochs: [ep1], viewKeys: ['camera:2'] });
    expect(pool.peek('temporalUpscaler.color', 'main')?.read).toBe(mainCommittedRead);
    expect(pool.peek('temporalUpscaler.color', 'main')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'camera:2')?.width).toBe(48);
    expect(secCommittedRead).not.toBe(pool.peek('temporalUpscaler.color', 'camera:2')?.read);

    // 2. Failed/discarded resize on main view (64 -> 48 discarded -> retry 64):
    const liveBeforeDiscard = created.length - destroyed.length;
    const epFail = pool.beginTouchEpoch();
    const staged48 = pool.acquire('temporalUpscaler.color', d48, 'main').unwrap();
    expect(staged48.historyValid).toBe(false);
    expect(staged48.width).toBe(48);
    // Repeated uncommitted resize to 32 replaces prior staged pair -> peak stays <= +2 textures (1 staged pair)!
    const staged32 = pool.acquire('temporalUpscaler.color', d32, 'main').unwrap();
    expect(staged32.width).toBe(32);
    expect(created.length - destroyed.length).toBe(liveBeforeDiscard + 2);

    pool.discardPendingFrame({ epochs: [epFail], viewKeys: ['main'] });
    expect(created.length - destroyed.length).toBe(liveBeforeDiscard);
    expect(pool.peek('temporalUpscaler.color', 'main')?.width).toBe(64);
    expect(pool.peek('temporalUpscaler.color', 'main')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'main')?.read).toBe(mainCommittedRead);

    // 3. skipTemporal resize (touch=false) settles cleanly on advanceFrame without clobbering committed 64x64 history:
    const epSkip = pool.beginTouchEpoch();
    const skip48 = pool.acquire('temporalUpscaler.color', d48, 'main', false).unwrap();
    expect(skip48.width).toBe(48);
    expect(created.length - destroyed.length).toBe(liveBeforeDiscard + 2);
    pool.advanceFrame({ epochs: [epSkip], viewKeys: ['main'] });
    expect(created.length - destroyed.length).toBe(liveBeforeDiscard);
    expect(pool.peek('temporalUpscaler.color', 'main')?.width).toBe(64);
    expect(pool.peek('temporalUpscaler.color', 'main')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'main')?.read).toBe(mainCommittedRead);

    // 4. Committed resize promotes staged pair, makes write->read, and reclaims old 64x64 pair:
    const epCommit = pool.beginTouchEpoch();
    const commit48 = pool.acquire('temporalUpscaler.color', d48, 'main').unwrap();
    pool.advanceFrame({ epochs: [epCommit], viewKeys: ['main'] });
    expect(created.length - destroyed.length).toBe(liveBeforeDiscard);
    expect(pool.peek('temporalUpscaler.color', 'main')?.width).toBe(48);
    expect(pool.peek('temporalUpscaler.color', 'main')?.historyValid).toBe(true);
    expect(pool.peek('temporalUpscaler.color', 'main')?.read).toBe(commit48.write);
  });
});
