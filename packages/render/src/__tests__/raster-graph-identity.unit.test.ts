import { describe, expect, it, vi } from 'vitest';
import { RasterGraphIdentity } from '../gpu-driven/production-raster-frame';

const scene = { scene: {} };
const view = { graphResourceGeneration: 1 };
const row = (classKey: string, recordingClassKey = classKey) => ({ classKey, recordingClassKey });

it('compares class membership without sorting changing rosters', () => {
  const owner = new RasterGraphIdentity();
  const batches = ['z', 'a', 'm'].map((key) => row(key));
  const sort = vi.spyOn(Array.prototype, 'sort');
  try {
    const first = owner.update({ scene, view, liveRasterBatches: batches });
    const shuffled = owner.update({ scene, view, liveRasterBatches: [...batches].reverse() });
    expect(shuffled.raw).toBe(first.raw);
    expect(shuffled.recording).toBe(first.recording);
    expect(sort).not.toHaveBeenCalled();
  } finally {
    sort.mockRestore();
  }
});

describe('raster graph dependency projections', () => {
  it('retains only the stock identity across physical mesh replacement', () => {
    const owner = new RasterGraphIdentity();
    const update = (mesh: string, layout: string) =>
      owner.update({ scene, view, liveRasterBatches: [row(mesh, layout)] });
    const first = update('mesh-a/layout-a', 'layout-a');
    const replaced = update('mesh-b/layout-a', 'layout-a');
    expect(replaced.raw).not.toBe(first.raw);
    expect(replaced.recording).toBe(first.recording);
    const layout = update('mesh-b/layout-b', 'layout-b');
    expect(layout.raw).not.toBe(replaced.raw);
    // A new stock class is projected into the compiled graph, not recompiled.
    expect(layout.recording).toBe(replaced.recording);
  });

  it('invalidates both projections on a pass-list generation change', () => {
    const owner = new RasterGraphIdentity();
    const frame = { scene, view, liveRasterBatches: [row('raw', 'stock')] };
    const first = owner.update(frame);
    const replacement = owner.update({ ...frame, view: { graphResourceGeneration: 2 } });
    expect(replacement.raw).not.toBe(first.raw);
    expect(replacement.recording).not.toBe(first.recording);
  });

  it('keeps the graph across table and skin binding replacement and observes scene identity', () => {
    const owner = new RasterGraphIdentity();
    const frame = {
      scene,
      view,
      liveRasterBatches: [row('raw', 'stock')],
      materialRaster: { visibleBindingIdentity: {} },
      skinRaster: { visibleBindingIdentity: {} },
    };
    const first = owner.update(frame);
    // Visible-window bindings are resolved per encode, never compiled in.
    frame.skinRaster.visibleBindingIdentity = {};
    const changedSkin = owner.update(frame);
    expect(changedSkin.raw).toBe(first.raw);
    expect(changedSkin.recording).toBe(first.recording);
    frame.materialRaster.visibleBindingIdentity = {};
    const changedTables = owner.update(frame);
    expect(changedTables.recording).toBe(changedSkin.recording);
    const newScene = owner.update({ ...frame, scene: { scene: {} } });
    expect(newScene.raw).not.toBe(first.raw);
    expect(newScene.recording).not.toBe(first.recording);
    owner.clear();
    const recovered = owner.update(frame);
    expect(recovered.raw).not.toBe(first.raw);
    expect(recovered.recording).not.toBe(first.recording);
  });
});

describe('stock-recorder raster classes', () => {
  it('keeps the recording identity when classes appear, disappear and return', () => {
    const owner = new RasterGraphIdentity();
    const update = (...keys: string[]) =>
      owner.update({ scene, view, liveRasterBatches: keys.map((key) => row(`mesh/${key}`, key)) });
    const base = update('a').recording;
    owner.built(['a']);
    // A grenade-like class first seen in battle joins the compiled graph.
    expect(update('a', 'b').recording).toBe(base);
    expect(update('a').recording).toBe(base);
    expect(update('a', 'b').recording).toBe(base);
    // Leaving the live roster releases the name. Re-entry is a second admission
    // to the same graph identity and contributes a second diagnostic change.
    expect(owner.changes.lateRecordingClasses).toBe(2);
    expect(update('a', 'c').raw).not.toBe(update('a').raw);
    const rebuilt = owner.update({
      scene,
      view: { graphResourceGeneration: 2 },
      liveRasterBatches: [row('mesh/a', 'a')],
    }).recording;
    expect(rebuilt).not.toBe(base);
  });
});
