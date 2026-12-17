import { describe, expect, it } from 'vitest';
import { runHzbGraph } from './render-graph-hzb-gpu';

describe('KernelRenderGraph HZB depth pyramid on Dawn GPU', () => {
  it('executes compute and portable fragment HZB lanes cleanly on odd padded view extents', async () => {
    const computeRes = await runHzbGraph({ width: 9, height: 5, supportsCompute: true });
    expect(computeRes.extent).toEqual({ width: 8, height: 4 });
    expect(computeRes.mipLevelCount).toBe(4);
    expect(computeRes.passNames).toEqual([
      'write-depth',
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-2',
      'hzb-reduce-3',
    ]);

    const fragRes = await runHzbGraph({ width: 9, height: 5, supportsCompute: false });
    expect(fragRes.extent).toEqual({ width: 8, height: 4 });
    expect(fragRes.mipLevelCount).toBe(4);
    expect(fragRes.passNames).toEqual([
      'write-depth',
      'hzb-seed',
      'hzb-reduce-1',
      'hzb-reduce-1-publish',
      'hzb-reduce-2',
      'hzb-reduce-3',
      'hzb-reduce-3-publish',
    ]);
  });
});
