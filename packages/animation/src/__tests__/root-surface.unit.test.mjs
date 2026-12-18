// @perf-budget-skip: intentional published public-root cold-import contract gate.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// Use a fresh native consumer process: Vite transformation time is not SDK cold-start time.
// The five-second test deadline is retained; the child has a tighter four-second bound.
describe('retired animation DSLs and reflection writers are absent from the public root', () => {
  it('omits AnimationGraph, defineAnimationStates, and property-binding exports from public root', async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const root = await import("@forgeax/engine-animation"); console.log(JSON.stringify(["defineAnimationGraph","evaluateAnimationGraph","registerEvaluateAnimationGraph","defineAnimationStates","bindObjectProperty","bindComponentProperty","animationGraphContribution"].filter((k) => Object.hasOwn(root, k))));',
      ],
      { cwd: new URL('../../', import.meta.url), timeout: 4000 },
    );
    expect(JSON.parse(stdout)).toEqual([]);
  });
});
