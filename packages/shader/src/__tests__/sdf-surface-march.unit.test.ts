import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  SDF_SURFACE_INTERSECTION_WGSL,
  SDF_SURFACE_LOCAL_RAY_WGSL,
} from '../sdf-surface-intersection-wgsl';
import { SDF_SURFACE_MARCH_FOUNDATION_WGSL } from '../sdf-surface-march-wgsl';
import { SDF_SURFACE_TRACE_WGSL } from '../sdf-surface-trace-wgsl';

function requireMarchFoundation(source: string) {
  if (/\bfn\s+sdfSurface(?:Triangle|LeafTriangle|TraceRow|Accept)\s*\(/.test(source)) {
    throw new Error('Exact triangle traversal must stay out of the march foundation');
  }
  for (const name of ['sdfIntervalRaw', 'sdfSurfaceLocalRay', 'sdfSurfaceRootPrefix']) {
    expect(source.match(new RegExp(`\\bfn\\s+${name}\\s*\\(`, 'g')), name).toHaveLength(1);
  }
}

it('composes the march foundation without an exact triangle CFG', () => {
  requireMarchFoundation(SDF_SURFACE_MARCH_FOUNDATION_WGSL);
});

// Lock the exact interval kernels, affine ray evaluation and near-first traversal.
it('retains the current exact query and trace composition', () => {
  const entries = {
    SDF_SURFACE_INTERSECTION_WGSL,
    SDF_SURFACE_LOCAL_RAY_WGSL,
    SDF_SURFACE_TRACE_WGSL,
  };
  const expected = {
    SDF_SURFACE_INTERSECTION_WGSL:
      '579b81a65cd774c7705f19a7aaa24052849407b19520d1a2cd2d8e2a70c95a14',
    SDF_SURFACE_LOCAL_RAY_WGSL: 'ec26e92b23881509d884a6cf9cc81355d247415cf4f7aa89530a6a89e007789e',
    SDF_SURFACE_TRACE_WGSL: 'd06671af6978c31206be6d3ec8dde371a10ebf7a0bc917d8e1ddce9523029f26',
  };
  const actual = Object.fromEntries(
    Object.entries(entries).map(([name, source]) => [
      name,
      createHash('sha256').update(source).digest('hex'),
    ]),
  );
  expect(actual).toEqual(expected);
});

it('rejects exact code appended to the actual foundation even when unreachable', () => {
  const wrong = SDF_SURFACE_MARCH_FOUNDATION_WGSL + SDF_SURFACE_INTERSECTION_WGSL;
  expect(() => requireMarchFoundation(wrong)).toThrow('Exact triangle traversal');
  expect(wrong).not.toBe(SDF_SURFACE_MARCH_FOUNDATION_WGSL);
});

it('exposes only preparation and one empty-prefix sample, without producing a surface hit', () => {
  expect(SDF_SURFACE_MARCH_FOUNDATION_WGSL).not.toMatch(
    /\bstruct\s+(Hit|SdfHit|SdfSurfaceTrace|SdfSurfaceIntersection)\b/,
  );
  expect(SDF_SURFACE_MARCH_FOUNDATION_WGSL).not.toMatch(/@binding|@group|var<storage/);
  expect(SDF_SURFACE_MARCH_FOUNDATION_WGSL).toContain('packet.prefixEligible!=1u');
  expect(SDF_SURFACE_MARCH_FOUNDATION_WGSL).toContain('ray.valid!=1u');
  expect(SDF_SURFACE_MARCH_FOUNDATION_WGSL).toContain('sdfInstanceWord(row,35u)!=0x40000000u');
});
