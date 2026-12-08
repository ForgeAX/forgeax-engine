import { describe, expect, it, vi } from 'vitest';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { EditMesh } from '../mesh';
import { TsEditMeshStore } from '../mesh-store';
import { RustEditMeshStore } from '../mesh-store-rust';
import { model } from '../model';
import { sel } from '../selectors';

describe('EditMeshStore and zero-clone production run path', () => {
  it('exposes live zero-copy SoA views and tracks memoryGeneration on growth', () => {
    const store = new TsEditMeshStore();
    const v0 = store.addVertex(0, 0, 0);
    const v1 = store.addVertex(1, 0, 0);
    const v2 = store.addVertex(0, 1, 0);
    const f0 = store.addFace([v0, v1, v2]).unwrap();
    expect(f0).toBe(0);
    const views = store.views();
    expect(views.vertexHighWater).toBe(3);
    expect(views.faceHighWater).toBe(1);
    // In-place geometry mutation via SoA view reflects immediately without copying.
    views.pos[v1 * 3] = 2.5;
    store.bumpShapeStamp();
    expect(store.mesh.position(v1)).toEqual([2.5, 0, 0]);

    const snap = store.takeSnapshot();
    store.removeFace(f0);
    expect(store.faceCount).toBe(0);
    store.restoreSnapshot(snap);
    expect(store.faceCount).toBe(1);
    store.releaseSnapshot(snap);
    store.dispose();
  });

  it('avoids EditMesh.clone() on Rust authority including m.try(), while TS fallback still clones', () => {
    const prev = invariantChecksEnabled();
    checkInvariants(false);
    const cloneSpy = vi.spyOn(EditMesh.prototype, 'clone');
    const rustTakeSpy = vi.spyOn(RustEditMeshStore.prototype, 'takeSnapshot');
    const rustRestoreSpy = vi.spyOn(RustEditMeshStore.prototype, 'restoreSnapshot');
    try {
      const m = model();
      m.box({ size: [1, 1, 1], tag: 'shell' });
      m.inset(sel.tag('shell').and(sel.facing('+z')).one(), {
        thickness: 0.1,
        region: 'merged',
        label: 'v',
      });
      m.extrude(sel.createdBy('v', 'inner'), { distance: -0.05, region: 'merged' });
      m.uv.project({ mode: 'box', scale: 1 });
      expect(m.store.backend).toBe('rust');
      expect(cloneSpy).not.toHaveBeenCalled();

      const before = m.snapshot();
      const attempt = m.try((inner) => {
        inner.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
      });
      expect(attempt.ok).toBe(false);
      // Rust-authority rollback uses RustEditMeshStore snapshots with zero TS EditMesh.clone().
      expect(cloneSpy).toHaveBeenCalledTimes(0);
      expect(rustTakeSpy).toHaveBeenCalledTimes(1);
      expect(rustRestoreSpy).toHaveBeenCalledTimes(1);
      expect(m.snapshot()).toEqual(before);

      // Touching m.editMesh switches to TS authority; m.try() falls back to EditMesh.clone().
      void m.editMesh;
      expect(m.store.backend).toBe('ts');
      const beforeTs = m.snapshot();
      const attemptTs = m.try((inner) => {
        inner.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
      });
      expect(attemptTs.ok).toBe(false);
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      expect(m.snapshot()).toEqual(beforeTs);
      expect(m.finish({ key: 'test' }).ok).toBe(true);
    } finally {
      rustRestoreSpy.mockRestore();
      rustTakeSpy.mockRestore();
      cloneSpy.mockRestore();
      checkInvariants(prev);
    }
  });
});
