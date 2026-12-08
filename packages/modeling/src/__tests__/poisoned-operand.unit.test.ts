import { readFileSync } from 'node:fs';
import { initModelingKernelWasmSync, modelingKernelWasmUrl } from '@forgeax/modeling-kernel';
import { describe, expect, it } from 'vitest';
import { bakeMaps } from '../bake';
import { model } from '../model';
import { sel } from '../selectors';

/** A session that built panels, then failed: its snapshot is the partial state (B11b R-1). */
function poisoned() {
  const part = model();
  part.box({ size: [0.2, 0.2, 0.2], tag: 'panel' });
  part.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
  return part;
}

describe('a poisoned session snapshot is a failing operand (B11b R-1)', () => {
  it('append, array, booleans and shrinkwrap fail with the cause instead of adding partial geometry', () => {
    const bytes = poisoned().snapshot();
    const calls = [
      (m: ReturnType<typeof model>) => m.append(bytes),
      (m: ReturnType<typeof model>) => m.array(bytes, { linear: { count: 2, offset: [1, 0, 0] } }),
      (m: ReturnType<typeof model>) => m.union(bytes),
      (m: ReturnType<typeof model>) => m.shrinkwrap(sel.all(), { onto: bytes }),
    ];
    for (const call of calls) {
      const m = model();
      m.box({ size: [1, 1, 1] });
      const faces = m.editMesh.faceCount;
      const r = call(m);
      expect(r.status).toBe('failed');
      expect(r.error?.code).toBe('model-precondition');
      expect(r.error?.detail).toMatchObject({ cause: 'model-selection-empty' });
      expect(m.editMesh.faceCount).toBe(faces);
    }
  });

  it('bake refuses it too; snapshots of healthy sessions still work', () => {
    const base = model();
    base.box({ size: [1, 1, 1] });
    base.uv.project({ mode: 'box', scale: 1 });
    const baked = bakeMaps({
      base,
      detail: poisoned().snapshot(),
      maps: ['ao'],
      resolution: 16,
    } as never);
    expect(baked.ok).toBe(false);
    if (!baked.ok) expect(baked.error.code).toBe('model-precondition');
    const healthy = model();
    healthy.box({ size: [0.2, 0.2, 0.2] });
    const m = model();
    expect(m.append(healthy.snapshot()).status).toBe('ok');
  });
});

describe('a poisoned session gates its read paths (FR-D07 counter-example)', () => {
  // The README contract: the first failure poisons the session and finish() returns it.
  const failed = () => {
    const m = model();
    m.box({ size: [1, 1, 1], label: 'a' });
    m.tag(sel.createdBy('missing'), 'x');
    return m;
  };

  it('validate() on a poisoned session fails with session-poisoned first, nothing else run', () => {
    const report = failed().validate();
    expect(report.pass).toBe(false);
    expect(report.issues[0]).toMatchObject({
      code: 'session-poisoned',
      severity: 'error',
      detail: { cause: 'model-selection-empty', opIndex: 1 },
    });
    expect(report.issues).toHaveLength(1);
    const leftOut = report.coverage.unchecked.filter((u) => u.reason === 'session-poisoned');
    expect(leftOut.length).toBeGreaterThan(0);
    expect(report.coverage.checked).toEqual([]);
  });

  it('auditVisibility() on a poisoned session returns the first failure', () => {
    const r = failed().auditVisibility();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('model-selection-empty');
  });

  it('seamVisibility() and shutLines() on a poisoned session return the first failure', () => {
    const m = failed();
    const seam = m.seamVisibility();
    const shut = m.shutLines({ table: [] });
    expect([seam.ok, shut.ok]).toEqual([false, false]);
    if (!seam.ok) expect(seam.error.code).toBe('model-selection-empty');
    if (!shut.ok) expect(shut.error.code).toBe('model-selection-empty');
  });

  it('count and bounds already return the poison (control)', () => {
    const m = failed();
    expect(m.count(sel.all())).toBe(0);
    const b = m.bounds(sel.all());
    expect(b.ok).toBe(false);
  });
});

describe('an assembly of poisoned parts names the step that failed first (vault round 37)', () => {
  // A part lying wholly on one side of the plane: the boundary of that side is empty.
  const wholly = (backend: 'ts' | 'rust') => {
    const part = model({ backend });
    part.box({ size: [1, 1, 1], center: [5, 0.5, 0] });
    part.markSeam(sel.side([0, 0, 0], [1, 0, 0]).boundary());
    part.uv.unwrap({ seams: 'marked' });
    return part;
  };

  for (const backend of ['ts', 'rust'] as const) {
    it(`reports the operand's first failure through nested appends (${backend})`, () => {
      if (backend === 'rust') initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
      const head = model({ backend });
      head.box({ size: [1, 1, 1] });
      head.append(wholly(backend));
      const out = model({ backend });
      const r = out.append(head);
      expect(r.status).toBe('failed');
      expect(r.error?.code).toBe('model-precondition');
      expect(r.error?.detail).toMatchObject({
        cause: 'model-precondition',
        origin: {
          code: 'model-selection-empty',
          expected: 'selector side([0,0,0], [1,0,0], all).boundary() matches at least one edge',
          selector: 'side([0,0,0], [1,0,0], all).boundary()',
          site: { op: 'markSeam', opIndex: 1 },
        },
      });
    });
  }
});
