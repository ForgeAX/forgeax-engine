import { describe, expect, it } from 'vitest';
import { gpuDrivenGeometryEligible } from '../gpu-driven/batch-topology';
import type { RowContent } from '../scene/row-contents';

function row(patch: Partial<RowContent> = {}): RowContent {
  return { localAabb: [0, 0, 0, 1, 1, 1], ...patch } as RowContent;
}

describe('gpuDrivenGeometryEligible', () => {
  it('admits an opaque rigid mesh onto the GPU-driven lane', () => {
    expect(gpuDrivenGeometryEligible(row())).toBe(true);
  });

  it('keeps a cloth or flesh vertex buffer on the direct lane', () => {
    expect(
      gpuDrivenGeometryEligible(
        row({ gpuVertexSource: { feature: 'cloth-surface', resource: 'cloth-world-1' } }),
      ),
    ).toBe(false);
  });

  it('still rejects an empty instance batch and a mesh with no bounds', () => {
    expect(gpuDrivenGeometryEligible(row({ instances: { instanceCount: 0 } as never }))).toBe(
      false,
    );
    expect(gpuDrivenGeometryEligible(row({ localAabb: undefined }))).toBe(false);
  });
});
