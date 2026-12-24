import { describe, expect, it } from 'vitest';
import { type Model, model } from '../model';
import { rig } from '../rig';
import { sel } from '../selectors';

/** A 10 cm base on the root, an arm on a revolute elbow `gap` m off the base's +x face. */
function arm(gap: number, extra?: (m: Model) => void) {
  const m = model();
  m.box({ size: [0.1, 0.1, 0.1], tag: 'base' });
  m.box({ size: [0.3, 0.05, 0.05], center: [0.05 + gap + 0.15, 0, 0], tag: 'arm' });
  extra?.(m);
  const r = rig(m, {
    joints: [
      { name: 'root', parent: null, position: [0, 0, 0] },
      { name: 'elbow', parent: 'root', position: [0.05, 0, 0], kind: 'revolute', axis: 'z' },
      { name: 'wrist', parent: 'elbow', position: [0.35, 0, 0], kind: 'revolute', axis: 'z' },
    ],
  });
  r.bindRigid(sel.tag('base'), 'root', { part: 'base' });
  r.bindRigid(sel.tag('arm'), 'elbow', { part: 'arm' });
  return { m, r };
}

describe('rig.connectivity', () => {
  it('does not treat disconnected shells in one rigid binding as attached hardware', () => {
    const m = model();
    m.box({ size: [0.1, 0.1, 0.1], tag: 'base' });
    m.box({ size: [0.04, 0.1, 0.04], center: [0, 0.1, 0], tag: 'attached' });
    m.box({ size: [0.04, 0.04, 0.04], center: [0.3, 0.1, 0], tag: 'floating' });
    const r = rig(m, {
      joints: [
        { name: 'root', parent: null, position: [0, 0, 0] },
        { name: 'child', parent: 'root', position: [0, 0.05, 0] },
      ],
    });
    r.bindRigid(sel.tag('base'), 'root', { part: 'base' });
    r.bindRigid(sel.tag('attached').or(sel.tag('floating')), 'child', { part: 'mount-child' });
    const report = r.connectivity([{}]).unwrap();
    expect(report.attached).toBe(false);
    expect(report.floating).toEqual(['mount-child']);
    const frameTag = m.editMesh.tagIndex('attached', false);
    const classified = r
      .connectivity([{}], {
        hardware: (_name, faces) => faces.some((face) => m.editMesh.hasTag(face, frameTag)),
      })
      .unwrap();
    expect(classified.poses[0]?.floating).toHaveLength(1);
    expect(
      r.connectivity([{}], { hardware: () => false }).unwrap().poses[0]?.floating,
    ).toHaveLength(2);
    m.transform(sel.tag('floating'), [1, 0, 0, -0.3, 0, 1, 0, 0, 0, 0, 1, 0]);
    expect(r.connectivity([{}]).unwrap().attached).toBe(true);
  });

  it('across a joint only hardware connects: a flush child without it floats', () => {
    const { r } = arm(0);
    const report = r.connectivity([{}]);
    if (!report.ok) throw report.error;
    expect(report.value).toMatchObject({ attached: false, roots: ['base'], floating: ['arm'] });
    expect(report.value.poses[0]).toMatchObject({ detached: [['arm']], unlinked: ['elbow'] });
    // Counting every part as hardware, the touch alone connects.
    const all = r.connectivity([{}], { hardware: () => true });
    if (!all.ok) throw all.error;
    expect(all.value).toMatchObject({ attached: true, floating: [] });
    expect(all.value.poses[0]?.unlinked).toEqual([]);
  });

  it('a gap above 0.5 mm floats, with the nearest part it may attach to', () => {
    const { r } = arm(0.01);
    const hardware = () => true;
    const report = r.connectivity([{}], { hardware });
    if (!report.ok) throw report.error;
    expect(report.value.attached).toBe(false);
    const [floating] = report.value.poses[0]?.floating ?? [];
    expect(floating).toMatchObject({ part: 'arm', joint: 'elbow', nearest: { part: 'base' } });
    expect(floating?.nearest?.distance).toBeCloseTo(0.01, 6);
    // Within the gap: 0.4 mm still touches; the gap is an option.
    const near = arm(0.0004).r.connectivity([{}], { hardware });
    expect(near.ok && near.value.attached).toBe(true);
    const loose = arm(0.01).r.connectivity([{}], { gap: 0.02, hardware });
    expect(loose.ok && loose.value.attached).toBe(true);
  });

  it('hardware bound to either side bridges the joint', () => {
    // A bracket on the elbow from the base face to the arm closes the 1 cm gap.
    const { r } = arm(0.01, (m) =>
      m.box({ size: [0.012, 0.02, 0.02], center: [0.056, 0, 0], tag: 'bracket' }),
    );
    r.bindRigid(sel.tag('bracket'), 'elbow', { part: 'mount-elbow' });
    const report = r.connectivity([{}]);
    if (!report.ok) throw report.error;
    expect(report.value.floating).toEqual([]);
  });

  it('checks every pose: a part lifted off its support floats there only', () => {
    // The slider rests on the base's top face; a prismatic joint lifts it 1 cm.
    const m = model();
    m.box({ size: [0.1, 0.1, 0.1], tag: 'base' });
    m.box({ size: [0.05, 0.02, 0.05], center: [0, 0.06, 0], tag: 'slider' });
    const r = rig(m, {
      joints: [
        { name: 'root', parent: null, position: [0, 0, 0] },
        { name: 'lift', parent: 'root', position: [0, 0.05, 0], kind: 'prismatic', axis: 'y' },
      ],
    });
    r.bindRigid(sel.tag('base'), 'root', { part: 'base' });
    r.bindRigid(sel.tag('slider'), 'lift', { part: 'slider' });
    const report = r.connectivity([{}, { lift: 0.01 }], { hardware: () => true });
    if (!report.ok) throw report.error;
    expect(report.value.poses.map((p) => p.floating.map((f) => f.part))).toEqual([[], ['slider']]);
    expect(report.value.poses[1]?.floating[0]?.nearest?.distance).toBeCloseTo(0.01, 6);
    expect(report.value.floating).toEqual(['slider']);
  });

  it('only kinematic neighbours connect: a grandchild touching the root part floats', () => {
    // The hand (wrist joint) sits on the base, far from its parent arm.
    const { r } = arm(0, (m) =>
      m.box({ size: [0.02, 0.02, 0.02], center: [0, 0.06, 0], tag: 'hand' }),
    );
    r.bindRigid(sel.tag('hand'), 'wrist', { part: 'hand' });
    const report = r.connectivity([{}], { hardware: () => true });
    if (!report.ok) throw report.error;
    expect(report.value.floating).toEqual(['hand']);
    // A part of the arm's joint that touches nothing floats too.
    const loose = arm(0, (m) =>
      m.box({ size: [0.02, 0.02, 0.02], center: [0.2, 0.3, 0], tag: 'badge' }),
    );
    loose.r.bindRigid(sel.tag('badge'), 'elbow', { part: 'badge' });
    const looseReport = loose.r.connectivity([{}], { hardware: () => true });
    expect(looseReport.ok && looseReport.value.floating).toEqual(['badge']);
  });

  it('a part enclosed by its neighbour counts as touching; bad input is rejected', () => {
    const { r } = arm(0, (m) =>
      m.box({ size: [0.02, 0.02, 0.02], center: [0.2, 0, 0], tag: 'pin' }),
    );
    r.bindRigid(sel.tag('pin'), 'elbow', { part: 'pin' });
    // The pin's box lies inside the arm: no surface within 0.5 mm, but enclosed.
    const report = r.connectivity([{}], { hardware: () => true });
    if (!report.ok) throw report.error;
    expect(report.value.floating).toEqual([]);
    expect(r.connectivity([]).ok).toBe(false);
    expect(r.connectivity([{}], { gap: -1 }).ok).toBe(false);
  });
});

