import { describe, expect, it } from 'vitest';
import {
  bindSelection,
  compileEdgeDirToSelector,
  compileFaceDirToSelector,
  createPartAssemblyState,
  encodeSelectionPolicyPayload,
  joinPartAssemblyStates,
  previewSelectionCount,
  renamePartInAssembly,
  scopeLocalAffineTransform,
  validateBoundSelection,
  validateSelectorExpression,
  withPartNormalPolicy,
  withSelectionPolicy,
} from '../composable/selection';
import { withCrease } from '../crease';
import { EDGE_SEAM, EDGE_SHARP, EditMesh, setPartRole } from '../mesh';
import { scaleMatrix, translateMatrix } from '../model-attributes';
import { extractSelectorTargets, Selector, type SelectorAst, sel } from '../selectors';

function makeBox(
  center: readonly [number, number, number],
  material: string,
  partTag?: string,
): EditMesh {
  const m = new EditMesh();
  const [cx, cy, cz] = center;
  const h = 0.5;
  const coords: readonly (readonly [number, number, number])[] = [
    [cx - h, cy - h, cz - h],
    [cx + h, cy - h, cz - h],
    [cx + h, cy + h, cz - h],
    [cx - h, cy + h, cz - h],
    [cx - h, cy - h, cz + h],
    [cx + h, cy - h, cz + h],
    [cx + h, cy + h, cz + h],
    [cx - h, cy + h, cz + h],
  ];
  const v = coords.map(([x, y, z]) => m.addVertex(x, y, z));
  const mat = m.nameIndex(m.materialNames, material);
  const loops = [
    [v[4], v[5], v[6], v[7]], // +Z front
    [v[1], v[0], v[3], v[2]], // -Z back
    [v[5], v[1], v[2], v[6]], // +X right
    [v[0], v[4], v[7], v[3]], // -X left
    [v[7], v[6], v[2], v[3]], // +Y top
    [v[0], v[1], v[5], v[4]], // -Y bottom
  ];
  const ti = partTag === undefined ? -1 : m.tagIndex(partTag, true);
  for (const lp of loops) {
    const f = m.addFace(lp as number[], mat).unwrap();
    if (ti >= 0) m.addTag(f, ti);
  }
  return m;
}

