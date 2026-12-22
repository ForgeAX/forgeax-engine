import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { LodTopology } from '../lod-topology';

const cli = fileURLToPath(new URL('../../bench/scale-f1.mjs', import.meta.url));

function measure(parts: number) {
  const dir = mkdtempSync(join(tmpdir(), 'modeling-scale-'));
  try {
    const out = join(dir, 'assembly.json');
    execFileSync(process.execPath, [
      cli,
      '--fixture',
      'tiny',
      '--parts',
      String(parts),
      '--out',
      out,
    ]);
    return JSON.parse(readFileSync(out, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('scale-f1 CLI with the built modeling package', () => {
  it('measures the exported assembly and both generated LODs', () => {
    const report = measure(6);
    expect(report.parts).toBe(6);
    expect(report.faces).toBeGreaterThan(report.parts);
    expect(report.triangles).toBeGreaterThanOrEqual(report.faces);
    expect(report.gpuVertices).toBeGreaterThan(0);
    expect(report.lodTriangles).toHaveLength(3);
    expect(report.lodTriangles[0]).toBe(report.triangles);
    expect(report.lodTriangles[2]).toBeLessThan(report.triangles);
    expect(report.lodTopology).toHaveLength(3);
    expect(report.lodTopology.map((level: LodTopology) => level.nonManifoldEdges)).toEqual([
      0, 0, 0,
    ]);
    for (const phase of ['build', 'export', 'lod', 'lodTopology']) {
      expect(report.phasesMs[phase]).toBeGreaterThanOrEqual(0);
    }
    expect(report.memory.peakRssMb).toBeGreaterThan(0);
    expect(report.memory.peakHeapUsedMb).toBeGreaterThan(0);
  });

  it('scales the exported counts with the actual part count', () => {
    const small = measure(2);
    const large = measure(4);
    expect(large.triangles).toBe(small.triangles * 2);
    expect(large.faces).toBe(small.faces * 2);
    expect(large.gpuVertices).toBe(small.gpuVertices * 2);
  });
});