describe('connectivity roots', () => {
  it('roots seed the connection; joints above them need no crossing', () => {
    // A stand joint above the structure's root carries a pedestal that touches nothing.
    const m = model();
    m.box({ size: [0.1, 0.02, 0.1], center: [0, -0.5, 0], tag: 'pedestal' });
    m.box({ size: [0.1, 0.1, 0.1], tag: 'base' });
    const r = rig(m, {
      joints: [
        { name: 'stand', parent: null, position: [0, -0.5, 0] },
        {
          name: 'body',
          parent: 'stand',
          position: [0, 0, 0],
          kind: 'prismatic',
          axis: 'y',
          limits: [0, 1],
        },
      ],
    });
    r.bindRigid(sel.tag('pedestal'), 'stand', { part: 'pedestal' });
    r.bindRigid(sel.tag('base'), 'body', { part: 'base' });
    const fromStand = r.connectivity([{}]);
    expect(fromStand.ok && fromStand.value.floating).toEqual(['base']);
    const fromBody = r.connectivity([{}], { roots: ['body'] });
    if (!fromBody.ok) throw fromBody.error;
    expect(fromBody.value).toMatchObject({ roots: ['pedestal', 'base'], floating: [] });
    expect(fromBody.value.poses[0]?.unlinked).toEqual([]);
    expect(r.connectivity([{}], { roots: ['nope'] }).ok).toBe(false);
  });
});

describe('prismatic slide travel interference check', () => {
  it('checks interference at both stroke ends and mid-stroke when a hinge is replaced by a slider', () => {
    const m = model();
    m.box({ size: [0.3, 0.06, 0.12], center: [0, 0, 0], tag: 'rail-base' });
    m.box({ size: [0.08, 0.06, 0.1], center: [-0.15, 0.07, 0], tag: 'carriage' });
    m.box({ size: [0.04, 0.06, 0.12], center: [0.0, 0.07, 0], tag: 'mid-blocker' });

    const r = rig(m, {
      joints: [
        { name: 'base', parent: null, position: [0, 0, 0] },
        {
          name: 'slide',
          parent: 'base',
          kind: 'prismatic',
          position: [-0.15, 0.07, 0],
          axis: 'x',
          limits: [0, 0.3],
        },
      ],
    });
    r.bindRigid(sel.tag('rail-base').or(sel.tag('mid-blocker')), 'base', { part: 'base' });
    r.bindRigid(sel.tag('carriage'), 'slide', { part: 'carriage' });

    const startPose = r.interference({ slide: 0 });
    const midPose = r.interference({ slide: 0.15 });
    const endPose = r.interference({ slide: 0.3 });
    expect(startPose.ok && startPose.value.pass).toBe(true);
    expect(endPose.ok && endPose.value.pass).toBe(true);
    expect(midPose.ok && midPose.value.pass).toBe(false);
    if (midPose.ok) {
      expect(midPose.value.pairs.length).toBeGreaterThan(0);
    }
    m.dispose();
  });
});
