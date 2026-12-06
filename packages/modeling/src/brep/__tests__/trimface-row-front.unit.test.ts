import { describe, expect, it } from 'vitest';
import { extrude } from '../build';
import { quadrangulate } from '../quad';
import type { P2 } from '../vec';

function square(x0: number, y0: number, size: number): P2[] {
  return [
    [x0, y0],
    [x0 + size, y0],
    [x0 + size, y0 + size],
    [x0, y0 + size],
  ];
}

function holedSquare(holeX: number, holeY: number, holeSize: number) {
  const r = extrude({
    profile: square(0, 0, 1),
    holes: [square(holeX, holeY, holeSize)],
    depth: 0.2,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

describe('boundary-row front (planar trims)', () => {
  it('places a row on every loop of a square with a centred hole', () => {
    const r = quadrangulate(holedSquare(0.4, 0.4, 0.2), {
      size: 0.1,
      trimmed: 'blossom-row',
      fallback: 'split-3',
    });
    expect(r.ok, r.ok ? '' : JSON.stringify(r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.report.openEdges).toBe(0);
    expect(r.value.report.nonManifoldEdges).toBe(0);
    expect(r.value.faceQuality.length).toBe(2);
    for (const fq of r.value.faceQuality) {
      expect(fq.rowSkipped).toBe(0);
      expect(fq.rowQuads).toBeGreaterThan(0);
    }
  });

  it('skips a loop whose web to the outer boundary is narrower than two rows', () => {
    const r = quadrangulate(holedSquare(0.02, 0.4, 0.2), {
      size: 0.1,
      trimmed: 'blossom-row',
      fallback: 'split-3',
    });
    expect(r.ok, r.ok ? '' : JSON.stringify(r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.report.openEdges).toBe(0);
    expect(r.value.report.nonManifoldEdges).toBe(0);
    expect(r.value.faceQuality.length).toBe(2);
    for (const fq of r.value.faceQuality) {
      expect(fq.rowSkipped).toBeGreaterThan(0);
    }
  });
});
