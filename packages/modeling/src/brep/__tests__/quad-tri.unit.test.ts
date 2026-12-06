import { describe, expect, it } from 'vitest';
import { buildBracket } from '../../../examples/planar-boolean/bracket';
import { quadrangulate } from '../quad';

describe('planar triangles as three quad patches', () => {
  it('meshes the bracket gusset and pocket stages with no leftover triangle', () => {
    for (const name of ['gusset', 'pocket'] as const) {
      const stage = buildBracket().find((s) => s.name === name);
      if (stage === undefined) throw new Error(name);
      const r = quadrangulate(stage.shape, {
        size: 0.8,
        trimmed: 'quad-dominant',
        isoQuadric: true,
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error.detail));
      expect(r.value.report.triangles).toBe(0);
      expect(r.value.report.scaledJacobian.min).toBeGreaterThan(0.3);
    }
  });
});