describe('P1-01 composable selection, policy overrides, and local affine helpers', () => {
  it('compiles FaceDir shorthands into the unified pure SelectorAst (zero second interpreter)', () => {
    const box = makeBox([0, 0, 0], 'steel', 'part:body');
    const checks: readonly [Parameters<typeof compileFaceDirToSelector>[0], number][] = [
      ['top', 1],
      ['bottom', 1],
      ['left', 1],
      ['right', 1],
      ['front', 1],
      ['back', 1],
      ['sides', 4],
      ['vertical', 2],
      ['all', 6],
    ];
    for (const [dir, expected] of checks) {
      const compiled = compileFaceDirToSelector(dir, 15).unwrap();
      expect(compiled.isPureAst()).toBe(true);
      expect(validateSelectorExpression(compiled).ok).toBe(true);
      expect(compiled.evaluate(box)).toHaveLength(expected);
      expect(compiled.encode().ok).toBe(true);
    }

    const vertEdges = compileEdgeDirToSelector('vertical', 15, {
      sharpOnly: true,
      dihedralDeg: 90,
    }).unwrap();
    expect(vertEdges.isPureAst()).toBe(true);
    expect(vertEdges.evaluate(box)).toHaveLength(4);

    const topRim = compileEdgeDirToSelector('top', 15, {
      sharpOnly: true,
      dihedralDeg: 25,
    }).unwrap();
    expect(topRim.evaluate(box)).toHaveLength(4);

    expect(compileFaceDirToSelector('top', Number.NaN).ok).toBe(false);
    expect(compileEdgeDirToSelector('all', 15, { sharpOnly: true, dihedralDeg: 200 }).ok).toBe(
      false,
    );
  });

  it('evaluates and encodes part, role, crease, normalCone, and range cardinalities', () => {
    const box = makeBox([0, 0, 0], 'steel', 'part:left');
    const top = sel.facing('+y', 15).evaluate(box)[0] as number;
    setPartRole(box, top, 'detail');
    const edges = box.edges();
    box.eFlags[edges[0] as number] = withCrease(EDGE_SEAM, 2.5);
    box.eFlags[edges[1] as number] = withCrease(0, Infinity);

    const exprs = [
      sel.part('left').exactly(6),
      sel.role('detail').one(),
      sel.normalCone([0, 1, 0.15], 20).exactly(1),
      sel.edges.crease(0.25, 9.75).exactly(1),
      sel.edges.crease(10, Infinity).exactly(1),
      sel.edges.sharp().range(2, 2),
      sel.edges.seam().atMost(1),
    ];
    for (const expr of exprs) {
      expect(expr.isPureAst()).toBe(true);
      expect(validateSelectorExpression(expr).ok).toBe(true);
      expect(expr.encode().ok).toBe(true);
      expect(expr.resolve(box).ok).toBe(true);
    }

    const targets = extractSelectorTargets(
      sel
        .part('left')
        .and(sel.material('steel'))
        .and(sel.createdBy('extrude', 'cap'))
        .and(sel.role('detail')).ast,
    );
    expect(targets).toEqual({
      parts: ['left'],
      materials: ['steel'],
      labels: ['extrude'],
      roles: ['cap', 'detail'],
    });
  });

  it('emits structured errors for empty, over-selection, stale/foreign bindings, and invalid AST', () => {
    const box = makeBox([0, 0, 0], 'steel', 'part:alpha');

    const missing = sel.part('missing').resolve(box);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('model-selection-empty');
      expect(missing.error.detail).toMatchObject({
        availableParts: ['alpha'],
        availableMaterials: ['Default', 'steel'],
      });
    }

    const overMost = sel.all().atMost(2).resolve(box);
    expect(overMost.ok).toBe(false);
    if (!overMost.ok) expect(overMost.error.code).toBe('model-selection-cardinality');

    const overRange = sel.all().range(1, 3).resolve(box);
    expect(overRange.ok).toBe(false);
    if (!overRange.ok) expect(overRange.error.code).toBe('model-selection-cardinality');

    expect(previewSelectionCount(box, sel.part('missing').exactly(2)).unwrap().matched).toBe(0);

    // Version-bound selection rejects foreign model, wrong domain, and stale stamp after mutation.
    const binding = bindSelection(box, 1, 7, sel.facing('+y', 15).one()).unwrap();
    expect(validateBoundSelection(binding, box, 1, 7, 'face').ok).toBe(true);
    expect(validateBoundSelection(binding, box, 2, 7, 'face').ok).toBe(false);
    expect(validateBoundSelection(binding, box, 1, 7, 'edge').ok).toBe(false);
    box.setPosition(0, -10, -10, -10);
    const stale = validateBoundSelection(binding, box, 1, 7, 'face');
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('model-precondition');

    // Out-of-range manual ID check.
    const oor = { ...binding, stamp: { ...binding.stamp, shapeStamp: box.shapeStamp }, ids: [999] };
    const oorRes = validateBoundSelection(oor, box, 1, 7, 'face');
    expect(oorRes.ok).toBe(false);
    if (!oorRes.ok) expect(oorRes.error.code).toBe('model-invalid-argument');

    // Invalid ASTs: domain mismatch, zero normalCone axis, inverted crease, excessive depth, closure.
    const badDomain = new Selector('edge', 'bad', {
      op: 'and',
      domain: 'edge',
      a: sel.facing('+y', 15).ast,
      b: sel.edges.sharp().ast,
    });
    expect(validateSelectorExpression(badDomain).ok).toBe(false);
    expect(validateSelectorExpression(sel.normalCone([0, 0, 0], 15)).ok).toBe(false);
    expect(validateSelectorExpression(sel.edges.crease(5, 2)).ok).toBe(false);
    expect(validateSelectorExpression(new Selector('face', 'fn', () => [0])).ok).toBe(false);

    let deep: SelectorAst = { op: 'all', domain: 'face' };
    for (let i = 0; i < 70; i++) deep = { op: 'not', domain: 'face', src: deep };
    expect(validateSelectorExpression(new Selector('face', 'deep', deep)).ok).toBe(false);
  });

  it('tracks immutable per-part policies, rename invariance, order-swap ranges, nested scoping, and local affine', () => {
    const base = createPartAssemblyState([
      { name: 'left', faceCount: 6, vertexCount: 8, normalPolicy: { mode: { kind: 'flat' } } },
      { name: 'right', faceCount: 6, vertexCount: 8, normalPolicy: { mode: { kind: 'smooth' } } },
    ]).unwrap();

    const withPolicies = withSelectionPolicy(
      withSelectionPolicy(base, {
        id: 'left-copper',
        selector: sel.part('left').and(sel.facing('+y', 15)).one(),
        material: 'copper',
      }).unwrap(),
      {
        id: 'left-seam-crease',
        selector: sel.part('left').and(sel.facing('+y', 15)).boundary().exactly(4),
        edge: { crease: 2.5, seam: true },
      },
    ).unwrap();

    // Verify wire payload encoding for future solid_abi wiring.
    const edgePolicy = withPolicies.policies[1];
    if (!edgePolicy) throw new Error('missing edge policy');
    const payload = encodeSelectionPolicyPayload(edgePolicy).unwrap();
    expect(payload.domain).toBe('edge');
    expect(payload.fxsl.byteLength).toBeGreaterThan(8);

    // Rename preserves face/vertex ranges & ordering while retargeting policies.
    const renamed = renamePartInAssembly(withPolicies, 'left', 'housing_l').unwrap();
    expect(renamed.parts[0]?.faceRange).toEqual(base.parts[0]?.faceRange);
    expect(renamed.parts[0]?.vertexRange).toEqual(base.parts[0]?.vertexRange);
    expect(renamed.parts[0]?.name).toBe('housing_l');
    expect(renamed.policies[0]?.selector.description).toContain("part('housing_l')");
    expect(
      withPartNormalPolicy(renamed, 'right', { mode: { kind: 'weighted' }, bevelBorrowDeg: 30 }).ok,
    ).toBe(true);
    expect(
      withPartNormalPolicy(renamed, 'right', { mode: { kind: 'flat' }, splitSeams: true }).ok,
    ).toBe(false);

    // Swapping part order changes only explainable contiguous ranges.
    const swapped = createPartAssemblyState([
      { name: 'right', faceCount: 6, vertexCount: 8, normalPolicy: { mode: { kind: 'smooth' } } },
      { name: 'left', faceCount: 6, vertexCount: 8, normalPolicy: { mode: { kind: 'flat' } } },
    ]).unwrap();
    expect(swapped.parts[0]?.faceRange).toEqual([0, 6]);
    expect(swapped.parts[1]?.faceRange).toEqual([6, 12]);

    // Nested join scopes child policy strictly to child tags.
    const sibling = createPartAssemblyState([
      { name: 'other', faceCount: 6, vertexCount: 8 },
    ]).unwrap();
    const joined = joinPartAssemblyStates([withPolicies, sibling]).unwrap();
    expect(joined.parts.map((p) => p.name)).toEqual(['left', 'right', 'other']);
    expect(joined.policies[0]?.selector.ast.op).toBe('and');
    expect(joinPartAssemblyStates([withPolicies, withPolicies]).ok).toBe(false);

    // Local affine validation rejects zero scale and flags negative determinant winding flip.
    expect(scopeLocalAffineTransform(scaleMatrix([0, 1, 1])).ok).toBe(false);
    const mirror = scopeLocalAffineTransform(scaleMatrix([-1, 1, 1]), [1, 0, 0]).unwrap();
    expect(mirror.requiresWindingFlip).toBe(true);
    const move = scopeLocalAffineTransform(translateMatrix([1, 2, 3])).unwrap();
    expect(move.requiresWindingFlip).toBe(false);
    expect(EDGE_SHARP).toBe(1);
  });
});
