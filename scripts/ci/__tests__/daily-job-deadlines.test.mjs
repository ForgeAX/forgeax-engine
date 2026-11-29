import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

test('daily jobs depend on existing producers and declare a bounded execution window', () => {
  for (const file of ['ci.yml', 'sdk-pr-preflight.yml', 'webgpu-compatibility.yml']) {
    const workflow = parse(readFileSync(`.github/workflows/${file}`, 'utf8'));
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const label = `${file}:${id}`;
      for (const dependency of [job.needs ?? []].flat()) {
        assert.ok(
          Object.hasOwn(workflow.jobs, dependency),
          `${label} needs missing job ${dependency}`,
        );
      }
      if (!job.steps) continue;
      assert.ok(Object.hasOwn(job, 'timeout-minutes'), `${label} inherits the six-hour default`);
      const minutes = job['timeout-minutes'];
      if (typeof minutes === 'number') {
        assert.ok(Number.isInteger(minutes) && minutes > 0 && minutes < 360, label);
      } else assert.match(minutes, /^\$\{\{.+\}\}$/, label);
    }
  }
});
