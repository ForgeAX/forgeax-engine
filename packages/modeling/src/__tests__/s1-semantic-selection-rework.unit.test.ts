import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { type FaceSelector, model, sel } from '../edit/index';
import { regen } from '../recipes/index';

function beamBoundsX(mesh: MeshAsset): readonly [number, number, number] {
  const beamIdx = mesh.materialSlots.findIndex((s) => s.slotName === 'beam');
  if (beamIdx < 0) throw new Error('missing beam material slot');
  const pos = mesh.attributes.position as Float32Array;
  const indices = mesh.indices as Uint32Array;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const sm of mesh.submeshes) {
    if (sm.materialSlot !== beamIdx) continue;
    for (let k = sm.indexOffset; k < sm.indexOffset + sm.indexCount; k++) {
      const vi = indices[k] as number;
      const x = pos[vi * 3] as number;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
  }
  return [minX, maxX, 0.5 * (minX + maxX)];
}

function buildLampPair(
  hatchWidth: number,
  target: FaceSelector,
  options: {
    readonly reverseOrder?: boolean;
    readonly withLabels?: boolean;
    readonly lensTag?: string | null;
    readonly hatchTag?: string | null;
  } = {},
) {
  const m = model();
  const addLens = () =>
    m.box({
      size: [1, 0.8, 0.25],
      center: [-1, 0, 0],
      ...(options.lensTag === null ? {} : { tag: options.lensTag ?? 'lens' }),
      ...(options.withLabels ? { label: 'optic' } : {}),
    });
  const addHatch = () =>
    m.box({
      size: [hatchWidth, 0.8, 0.25],
      center: [1, 0, 0],
      ...(options.hatchTag === null ? {} : { tag: options.hatchTag ?? 'hatch' }),
      ...(options.withLabels ? { label: 'door' } : {}),
    });

  if (options.reverseOrder) {
    addHatch();
    addLens();
  } else {
    addLens();
    addHatch();
  }

  const assignRep = m.attributes(target, { material: 'beam' });
  m.uv.project({ mode: 'box', scale: 0.25 });
  const exported = m.toMesh({ normals: { mode: 'flat' } });
  return { model: m, assignRep, exported };
}

