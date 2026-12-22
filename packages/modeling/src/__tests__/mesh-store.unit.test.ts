import { describe, expect, it, vi } from 'vitest';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { EditMesh } from '../mesh';
import { RustEditMeshStore } from '../mesh-store-rust';
import { model } from '../model';
import { sel } from '../selectors';

describe('EditMeshStore and zero-clone production run path', () => {
  it('reflects live position edits and restores topology in the session store', ({
    onTestFinished,
  }) => {
    const m = model();
    onTestFinished(() => m.dispose());
    const store = m.store;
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
    expect(m.readSnapshot().position(v1)).toEqual([2.5, 0, 0]);

    const snap = store.takeSnapshot();
    store.removeFace(f0);
    expect(store.faceCount).toBe(0);
    store.restoreSnapshot(snap);
    expect(store.faceCount).toBe(1);
    store.releaseSnapshot(snap);
    const restored = m.readSnapshot();
    expect(restored.faceVertices(f0)).toEqual([v0, v1, v2]);
    expect(restored.position(v1)).toEqual([2.5, 0, 0]);
  });

  it('keeps single-authority Rust across m.editMesh reads and m.try() with zero EditMesh.clone()', () => {
    const prev = invariantChecksEnabled();
    checkInvariants(false);
    const cloneSpy = vi.spyOn(EditMesh.prototype, 'clone');
    const rustTakeSpy = vi.spyOn(RustEditMeshStore.prototype, 'takeSnapshot');
    const rustRestoreSpy = vi.spyOn(RustEditMeshStore.prototype, 'restoreSnapshot');
    const m = model();
    try {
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

      // Reading m.editMesh exposes a lazy mirror without demoting Model out of Rust authority.
      const faceCountBefore = m.editMesh.faceCount;
      expect(faceCountBefore).toBe(m.store.faceCount);
      expect(m.store.backend).toBe('rust');
      expect(m._liveRustStore()).toBeDefined();

      const attemptAfterRead = m.try((inner) => {
        inner.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
      });
      expect(attemptAfterRead.ok).toBe(false);
      expect(cloneSpy).toHaveBeenCalledTimes(0);
      expect(rustTakeSpy).toHaveBeenCalledTimes(2);
      expect(rustRestoreSpy).toHaveBeenCalledTimes(2);
      expect(m.store.backend).toBe('rust');
      expect(m.snapshot()).toEqual(before);

      // Subsequent Rust edits are lazily reflected on m.editMesh.
      expect(m.extrude(sel.facing('-z').one(), { distance: 0.2, region: 'merged' }).status).toBe(
        'ok',
      );
      expect(m.store.backend).toBe('rust');
      expect(m.editMesh.faceCount).toBe(faceCountBefore + 4);
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
      expect(m.finish({ key: 'test' }).ok).toBe(true);
    } finally {
      m.dispose();
      rustRestoreSpy.mockRestore();
      rustTakeSpy.mockRestore();
      cloneSpy.mockRestore();
      checkInvariants(prev);
    }
  });
});
