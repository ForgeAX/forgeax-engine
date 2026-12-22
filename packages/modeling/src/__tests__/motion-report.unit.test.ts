import { describe, expect, it } from 'vitest';
import * as modeling from '../index';
import { model } from '../model';
import { type PosePath, rig } from '../rig';
import { sel } from '../selectors';

describe('Rig.motionReport and retired API boundary (D28, D29, D30, D32)', () => {
  it('computes a motionReport on a plain PosePath without choreography', () => {
    const m = model();
    m.box({ size: [0.4, 0.1, 0.1], center: [0, 0, 0], label: 'base', tag: 'base' });
    m.box({ size: [0.4, 0.1, 0.1], center: [0.25, 0.2, 0], label: 'arm', tag: 'arm' });
    const r = rig(m, {
      joints: [
        { name: 'root', parent: null, position: [0, 0, 0] },
        {
          name: 'hinge',
          parent: 'root',
          position: [0.05, 0.2, 0],
          kind: 'revolute',
          axis: 'z',
          limits: [0, 90],
        },
      ],
    });
    r.bindRigid(sel.tag('base'), 'root', { part: 'base' });
    r.bindRigid(sel.tag('arm'), 'hinge', { part: 'arm' });

    const path: PosePath = {
      keys: [
        { u: 0, pose: { hinge: 0 } },
        { u: 1, pose: { hinge: 90 } },
      ],
      interpolation: 'smooth',
    };
    const report = r.motionReport(path, {
      duration: 2,
      fps: 12,
      groups: { arm: ['hinge'] },
    });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.value.concurrency).toBe(1);
    expect(report.value.frames).toBe(24);
    expect(report.value.groups.arm?.length).toBeGreaterThan(0);
    expect('issues' in report.value).toBe(false);
  });

  it('omits retired D28/D29/D30/D32 exports from the public package entry', () => {
    const publicExports = modeling as Record<string, unknown>;
    for (const retired of [
      'recipes',
      'drawingDxf',
      'drawingSvg',
      'drawingRaster',
      'drawingPng',
      'choreograph',
      'sheet',
    ]) {
      expect(publicExports[retired]).toBeUndefined();
    }
    expect(
      'choreograph' in
        rig(model(), { joints: [{ name: 'root', parent: null, position: [0, 0, 0] }] }),
    ).toBe(false);
    expect('sheet' in model()).toBe(false);
    expect('brep' in model()).toBe(false);
    expect('fromShape' in model()).toBe(false);
  });
});
