import { readFileSync } from 'node:fs';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  liveRustMeshCount,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';
import { describe, expect, it } from 'vitest';
import { bakeMaps } from '../bake';
import { model } from '../model';
import { arrayGeometry } from '../recipes/index';
import { sel } from '../selectors';
import { measureShutLines } from '../shut-lines';

function ensureModelingKernelWasm() {
  return (
    getModelingKernelWasm() ?? initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()))
  );
}

/** A session that built panels, then failed: its snapshot is the partial state (B11b R-1). */
function poisoned() {
  const part = model();
  part.box({ size: [0.2, 0.2, 0.2], tag: 'panel' });
  part.extrude(sel.tag('missing'), { distance: 0.1, region: 'merged' });
  return part;
}

describe('a poisoned session snapshot is a failing operand (B11b R-1)', () => {
  it('append, array, booleans and shrinkwrap fail with the cause instead of adding partial geometry', () => {
    const meshesBefore = liveRustMeshCount();
    const src = poisoned();
    let bytes: Uint8Array;
    try {
      bytes = src.snapshot();
    } finally {
      src.dispose();
    }
    const calls = [
      (m: ReturnType<typeof model>) => m.append(bytes),
      (m: ReturnType<typeof model>) =>
        arrayGeometry(m, bytes, { linear: { count: 2, offset: [1, 0, 0] } }),
      (m: ReturnType<typeof model>) => m.boolean('union', bytes),
      (m: ReturnType<typeof model>) => m.shrinkwrap(sel.all(), { onto: bytes }),
    ];
    for (const call of calls) {
      const m = model();
      try {
        m.box({ size: [1, 1, 1] });
        const faces = m.editMesh.faceCount;
        const r = call(m);
        expect(r.status).toBe('failed');
        expect(r.error?.code).toBe('model-precondition');
        expect(r.error?.detail).toMatchObject({ cause: 'model-selection-empty' });
        expect(m.editMesh.faceCount).toBe(faces);
      } finally {
        m.dispose();
      }
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });

  it('bake refuses it too; snapshots of healthy sessions still work', () => {
    const meshesBefore = liveRustMeshCount();
    const base = model();
    const bad = poisoned();
    const healthy = model();
    const m = model();
    try {
      base.box({ size: [1, 1, 1] });
      base.uv.project({ mode: 'box', scale: 1 });
      const baked = bakeMaps({
        base,
        detail: bad.snapshot(),
        maps: ['ao'],
        resolution: 16,
      } as never);
      expect(baked.ok).toBe(false);
      if (!baked.ok) expect(baked.error.code).toBe('model-precondition');
      healthy.box({ size: [0.2, 0.2, 0.2] });
      expect(m.append(healthy.snapshot()).status).toBe('ok');
    } finally {
      m.dispose();
      healthy.dispose();
      bad.dispose();
      base.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });
});

describe('a poisoned session gates its read paths (FR-D07 counter-example)', () => {
  // The README contract: the first failure poisons the session and finish() returns it.
  const failed = () => {
    const m = model();
    m.box({ size: [1, 1, 1], label: 'a' });
    m.attributes(sel.createdBy('missing'), { tag: 'x' });
    return m;
  };

  it('validate() on a poisoned session fails with session-poisoned first, nothing else run', () => {
    const meshesBefore = liveRustMeshCount();
    const m = failed();
    try {
      const report = m.validate();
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
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });

  it('auditVisibility() on a poisoned session returns the first failure', () => {
    const meshesBefore = liveRustMeshCount();
    const m = failed();
    try {
      const r = m.auditVisibility();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('model-selection-empty');
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });

  it('seamVisibility() and shutLines() on a poisoned session return the first failure', () => {
    const meshesBefore = liveRustMeshCount();
    const m = failed();
    try {
      const seam = m.seamVisibility();
      const shut = measureShutLines(m, { table: [{ id: 'D', parts: ['a', 'b'] }] });
      expect([seam.ok, shut.ok]).toEqual([false, false]);
      if (!seam.ok) expect(seam.error.code).toBe('model-selection-empty');
      if (!shut.ok) expect(shut.error.code).toBe('model-selection-empty');
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });

  it('count and bounds already return the poison (control)', () => {
    const meshesBefore = liveRustMeshCount();
    const m = failed();
    try {
      expect(m.count(sel.all())).toBe(0);
      const b = m.bounds(sel.all());
      expect(b.ok).toBe(false);
    } finally {
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });
});

describe('an assembly of poisoned parts names the step that failed first (vault round 37)', () => {
  // A part lying wholly on one side of the plane: the boundary of that side is empty.
  const wholly = () => {
    const part = model({});
    part.box({ size: [1, 1, 1], center: [5, 0.5, 0] });
    part.attributes(sel.side([0, 0, 0], [1, 0, 0]).boundary(), { seam: true });
    part.uv.unwrap({ seams: 'marked' });
    return part;
  };

  it("reports the operand's first failure through nested appends", () => {
    ensureModelingKernelWasm();
    const meshesBefore = liveRustMeshCount();
    const head = model({});
    const part = wholly();
    const out = model({});
    try {
      head.box({ size: [1, 1, 1] });
      head.append(part);
      const r = out.append(head);
      expect(r.status).toBe('failed');
      expect(r.error?.code).toBe('model-precondition');
      expect(r.error?.detail).toMatchObject({
        cause: 'model-precondition',
        origin: {
          code: 'model-selection-empty',
          expected: 'selector side([0,0,0], [1,0,0], all).boundary() matches at least one edge',
          selector: 'side([0,0,0], [1,0,0], all).boundary()',
          site: { op: 'attributes', opIndex: 1 },
        },
      });
    } finally {
      out.dispose();
      part.dispose();
      head.dispose();
    }
    expect(liveRustMeshCount()).toBe(meshesBefore);
  });
});
