import { describe, expect, it, vi } from 'vitest';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { EditMesh } from '../mesh';
import * as rustStoreMod from '../mesh-store-rust';
import { model } from '../model';
import { attachDrawing, extrudeDrawingContour, intersectThreeView } from '../recipes/index';
import { Selector, sel } from '../selectors';

function withoutInvariants<T>(fn: () => T): T {
  const prev = invariantChecksEnabled();
  checkInvariants(false);
  try {
    return fn();
  } finally {
    checkInvariants(prev);
  }
}

describe('Model single-authority Rust contract (lazy read-only editMesh mirror)', () => {
  it('dispose() releases Rust handles directly without touching TS mirrors', () => {
    const m = model();
    m.box({ size: [1, 1, 1], tag: 'body' });
    expect(m.store.backend).toBe('rust');
    expect('ensureTsAuthority' in m).toBe(false);
    const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
    try {
      m.dispose();
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      syncSpy.mockRestore();
    }
  });

  it('try() always snapshots and restores via RustEditMeshStore even after m.editMesh reads', () => {
    withoutInvariants(() => {
      const cloneSpy = vi.spyOn(EditMesh.prototype, 'clone');
      const takeSpy = vi.spyOn(rustStoreMod.RustEditMeshStore.prototype, 'takeSnapshot');
      const restoreSpy = vi.spyOn(rustStoreMod.RustEditMeshStore.prototype, 'restoreSnapshot');
      const releaseSpy = vi.spyOn(rustStoreMod.RustEditMeshStore.prototype, 'releaseSnapshot');
      const m = model();
      try {
        m.box({ size: [1, 1, 1], tag: 'shell', label: 'base' });
        expect(m.store.backend).toBe('rust');
        const before = m.snapshot();

        // Rollback path with newly interned tag/label/material
        const failed = m.try((inner) => {
          inner.attributes(sel.all(), { tag: 'temp-tag' });
          inner.attributes(sel.all(), { material: 'TempMat' });
          inner.extrude(sel.facing('+y'), { distance: 0.5, region: 'merged', label: 'temp-ext' });
          inner.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
        });
        expect(failed.ok).toBe(false);
        expect(cloneSpy).not.toHaveBeenCalled();
        expect(takeSpy).toHaveBeenCalledTimes(1);
        expect(restoreSpy).toHaveBeenCalledTimes(1);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
        expect(m.store.backend).toBe('rust');
        expect(m.inspect().tags).toEqual(['shell']);
        expect(m.inspect().materials).toEqual(['Default']);
        expect(m.snapshot()).toEqual(before);

        // Commit path releases snapshot cleanly and stays in Rust authority
        const committed = m.try((inner) => {
          inner.extrude(sel.facing('+y'), { distance: 0.25, region: 'merged', label: 'top' });
        });
        expect(committed.ok).toBe(true);
        expect(cloneSpy).not.toHaveBeenCalled();
        expect(takeSpy).toHaveBeenCalledTimes(2);
        expect(releaseSpy).toHaveBeenCalledTimes(2);
        expect(m.store.backend).toBe('rust');
        expect(m.inspect().faces).toBe(10);

        // Nested try() reading m.editMesh stays in Rust authority with zero EditMesh.clone()
        const beforeNested = m.snapshot();
        const nested = m.try((outer) => {
          const inner = outer.try((step) => {
            expect(step.editMesh.faceCount).toBe(10);
            expect(step.store.backend).toBe('rust');
            expect(step._liveRustStore()).toBeDefined();
            step.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
          });
          expect(inner.ok).toBe(false);
          expect(outer.store.backend).toBe('rust');
          expect(outer.editMesh.faceCount).toBe(10);
          expect(outer.snapshot()).toEqual(beforeNested);
        });
        expect(nested.ok).toBe(true);
        expect(cloneSpy).not.toHaveBeenCalled();
        expect(m.store.backend).toBe('rust');

        // Lazy mirror refreshes after subsequent Rust edits
        expect(m.extrude(sel.facing('-y').one(), { distance: 0.2, region: 'merged' }).status).toBe(
          'ok',
        );
        expect(m.editMesh.faceCount).toBe(14);
        expect(m._liveRustStore()).toBeDefined();
      } finally {
        m.dispose();
        cloneSpy.mockRestore();
        takeSpy.mockRestore();
        restoreSpy.mockRestore();
        releaseSpy.mockRestore();
      }
    });
  });

  it('runRustSelected and runRustVertices resolve pure-AST selectors without TS projection', () => {
    withoutInvariants(() => {
      const m = model();
      try {
        m.box({ size: [1, 1, 1], label: 'cube', tag: 'body' });
        const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
        const resolveSpy = vi.spyOn(rustStoreMod.RustEditMeshStore.prototype, 'resolveSelector');
        try {
          const ext = m.extrude(sel.facing('+y').one(), {
            distance: 0.5,
            region: 'merged',
            label: 'up',
          });
          expect(ext.status).toBe('ok');
          const moved = m.transform(
            sel.createdBy('up', 'top'),
            [1, 0, 0, 0, 0, 1, 0, 0.2, 0, 0, 1, 0],
          );
          expect(moved.status).toBe('ok');
          expect(syncSpy).not.toHaveBeenCalled();
          expect(resolveSpy).toHaveBeenCalledTimes(2);
          expect(m.store.backend).toBe('rust');
          expect(m.journal[1]?.selectors).toEqual([
            {
              text: 'facing(+y, 1)',
              domain: 'face',
              matched: 1,
              assert: { kind: 'exactly', count: 1 },
              provenance: ['cube/face:1'],
              signature: 'n[+y] a[cube/face]',
            },
          ]);

          // Empty selection reports availableTags/availableLabels and Y-up coordinate hint
          const m2 = model();
          try {
            m2.box({ size: [1, 1, 1], tag: 'body', label: 'box' });
            m2.delete(sel.facing('+z'));
            const fail = m2.extrude(sel.facing('+z'), { distance: 0.1, region: 'merged' });
            expect(fail.status).toBe('failed');
            expect(fail.error?.code).toBe('model-selection-empty');
            expect(fail.error?.detail?.availableTags).toEqual(['body']);
            expect(fail.error?.detail?.availableLabels).toEqual(['box']);
            expect(String(fail.error?.detail?.coordinateHint)).toMatch(/Y-up/);
            expect(m2.store.backend).toBe('rust');
          } finally {
            m2.dispose();
          }
        } finally {
          syncSpy.mockRestore();
          resolveSpy.mockRestore();
        }
      } finally {
        m.dispose();
      }
    });
  });

  it('count() keeps Rust authority for both pure-AST and custom closure selectors', () => {
    const m = model();
    try {
      m.box({ size: [1, 1, 1], tag: 'body' });
      expect(m.count(sel.facing('+y'))).toBe(1);
      const custom = new Selector('face', 'first-two', (mesh) => mesh.faces().slice(0, 2));
      expect(m.count(custom)).toBe(2);
      expect(m.store.backend).toBe('rust');
      expect(m._liveRustStore()).toBeDefined();
    } finally {
      m.dispose();
    }
  });

  it('metadata-only ops (patchLayout, featureLine, drawing, threeView error) stay on Rust authority', () => {
    withoutInvariants(() => {
      const m = model();
      try {
        m.box({ size: [1, 1, 1], tag: 'body' });
        expect(m.store.backend).toBe('rust');
        const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
        try {
          const layoutReport = m.patchLayout({
            name: 'hood',
            patches: [
              {
                id: 'main',
                role: 'primary',
                degree: [3, 3],
                net: [4, 4],
                sides: {
                  u0: { free: true },
                  u1: { free: true },
                  v0: { free: true },
                  v1: { free: true },
                },
              },
            ],
          });
          expect(layoutReport.status).toBe('ok');

          const flReport = m.featureLine({
            name: 'belt',
            curve: {
              degree: 1,
              knots: [0, 0, 1, 1],
              points: [
                [0, 0, 0],
                [1, 0, 0],
              ],
            },
          });
          expect(flReport.status).toBe('ok');

          const drawSpec = {
            name: 'side-ref',
            views: [{ id: 'side', ortho: 'right' as const }],
            items: [
              {
                id: 'profile',
                view: 'side',
                role: 'feature' as const,
                kind: 'curve' as const,
                curve: {
                  kind: 'polyline' as const,
                  points: [[0, 0] as [number, number], [1, 0] as [number, number]],
                },
                tolerance: 0.01,
              },
            ],
          };
          const drawReport = attachDrawing(m, drawSpec);
          expect(drawReport.status).toBe('ok');

          // Invalid threeView fails via runMeta without syncing to TS
          const badThree = intersectThreeView(m, drawSpec, ['profile']);
          expect(badThree.status).toBe('failed');

          expect(syncSpy).not.toHaveBeenCalled();
          expect(m.store.backend).toBe('rust');
        } finally {
          syncSpy.mockRestore();
        }
      } finally {
        m.dispose();
      }
    });
  });

  it('extrudeContour() runs directly on RustEditMeshStore with zero TS EditMesh projection', () => {
    withoutInvariants(() => {
      const m = model();
      const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
      try {
        const drawing = {
          name: 'contour-ref',
          views: [{ id: 'side', ortho: 'right' as const }],
          items: [
            {
              id: 'rect',
              view: 'side',
              role: 'silhouette' as const,
              kind: 'curve' as const,
              closed: true,
              curve: {
                kind: 'polyline' as const,
                points: [
                  [0, 0] as [number, number],
                  [2, 0] as [number, number],
                  [2, 1] as [number, number],
                  [0, 1] as [number, number],
                ],
              },
              tolerance: 0.01,
            },
          ],
        };
        const report = extrudeDrawingContour(m, drawing, 'rect', {
          depth: [-0.5, 0.5],
          label: 'prism',
        });
        expect(report.status).toBe('ok');
        expect(syncSpy).not.toHaveBeenCalled();
        expect(m.store.backend).toBe('rust');
        expect(m._liveRustStore()).toBeDefined();
        expect(m.inspect().faces).toBe(6);
      } finally {
        syncSpy.mockRestore();
        m.dispose();
      }
    });
  });

  it('validate() on a poisoned Rust-authority session reads counts directly without TS sync', () => {
    const m = model();
    try {
      m.box({ size: [2, 3, 4], tag: 'body' });
      const fail = m.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
      expect(fail.status).toBe('failed');
      expect(m.store.backend).toBe('rust');

      const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
      try {
        const report = m.validate();
        expect(syncSpy).not.toHaveBeenCalled();
        expect(m.store.backend).toBe('rust');
        expect(report.pass).toBe(false);
        expect(report.faces).toBe(6);
        expect(report.edges).toBe(12);
        expect(report.vertices).toBe(8);
        expect(report.boundaryEdges).toBe(0);
        expect(report.closed).toBe(true);
        expect(report.volume).toBeCloseTo(24, 12);
        expect(report.issues[0]?.code).toBe('session-poisoned');
      } finally {
        syncSpy.mockRestore();
      }
    } finally {
      m.dispose();
    }
  });

  it('subdivide() runs directly on RustEditMeshStore with zero TS sync', () => {
    withoutInvariants(() => {
      const m = model();
      try {
        m.box({ size: [1, 1, 1], tag: 'shell' });
        expect(m.store.backend).toBe('rust');
        const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
        try {
          const r1 = m.subdivide(undefined, { levels: 2 });
          expect(r1.status).toBe('ok');
          expect(r1.roles).toEqual({ subdivided: 96 });
          expect(m.store.backend).toBe('rust');
          expect(syncSpy).not.toHaveBeenCalled();

          const r2 = m.subdivide(sel.facing('+y', 45), { levels: 1 });
          expect(r2.status).toBe('ok');
          expect(m.store.backend).toBe('rust');
          expect(syncSpy).not.toHaveBeenCalled();
        } finally {
          syncSpy.mockRestore();
        }
      } finally {
        m.dispose();
      }
    });
  });

  it('keeps box -> edit -> uv.project -> subdivide -> meshQuality -> visibility -> validate -> toMesh -> finish 100% on Rust authority', () => {
    withoutInvariants(() => {
      const m = model();
      try {
        expect(m.box({ size: [1, 1, 1], tag: 'shell' }).status).toBe('ok');
        expect(
          m.inset(sel.facing('+y', 45), { thickness: 0.1, region: 'merged', label: 'top' }).status,
        ).toBe('ok');
        expect(
          m.extrude(sel.createdBy('top', 'inner'), { distance: 0.2, region: 'merged' }).status,
        ).toBe('ok');
        expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
        expect(m.store.backend).toBe('rust');

        const syncSpy = vi.spyOn(rustStoreMod, 'syncRustToTs');
        try {
          expect(m.subdivide(undefined, { levels: 1 }).status).toBe('ok');
          expect(m.store.backend).toBe('rust');

          const quality = m.meshQuality();
          expect(quality.ok).toBe(true);
          expect(m.store.backend).toBe('rust');

          const vis = m.auditVisibility({ views: 24 });
          expect(vis.ok).toBe(true);
          expect(m.store.backend).toBe('rust');

          const seam = m.seamVisibility({ views: 24 });
          expect(seam.ok).toBe(true);
          expect(m.store.backend).toBe('rust');

          const report = m.validate({
            shells: { expected: 1 },
            minThickness: 0.01,
            uniqueUv: false,
          });
          expect(report.pass).toBe(true);
          expect(m.store.backend).toBe('rust');

          const exported = m.toMesh({ normals: { mode: 'smooth' }, checkTopology: true });
          expect(exported.ok).toBe(true);
          if (exported.ok) {
            expect(exported.value.report.triangles).toBeGreaterThan(0);
            expect(exported.value.report.topology?.freeEdges).toBe(0);
          }
          expect(m.store.backend).toBe('rust');

          const finished = m.finish({ key: 'rust-box' });
          expect(finished.ok).toBe(true);
          expect(m.store.backend).toBe('rust');

          expect(syncSpy).not.toHaveBeenCalled();
        } finally {
          syncSpy.mockRestore();
        }
      } finally {
        m.dispose();
      }
    });
  });
});
