import { describe, expect, it } from 'vitest';
import { model } from '../model';
import { encodeSelectorAst, Selector, sel } from '../selectors';

describe('SelectorAst pure-data representation and FXSL binary codec', () => {
  it('matches encoded FXSL in Rust to the expression evaluated on a snapshot', ({
    onTestFinished,
  }) => {
    const m = model();
    onTestFinished(() => m.dispose());
    m.box({ size: [1, 2, 3], tag: 'shell', label: 'visor', material: 'steel' });
    const snapshot = m.readSnapshot();
    const mesh = m._liveRustMesh();
    if (!mesh) throw new Error('missing Rust mesh');
    const expressions = [
      sel.all(),
      sel.tag('shell'),
      sel.createdBy('visor'),
      sel.createdBy('visor', 'inner'),
      sel.material('steel'),
      sel.mirrored(),
      sel.facing('+z', 15),
      sel.extreme('-y'),
      sel.inBox([-1, -1, -1], [1, 1, 1], { by: 'centroid' }),
      sel.side([0, 0, 0], [0, 1, 0], { by: 'any' }),
      sel.near([0, 1, 0], 2),
      sel.thin(0.05),
      sel.all().largest().one(),
      sel.all().smallest().atLeast(1),
      sel.tag('shell').grow(2).shrink(1),
      sel.facing('+y').connected('smooth'),
      sel.facing('+y').toEdges('touching').and(sel.edges.dihedral('>', 40)),
      sel.facing('+y').boundary().loop().ring().toFaces(),
      sel.facing('+y').toVerts('contained'),
      sel.edges.all().minus(sel.edges.sharp()).or(sel.edges.seam()).not(),
      sel.edges.meshBoundary(),
      sel.edges.parallel('x', 5),
      sel.edges.perpendicular('z', 2),
      sel.edges.concave().exactly(4),
    ];

    for (const expr of expressions) {
      expect(expr.isPureAst()).toBe(true);
      const ids = mesh.evalFxsl(expr.encode().unwrap(), false).unwrap();
      expect(Array.from(ids), expr.description).toEqual(expr.evaluate(snapshot));
    }

    // The same byte stream also carries cardinality when the caller requests it.
    for (const expr of [sel.all().exactly(6), sel.all().atLeast(6)]) {
      expect(mesh.evalFxsl(expr.encode().unwrap()).unwrap()).toHaveLength(6);
    }
    for (const expr of [sel.all().exactly(5), sel.all().atLeast(7), sel.tag('missing')]) {
      expect(mesh.evalFxsl(expr.encode().unwrap()).ok).toBe(false);
    }
  });

  it('resolves tagged boundaries and sharp edges after an inset', ({ onTestFinished }) => {
    const m = model();
    onTestFinished(() => m.dispose());
    m.box({ size: [1, 2, 3], tag: 'shell' });
    m.inset(sel.tag('shell').and(sel.facing('+z', 10)).largest().one(), {
      thickness: 0.1,
      region: 'merged',
      label: 'visor',
    });
    m.attributes(sel.edges.dihedral('>', 40), { sharp: true });

    const composite = sel
      .tag('shell')
      .minus(sel.createdBy('visor', 'inner'))
      .boundary()
      .or(sel.edges.sharp().and(sel.edges.parallel('y', 5)));

    const bytes = composite.encode().unwrap();
    expect(bytes.byteLength).toBeLessThan(128);
    const ids = m._liveRustMesh()?.evalFxsl(bytes).unwrap();
    if (!ids) throw new Error('missing Rust mesh');
    expect(ids.length).toBeGreaterThan(0);
    expect(Array.from(ids)).toEqual(composite.evaluate(m.readSnapshot()));
  });

  it('rejects closures at encode time and corrupt FXSL at the kernel boundary', ({
    onTestFinished,
  }) => {
    const custom = new Selector('face', 'custom', () => [0]);
    expect(custom.isPureAst()).toBe(false);
    const encoded = custom.encode();
    expect(encoded.ok).toBe(false);
    if (!encoded.ok) expect(encoded.error.code).toBe('model-invalid-argument');

    const m = model();
    onTestFinished(() => m.dispose());
    m.box({ size: [1, 1, 1], tag: 'abc' });
    const mesh = m._liveRustMesh();
    if (!mesh) throw new Error('missing Rust mesh');
    const valid = encodeSelectorAst({ op: 'tag', name: 'abc' }).unwrap();
    const badMagic = valid.slice();
    badMagic[0] = 0;
    for (const bytes of [badMagic, valid.subarray(0, 8)]) {
      expect(mesh.evalFxsl(bytes, false).ok).toBe(false);
    }
    expect(mesh.evalFxsl(valid).unwrap()).toHaveLength(6);
  });
});
