import {
  type KernelOwnedAssetApi,
  kernelErr,
  ok,
  TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { type CloudPlan, CloudViewHistory } from '../tracing/history';
import { cloudViewLayout } from '../tracing/view';
import { cloudFrame, volumeLayer } from './volume.fixture';

function historyFixture() {
  let next = 100;
  let failAt = 0;
  const textures = new Set<number>();
  const pool = new TemporalHistoryPool({
    createTexture() {
      const id = ++next;
      if (id === failAt)
        return kernelErr('kernel-budget-exceeded', 'history-test', 'space', 'retry');
      textures.add(id);
      return ok(id as TextureId);
    },
    destroyTexture(id: TextureId) {
      expect(textures.delete(id)).toBe(true);
      return ok(undefined);
    },
  } as unknown as KernelOwnedAssetApi);
  const history = new CloudViewHistory(pool);
  const layer = volumeLayer();
  const plan = (width = 1287, minMax = false): CloudPlan => ({
    layout: cloudViewLayout([width, 724], layer.rendering),
    minMax,
    rasterReason: minMax ? undefined : 'no-rg16float-storage-load',
    forward: false,
    emptySpace: false,
  });
  const stage = (key = 'main', version = 0, width = 1287, exposure = 1) => {
    const epoch = pool.beginTouchEpoch();
    const frame = cloudFrame(key, version, exposure);
    const view = history.prepare(frame, layer, plan(width));
    if (!view?.pending) throw history.lastError ?? new Error('no pending view');
    view.pending.drawn = true;
    return { epoch, view, frame };
  };
  return {
    pool,
    history,
    layer,
    textures,
    plan,
    stage,
    fail: () => {
      failAt = next + 3;
    },
  };
}

describe('cloud submission scope', () => {
  it.each([
    0,
    1,
    2,
    3,
    'direct',
  ] as const)('reports the controls written to the submitted %s view', (mode) => {
    const { pool, history, plan } = historyFixture();
    const layer = volumeLayer(
      {},
      {
        mode: mode === 'direct' ? 0 : mode,
        scale: 0.5,
        applyFogLate: true,
        distanceToMaxSamplesMeters: 0,
        emptySpaceSkippingVolumeDepthMeters: 0,
        stepSizeOnZeroConservativeDensity: 3,
        emptySpaceSkipping: true,
      },
    );
    const layout = cloudViewLayout([1287, 724], layer.rendering, mode === 'direct');
    const epoch = pool.beginTouchEpoch();
    const view = history.prepare(cloudFrame(), layer, { ...plan(), layout, emptySpace: false });
    if (!view?.pending) throw new Error('missing submission');
    const words = new Float32Array(view.uniforms.bytes.buffer);
    const scale = mode === 2 ? 0.5 : 1;
    const late = mode === 0 || mode === 2;
    expect(words[67]).toBe(100);
    expect(words[70]).toBe(1000 / 64);
    expect(words[108]).toBe(scale / (mode === 0 || mode === 1 ? 2 : 1));
    expect(words[117]).toBe(+late);
    view.pending.drawn = true;
    pool.advanceFrame({ epochs: [epoch] });
    expect(history.inspect().views.main?.rendering).toMatchObject({
      scale,
      applyFogLate: late,
      distanceToMaxSamplesMeters: 0.01,
      emptySpaceSkipping: false,
      emptySpaceSkippingVolumeDepthMeters: 1000,
      volumetricRenderTarget: mode !== 'direct',
    });
    expect(layer.rendering).toMatchObject({
      scale: 0.5,
      applyFogLate: true,
      emptySpaceSkippingVolumeDepthMeters: 0,
    });
    history.dispose();
  });

  it('advances exactly once for ready frames and preserves color, phase and exposure on discard', () => {
    const { pool, history, stage, layer, plan, textures } = historyFixture();
    const first = stage();
    expect(history.inspect().views.main).toBeUndefined();
    expect(history.prepare(first.frame, layer, plan())).toBe(first.view);
    pool.advanceFrame({ epochs: [first.epoch] });
    pool.advanceFrame({ epochs: [first.epoch] });
    expect(history.inspect().views.main).toMatchObject({
      frame: 1,
      pixelOffset: [0, 1],
      historyUsed: false,
    });
    expect(textures.size).toBe(4);
    expect(history.inspect().historyBytes).toBe(644 * 362 * 8 * 4);
    const skipped = stage('main', 0, 1287, 0.25);
    const read = skipped.view.slots[0]?.read;
    pool.discardPendingFrame({ epochs: [skipped.epoch] });
    expect(history.inspect().views.main?.frame).toBe(1);
    const second = stage('main', 0, 1287, 0.5);
    expect(second.view.slots[0]?.read).toBe(read);
    expect(second.view.pending?.previous?.preExposure).toBe(1);
    pool.advanceFrame({ epochs: [second.epoch] });
    expect(history.inspect().views.main).toMatchObject({
      frame: 2,
      pixelOffset: [1, 1],
      preExposure: 0.5,
      historyUsed: true,
    });
    const cut = stage('main', 1);
    pool.advanceFrame({ epochs: [cut.epoch] });
    expect(history.inspect().views.main).toMatchObject({
      frame: 3,
      pixelOffset: [0, 1],
      historyUsed: false,
      resetReasons: ['camera-cut'],
    });
    history.reset();
    expect(textures.size).toBe(0);
    expect(history.inspect().views.main).toBeUndefined();
    const restart = stage();
    pool.advanceFrame({ epochs: [restart.epoch] });
    expect(history.inspect().views.main?.historyUsed).toBe(false);
    history.dispose();
    expect(pool.slotCount).toBe(0);
  });

  it('stages resized pairs without replacing the last submitted read until receipt', () => {
    const { pool, history, stage, textures } = historyFixture();
    const current = stage();
    const prior = current.view.slots[0]?.write;
    pool.advanceFrame({ epochs: [current.epoch] });
    const resize = stage('main', 0, 1920);
    expect(resize.view.slots[0]?.read).toBe(prior);
    expect(resize.view.pending?.previousSize).toEqual([644, 362]);
    expect(textures.size).toBe(8);
    expect(history.inspect().stagedHistoryBytes).toBe(960 * 362 * 8 * 4);
    pool.discardPendingFrame({ epochs: [resize.epoch] });
    expect(textures.size).toBe(4);
    expect(history.inspect().views.main?.sceneSize).toEqual([1287, 724]);
    const retry = stage('main', 0, 1920);
    pool.advanceFrame({ epochs: [retry.epoch] });
    expect(history.inspect().views.main?.historyUsed).toBe(true);
    expect(history.inspect().stagedHistoryBytes).toBe(0);
    expect(textures.size).toBe(4);
    history.dispose();
  });

  it('isolates batched view keys, discards failed allocations and releases retired scopes', () => {
    const { pool, history, stage, layer, plan, textures, fail } = historyFixture();
    fail();
    const failed = pool.beginTouchEpoch();
    expect(history.prepare(cloudFrame(), layer, plan())).toBeUndefined();
    expect(history.lastError?.code).toBe('kernel-budget-exceeded');
    pool.discardPendingFrame({ epochs: [failed] });
    expect(textures.size).toBe(0);
    const left = stage('eye-left');
    const right = stage('eye-right');
    expect(left.view.slots[0]?.write).not.toBe(right.view.slots[0]?.write);
    pool.advanceFrame({ epochs: [left.epoch, right.epoch] });
    expect(history.lastError).toBeUndefined();
    expect(textures.size).toBe(8);
    const remaining = stage('eye-right');
    pool.advanceFrame({ epochs: [remaining.epoch] });
    expect(Object.keys(history.inspect().views)).toEqual(['eye-right']);
    expect(history.inspect().views['eye-right']?.historyUsed).toBe(true);
    expect(textures.size).toBe(4);
    history.dispose();
    expect(textures.size).toBe(0);
  });

  it('uses a third history lane only with the compute min/max pair', () => {
    const { pool, history, layer, plan, textures } = historyFixture();
    const epoch = pool.beginTouchEpoch();
    const view = history.prepare(cloudFrame(), layer, plan(1287, true));
    expect(view?.slots).toHaveLength(3);
    pool.discardPendingFrame({ epochs: [epoch] });
    expect(textures.size).toBe(0);
    history.dispose();
  });
});
