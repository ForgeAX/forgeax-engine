import { expect, it } from 'vitest';
import {
  bakeClothSurface,
  bakeFlesh,
  createDeformationEvaluator,
  createMeshBuilder,
  interleavedMesh,
} from '../index';

function clothFixture() {
  const cols = 4;
  const rows = 2;
  const rest: number[] = [];
  const triangles: number[] = [];
  for (let r = 0; r <= rows; r++)
    for (let c = 0; c <= cols; c++) {
      rest.push(c / cols, (r / rows) * 0.5, 0);
      if (c < cols && r < rows) {
        const a = r * (cols + 1) + c;
        triangles.push(a, a + 1, a + cols + 2, a, a + cols + 2, a + cols + 1);
      }
    }
  const count = rest.length / 3;
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.from(rest),
      normal: Float32Array.from({ length: count * 3 }, (_, i) => (i % 3 === 2 ? 1 : 0)),
      uv: Float32Array.from({ length: count * 2 }, (_, i) => (i % 2 ? 0.25 : 0.5)),
      tangent: Float32Array.from({ length: count * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      ),
    },
    indices: Uint16Array.from(triangles),
  })
    .build()
    .unwrap();
  const asset = bakeClothSurface('display', mesh, rest, triangles).unwrap();
  return { asset, mesh, rest };
}

function fleshFixture() {
  const rest = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.of(0.25, 0.25, 0.25, 1, 0, 0, 0, 1, 0),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.of(0, 1, 2),
  })
    .build()
    .unwrap();
  return { asset: bakeFlesh('display', mesh, rest, [0, 1, 2, 3]).unwrap(), mesh, rest };
}

// Rotate +90 degrees about Z, then translate.
const move = (p: readonly number[]) =>
  p.flatMap((_, i) => (i % 3 ? [] : [-(p[i + 1] ?? 0) + 2, (p[i] ?? 0) - 1, (p[i + 2] ?? 0) + 3]));

for (const [name, fixture] of [
  ['cloth', clothFixture],
  ['flesh', fleshFixture],
] as const)
  it(`${name}: rest pose reproduces the display mesh and a rigid motion carries the frame`, () => {
    const { asset, mesh, rest } = fixture();
    const display = interleavedMesh(mesh).vertices;
    const evaluator = createDeformationEvaluator(asset, display);
    if (!evaluator) throw new Error('evaluator');
    expect(evaluator.vertexCount).toBe(display.length / 12);
    for (let i = 0; i < display.length; i++)
      expect(evaluator.vertices[i]).toBeCloseTo(display[i] ?? 0, 5);

    const retained = evaluator.vertices;
    expect(evaluator.evaluate(move(rest))).toBe(true);
    expect(evaluator.vertices).toBe(retained);
    for (let v = 0; v < display.length; v += 12) {
      // position: rotated and translated
      expect(retained[v]).toBeCloseTo(-(display[v + 1] ?? 0) + 2, 5);
      expect(retained[v + 1]).toBeCloseTo((display[v] ?? 0) - 1, 5);
      expect(retained[v + 2]).toBeCloseTo((display[v + 2] ?? 0) + 3, 5);
      // normal and tangent: rotated only
      expect(retained[v + 3]).toBeCloseTo(-(display[v + 4] ?? 0), 5);
      expect(retained[v + 4]).toBeCloseTo(display[v + 3] ?? 0, 5);
      expect(retained[v + 5]).toBeCloseTo(display[v + 5] ?? 0, 5);
      expect(retained[v + 8]).toBeCloseTo(-(display[v + 9] ?? 0), 5);
      expect(retained[v + 9]).toBeCloseTo(display[v + 8] ?? 0, 5);
      // uv and handedness are untouched
      expect(retained[v + 6]).toBe(display[v + 6]);
      expect(retained[v + 7]).toBe(display[v + 7]);
      expect(retained[v + 11]).toBe(display[v + 11]);
    }
    const xs = Array.from({ length: display.length / 12 }, (_, i) => retained[i * 12] ?? 0);
    expect(evaluator.bounds[0]).toBeCloseTo(Math.min(...xs), 6);
    expect(evaluator.bounds[3]).toBeCloseTo(Math.max(...xs), 6);
  });

it('rejects incomplete and non-finite poses without changing the retained vertices', () => {
  const { asset, mesh, rest } = clothFixture();
  const evaluator = createDeformationEvaluator(asset, interleavedMesh(mesh).vertices);
  if (!evaluator) throw new Error('evaluator');
  const before = Float32Array.from(evaluator.vertices);
  expect(evaluator.evaluate(rest.slice(3))).toBe(false);
  expect(evaluator.evaluate(rest.map((v, i) => (i === 4 ? Number.NaN : v)))).toBe(false);
  expect(evaluator.vertices).toEqual(before);
  expect(createDeformationEvaluator(asset, new Float32Array(12))).toBeUndefined();
});

it('bends cloth normals with the surface', () => {
  const { asset, mesh, rest } = clothFixture();
  const evaluator = createDeformationEvaluator(asset, interleavedMesh(mesh).vertices);
  if (!evaluator) throw new Error('evaluator');
  // Fold the free side (x > 0.5) back along +z.
  const folded = rest.map((v, i) => (i % 3 === 2 ? Math.max(0, (rest[i - 2] ?? 0) - 0.5) : v));
  expect(evaluator.evaluate(folded)).toBe(true);
  const flatNormalX = evaluator.vertices[3] ?? 0; // vertex 0, x = 0
  const foldedNormalX = evaluator.vertices[4 * 12 + 3] ?? 0; // vertex 4, x = 1
  expect(Math.abs(flatNormalX)).toBeLessThan(1e-6);
  expect(foldedNormalX).toBeLessThan(-0.5);
});
