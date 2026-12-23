import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { DawnSequencer } from '../../../config/vitest-dawn-sequencer.ts';
import { DAWN_GATE_GROUPS, DAWN_GATE_SHARDS } from '../dawn-gate-roster.mjs';
import { selectDawnShard, validateDawnGateRoster } from '../run-dawn-gate.mjs';
import {
  assignBrowserGroupsToShards,
  browserExecutionFiles,
  browserGroupRequiresExclusiveRunner,
  browserGroupRunOrder,
  browserGroupWeight,
  ciBrowserShardTailSeconds,
  planBrowserGroups,
} from '../run-split-vitest-browser.mjs';
import { coverageGroups, isExclusiveUnitGroup } from '../run-split-vitest-coverage.mjs';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const ciWorkflow = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8'));

test('vitest-browser configures 8 balanced shards and isolates heavy equivalence groups', () => {
  const job = ciWorkflow.jobs['vitest-browser-shard'];
  assert.deepEqual(job.strategy.matrix.shard, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(ciBrowserShardTailSeconds.length, 8);
  const runStep = job.steps.find((step) => step.name === 'Vitest browser project (shard)');
  assert.ok(runStep?.run.includes('--shard-count=8'));

  const previous = process.env.FORGEAX_CI_CORE_VALIDATION;
  process.env.FORGEAX_CI_CORE_VALIDATION = '1';
  try {
    const files = browserExecutionFiles();
    const groups = planBrowserGroups(files, 5);
    const equivalenceFile = 'packages/app/src/__tests__/execution-mode-equivalence.browser.test.ts';
    const equivalenceGroups = groups.filter((group) => group.includes(equivalenceFile));
    assert.equal(equivalenceGroups.length, 1);
    assert.deepEqual(equivalenceGroups[0], [equivalenceFile]);
    assert.equal(browserGroupRequiresExclusiveRunner(equivalenceGroups[0]), true);
    assert.ok(browserGroupWeight(equivalenceGroups[0]) >= 140);

    const oversizedMultiFileGroups = groups.filter(
      (group) => group.length > 1 && browserGroupWeight(group) > 130,
    );
    assert.deepEqual(oversizedMultiFileGroups, []);

    const assignment = assignBrowserGroupsToShards(groups, 8, 'balanced', {
      concurrency: 2,
      tailSeconds: ciBrowserShardTailSeconds,
    });
    const laneTotals = Array.from({ length: 8 }, (_, shard) => {
      const lanes = [0, 0];
      const shardIndexes = groups
        .map((_, index) => index)
        .filter((index) => assignment[index] === shard);
      const order =
        browserGroupRunOrder(groups, shardIndexes, 2) ?? shardIndexes.map((_, pos) => pos);
      for (const pos of order) {
        const group = groups[shardIndexes[pos]];
        const weight = browserGroupWeight(group);
        if (browserGroupRequiresExclusiveRunner(group)) {
          const finish = Math.max(lanes[0], lanes[1]) + weight;
          lanes[0] = finish;
          lanes[1] = finish;
        } else if (lanes[0] <= lanes[1]) {
          lanes[0] += weight;
        } else {
          lanes[1] += weight;
        }
      }
      return Math.max(lanes[0], lanes[1]) + (ciBrowserShardTailSeconds[shard] ?? 0);
    });
    const spread = Math.max(...laneTotals) - Math.min(...laneTotals);
    assert.ok(spread <= 150, `expected 8-shard browser spread <= 150s, got ${spread}s`);
    assert.ok(Math.max(...laneTotals) <= 1250, `expected max browser reservation <= 1250s`);
  } finally {
    if (previous === undefined) delete process.env.FORGEAX_CI_CORE_VALIDATION;
    else process.env.FORGEAX_CI_CORE_VALIDATION = previous;
  }
});

test('vitest-dawn configures 6 valid shards and separates heavy native owners', () => {
  validateDawnGateRoster(root);
  assert.equal(DAWN_GATE_SHARDS.length, 6);
  assert.equal(DAWN_GATE_SHARDS.flat().length, DAWN_GATE_GROUPS.length);

  const s6cShard = DAWN_GATE_SHARDS.findIndex((shard) => shard.includes('s6c-capture'));
  const modelingShard = DAWN_GATE_SHARDS.findIndex((shard) => shard.includes('modeling-show'));
  assert.notEqual(s6cShard, -1);
  assert.notEqual(modelingShard, -1);
  assert.notEqual(s6cShard, modelingShard);

  const job = ciWorkflow.jobs['vitest-dawn'];
  assert.match(job.name, /^vitest-dawn-.*-of-6$/);
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4, 5, 6]);
  const graphicsStep = job.steps.find((step) => step.id === 'dawn-graphics');
  assert.match(graphicsStep?.with?.['native-shard'] ?? '', /\/6$/);
  const runStep = job.steps.find((step) => step.name === 'Vitest dawn project (real GPU)');
  assert.match(runStep?.run ?? '', /--shard "\$\{\{\s*matrix\.shard\s*\}\}\/6"/);

  for (let index = 1; index <= 6; index += 1) {
    const groups = selectDawnShard(`${index}/6`, { FORGEAX_CI_CORE_VALIDATION: '1' });
    assert.ok(groups.some((group) => group.id === `ordinary-${index}`));
  }

  const sequencer = new DawnSequencer({ workspaceConfig: {} });
  assert.ok(typeof sequencer.shard === 'function');
});

