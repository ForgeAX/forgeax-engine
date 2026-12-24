import { expect, it } from 'vitest';
import { applyPoint, invertRigid } from '../affine';
import { exportMesh } from '../finish';
import { model } from '../model';
import { rig } from '../rig';
import { sel } from '../selectors';

it('part meshes export exactly like the whole session with the other faces removed', () => {
  const m = model();
  m.box({ size: [0.06, 0.24, 0.006], center: [0.038, 0, 0], label: 'fh-a', tag: 'fh' });
  m.cylinder({
    radiusTop: 0.006,
    radiusBottom: 0.006,
    height: 0.24,
    radialSegments: 16,
    label: 'fh-pin',
    tag: 'fh',
  });
  m.box({ size: [0.06, 0.24, 0.006], center: [-0.038, 0, 0], label: 'fh-b', tag: 'fh-b' });
  m.attributes(sel.tag('fh-b'), { tag: 'fh' });
  m.box({ size: [0.2, 0.1, 0.1], center: [0.3, 0, 0], label: 'blk', material: 'paint' });
  m.tessellate((u, v) => [u + 1, v, 0], { across: 2, along: 2, tag: 'fh-b' });
  m.tessellate((u, v) => [u + 3, v, 0], { across: 2, along: 2 });
  m.uv.project({ mode: 'box', scale: 0.1 });
  const r = rig(m, {
    joints: [
      { name: 'root', parent: null, position: [0, 0, 0] },
      {
        name: 'b',
        parent: 'root',
        position: [0, 0, 0],
        kind: 'revolute',
        axis: 'y',
        rotation: { z: 30 },
      },
    ],
  });
  r.bindRigid(sel.all(), 'root', { part: 'base' });
  r.bindRigid(sel.tag('fh-b'), 'b', { part: 'leaf' });
  const parts = r._resolve().unwrap();
  const source = m.readSnapshot();
  for (const part of parts) {
    const mat = invertRigid(r.joints[part.joint]?.rest as number[]);
    const old = source.clone();
    const keep = new Set(part.faces);
    for (const f of old.faces()) if (!keep.has(f)) old.removeFace(f);
    const a = old.compact().mesh;
    for (const v of a.vertices()) a.setPosition(v, ...applyPoint(mat, a.position(v)));
    const b = r.partMesh(source, part, mat);
    // Domain ids stay unchanged. New patches start after the highest id on this part.
    expect(b.patchCount).toBe(part.name === 'leaf' ? 1 : 2);
    const expected = exportMesh(a, {}).unwrap();
    const actual = exportMesh(b, {}).unwrap();
    expect(actual.mesh).toStrictEqual(expected.mesh);
    expect(actual.sidecar).toStrictEqual(expected.sidecar);
  }
  m.dispose();
});
