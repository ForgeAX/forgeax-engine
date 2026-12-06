import { describe, expect, it } from 'vitest';
import { extrude } from '../build';
import { quadrangulate } from '../quad';
import type { P2 } from '../vec';

/** Corner sine floor of a quad admitted in dominant mode; quads must stay above it. */
const QUAD_FLOOR = 1e-6;

function circle(r: number, n: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    out.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  return out;
}

/** Extruded annular disc: outer radius 1 (16 sides) and concentric hole radius 0.3 (8 sides). */
function annulus() {
  const r = extrude({ profile: circle(1, 16), holes: [circle(0.3, 8)], depth: 0.4 });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

describe('quad-dominant trimmed quadrangulation', () => {
  it('keeps every quad above the floor and stays watertight at the rings', () => {
    const r = quadrangulate(annulus(), { size: 0.3, trimmed: 'quad-dominant' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { report, faceQuality } = r.value;
    expect(report.quads).toBeGreaterThan(0);
    expect(report.openEdges).toBe(0);
    expect(report.nonManifoldEdges).toBe(0);
    expect(report.scaledJacobian.min).toBeGreaterThan(QUAD_FLOOR);
    expect(faceQuality.length).toBeGreaterThan(0);
    for (const fq of faceQuality) {
      expect(fq.foldedPairs).toBe(0);
      expect(fq.quads).toBeGreaterThan(0);
    }
  });

  it('default strict mode is untouched: no triangles are emitted', () => {
    const r = quadrangulate(annulus(), { size: 0.3 });
    if (!r.ok) return;
    expect(r.value.report.triangles).toBe(0);
    expect(r.value.report.openEdges).toBe(0);
    expect(r.value.report.nonManifoldEdges).toBe(0);
  });
});