describe('S1 1.3 semantic face selection & locatable localized failure diagnostics', () => {
  const front = sel.facing('+z');

  it('reproduces silent drift on front.largest().one() across widths 0.8 -> 1.2 -> 0.8 and regen provenance catch when labeled', () => {
    const widths = [0.8, 1.2, 0.8] as const;
    const centers: number[] = [];
    for (const w of widths) {
      const run = buildLampPair(w, front.largest().one());
      expect(run.assignRep.status).toBe('ok');
      const [, , cx] = beamBoundsX(run.exported.unwrap().mesh);
      centers.push(cx);
      run.model.dispose();
    }
    // Silent left -> right -> left drift when hatch grows wider than lens!
    expect(centers[0]).toBeCloseTo(-1, 5);
    expect(centers[1]).toBeCloseTo(1, 5);
    expect(centers[2]).toBeCloseTo(-1, 5);

    // With optic/door labels, regen comparison catches selector-provenance drift at width 1.2
    const created: ReturnType<typeof model>[] = [];
    const report = regen(
      (w: number) => {
        const built = buildLampPair(w, front.largest().one(), { withLabels: true });
        created.push(built.model);
        return built.model;
      },
      [0.8, 1.2, 0.8],
    ).unwrap();
    for (const m of created) m.dispose();
    expect(report.findings.some((f) => f.reason === 'selector-provenance')).toBe(true);
  });

  it('locks beam strictly to left lens [-1.5, -0.5] across 0.8 -> 1.2 -> 0.8 and reversed construction order with front.and(sel.tag("lens")).one()', () => {
    const semanticTarget = front.and(sel.tag('lens')).one();
    for (const reverseOrder of [false, true]) {
      for (const w of [0.8, 1.2, 0.8]) {
        const run = buildLampPair(w, semanticTarget, { reverseOrder });
        expect(run.assignRep.status).toBe('ok');
        const mesh = run.exported.unwrap().mesh;
        expect(mesh.indices?.length).toBe(24 * 3);
        const [minX, maxX, cx] = beamBoundsX(mesh);
        expect(minX).toBeCloseTo(-1.5, 5);
        expect(maxX).toBeCloseTo(-0.5, 5);
        expect(cx).toBeCloseTo(-1.0, 5);
        run.model.dispose();
      }
    }
  });

  it('reports locatable failure details (opIndex: 2, target tags, args, expectedCardinality, measured candidates) on missing tag, duplicate tag, and front.one()', () => {
    const semanticTarget = front.and(sel.tag('lens')).one();

    // 1. Missing 'lens' tag -> model-selection-empty at opIndex 2
    const missing = buildLampPair(1.2, semanticTarget, { lensTag: null });
    expect(missing.assignRep.status).toBe('failed');
    expect(missing.assignRep.error?.code).toBe('model-selection-empty');
    expect(missing.assignRep.error?.detail).toMatchObject({
      site: { op: 'attributes', opIndex: 2 },
      domain: 'face',
      expectedCardinality: { kind: 'exactly', count: 1 },
      matched: 0,
      target: { tags: ['lens'] },
      availableTags: ['hatch'],
      args: { changes: { material: 'beam' } },
    });
    expect(missing.exported.ok).toBe(false);
    missing.model.dispose();

    // 2. Duplicate 'lens' tag on both parts -> model-selection-cardinality (matched: 2) at opIndex 2 with measured candidate bounds
    const duplicate = buildLampPair(1.2, semanticTarget, { lensTag: 'lens', hatchTag: 'lens' });
    expect(duplicate.assignRep.status).toBe('failed');
    expect(duplicate.assignRep.error?.code).toBe('model-selection-cardinality');
    expect(duplicate.assignRep.error?.detail).toMatchObject({
      site: { op: 'attributes', opIndex: 2 },
      domain: 'face',
      expectedCardinality: { kind: 'exactly', count: 1 },
      matched: 2,
      target: { tags: ['lens'] },
      args: { changes: { material: 'beam' } },
    });
    const candidates = (
      duplicate.assignRep.error?.detail as { candidates: { center: number[]; tags: string[] }[] }
    ).candidates;
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => Math.round(c.center[0] as number)).sort((a, b) => a - b)).toEqual([
      -1, 1,
    ]);
    duplicate.model.dispose();

    // 3. Unqualified front.one() fails across all 3 runs at opIndex 2
    for (const w of [0.8, 1.2, 0.8]) {
      const unqualified = buildLampPair(w, front.one());
      expect(unqualified.assignRep.status).toBe('failed');
      expect(unqualified.assignRep.error?.code).toBe('model-selection-cardinality');
      expect(unqualified.assignRep.error?.detail).toMatchObject({
        site: { op: 'attributes', opIndex: 2 },
        matched: 2,
      });
      unqualified.model.dispose();
    }
  });

  it('refuses empty localized selections (even with atLeast(0)) and never silently expands to all faces', () => {
    const m1 = model();
    m1.box({ size: [1, 1, 1], tag: 'body', material: 'steel' });
    const rep1 = m1.attributes(sel.tag('nonexistent').atLeast(0), { material: 'beam' });
    expect(rep1.status).toBe('failed');
    expect(rep1.error?.code).toBe('model-selection-empty');
    expect(rep1.error?.detail).toMatchObject({
      reason: 'empty-local-selection',
      site: { op: 'attributes', opIndex: 1 },
    });
    m1.dispose();

    const m2 = model();
    m2.box({ size: [1, 1, 1], tag: 'body' });
    const rep2 = m2.uv.project({
      mode: 'box',
      scale: 1,
      faces: sel.tag('nonexistent').atLeast(0),
    });
    expect(rep2.status).toBe('failed');
    expect(rep2.error?.code).toBe('model-selection-empty');
    expect(m2.store.channelViews('uv0')).toBeUndefined();
    m2.dispose();
  });
});