test('shared-inputs-browser, view-integration, smoke-fleet, and unit-tests isolate long-pole steps', () => {
  const sharedInputs = ciWorkflow.jobs['shared-inputs-browser-lane'];
  assert.ok(sharedInputs.strategy.matrix.lane.includes('["devkit","devkit-runtime","preview"]'));
  const runtimePackStep = sharedInputs.steps.find(
    (step) => step.name === 'Runtime Pack Worker dev/build JS/TS browser gate (runtime)',
  );
  const deformablesStep = sharedInputs.steps.find(
    (step) => step.name === 'Cloth and flesh pose browser verification',
  );
  assert.equal(
    runtimePackStep?.if,
    "matrix.lane == 'devkit-runtime' || matrix.lane == 'core-probes'",
  );
  assert.equal(
    deformablesStep?.if,
    "matrix.lane == 'core-probes' || matrix.lane == 'devkit-runtime'",
  );

  const viewShards = ciWorkflow.jobs['view-integration-shards'];
  assert.ok(viewShards.strategy.matrix.shard.includes('[0,1,2,3,4,5]'));
  const scrubStep = viewShards.steps.find((step) =>
    step.name?.includes('Scrub stale global/system git auth header'),
  );
  assert.ok(scrubStep);
  const pairedStep = viewShards.steps.find(
    (step) => step.name === 'Verify paired candidate and resource-preview roster',
  );
  const playStep = viewShards.steps.find(
    (step) => step.name === 'DevKit project play browser journeys (uninstrumented)',
  );
  assert.equal(pairedStep?.if, 'matrix.shard != 5');
  assert.equal(playStep?.if, 'matrix.shard == 5');

  const smokeFleet = ciWorkflow.jobs['smoke-fleet'];
  const supplemental = smokeFleet.steps.find(
    (step) => step.name === 'Core supplemental smokes (m7 recovery, taa browser falsifier)',
  );
  assert.equal(supplemental?.if, 'matrix.group == 2');

  const rigFile = 'packages/animation/src/__tests__/rig-allocation.integration.test.ts';
  for (const isolateFiles of [true, false]) {
    const unitGroups = coverageGroups(['@forgeax/engine-animation'], 8, { isolateFiles });
    const rigGroups = unitGroups.filter((group) => group.files?.includes(rigFile));
    assert.equal(rigGroups.length, 1);
    assert.deepEqual(rigGroups[0].files, [rigFile]);
    assert.equal(isExclusiveUnitGroup(rigGroups[0]), true);
  }
});
