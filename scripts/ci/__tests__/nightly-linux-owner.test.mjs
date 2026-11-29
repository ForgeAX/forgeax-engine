import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { nightlyDawnSmokeFiles, nightlyDawnSmokeLanes } from '../dawn-gate-roster.mjs';
import { dawnExecutionGroups, dawnGroupEnvironment } from '../run-dawn-gate.mjs';

const nightly = parse(readFileSync('.github/workflows/nightly.yml', 'utf8'));
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

test('Nightly runs the same-commit full Linux CI instead of serial unsharded coverage', () => {
  const owner = nightly.jobs['linux-ci'];
  assert.equal(owner?.uses, './.github/workflows/ci.yml');
  assert.deepEqual(owner.with, { nightly_full_profile: true });
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  assert.deepEqual(owner.secrets, { GHA: '${{ secrets.GHA }}' });
  // GitHub refuses to start a caller that grants less than any called job asks.
  const rank = { none: 0, read: 1, write: 2 };
  const granted = owner.permissions ?? {};
  for (const [id, job] of Object.entries(ci.jobs)) {
    for (const [scope, level] of Object.entries(job.permissions ?? {})) {
      assert.ok(
        (rank[granted[scope]] ?? 0) >= rank[level],
        `Nightly grants ${scope}: ${level} for CI job ${id}`,
      );
    }
  }
  assert.equal(ci.on.workflow_call.secrets.GHA.required, true);
  assert.equal(ci.on.workflow_call.inputs.comparison_base.default, '');
  assert.equal(ci.on.workflow_call.inputs.run_m4_live_evidence.default, false);
  assert.equal(ci.on.workflow_call.inputs.nightly_full_profile.default, false);
  assert.match(ci.jobs['post-merge-gate'].if, /github.event_name == 'push'/);
  assert.notEqual(nightly.concurrency.group, ci.concurrency.group);
  assert.deepEqual(ci.jobs['coverage-pnpm-shard'].strategy.matrix.shard, [0, 1, 2, 3]);
  assert.ok(ci.jobs['coverage-pnpm'].needs.includes('coverage-pnpm-shard'));
  assert.match(ci.jobs['vitest-dawn'].strategy.matrix.shard, /core-build.outputs.dawn_shards/);
  const nativePlan = ci.jobs['core-build'].steps.find(({ id }) => id === 'native-validation');
  assert.match(nativePlan.env.FORGEAX_NATIVE_FULL_SCOPE, /inputs.nightly_full_profile/);
  assert.equal(ci.jobs['vitest-dawn'].strategy['max-parallel'], 4);
  for (const id of ['primary-pnpm', 'vitest-browser', 'smoke-fleet', 'portability-bun']) {
    assert.ok(ci.jobs[id], `Linux ${id} acceptance remains owned by CI`);
  }
});

test('Nightly retains full Dawn frames and browser-owned unit workloads', () => {
  const dawn = ci.jobs['vitest-dawn'].steps.find((step) =>
    step.run?.includes('node scripts/ci/run-dawn-gate.mjs --shard'),
  );
  const coverage = ci.jobs['coverage-pnpm-shard'].steps.find((step) =>
    step.run?.includes('node scripts/ci/run-split-vitest-coverage.mjs'),
  );
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  const profile = "${{ inputs.nightly_full_profile && '0' || '1' }}";
  assert.equal(dawn.env.FORGEAX_DAWN_LIGHTWEIGHT, profile);
  assert.equal(coverage.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT, profile);
});

test('Nightly retains both hosted native probes and the Metal boundary', () => {
  const hosted = nightly.jobs['smoke-browser-dawn'];
  assert.deepEqual(
    hosted.strategy.matrix.include.map((entry) => entry.name),
    ['macos-latest', 'windows-latest'],
  );
  assert.deepEqual(
    hosted.strategy.matrix.include.map((entry) => entry.timeout),
    [25, 90],
  );
  assert.ok(hosted.strategy['max-parallel'] <= 4);
  const probe = hosted.steps.find(
    (step) => step.name === 'Vitest Dawn platform probe (hosted macOS/Windows)',
  );
  assert.match(probe.run, /--passWithNoTests=false --no-file-parallelism --maxWorkers=1/);
  assert.equal((probe.run.match(/\.dawn\.test\.ts/g) ?? []).length, 4);
  // The native owner's World parity tests read inputs prepared on this host.
  const metalSteps = nightly.jobs['native-ray-query-metal-build'].steps;
  const prepared = metalSteps.findIndex((step) =>
    step.run?.includes('prepare-world-parity-fixtures.mjs'),
  );
  const codec = metalSteps.findIndex(
    (step) => step.uses === './.github/actions/prepare-codec-wasm',
  );
  const verify = metalSteps.findIndex((step) => step.name === 'Verify Metal native owner');
  assert.ok(codec >= 0 && codec < prepared && prepared < verify);
  for (const name of [
    'FORGEAX_NATIVE_WORLD_PARITY_INPUTS',
    'FORGEAX_NATIVE_WORLD_PARITY_PAYLOAD',
  ]) {
    assert.ok(metalSteps[prepared].env?.[name], `${name} names this run's owned path`);
    assert.ok(metalSteps[prepared].run.includes(`${name}=$${name}`), `${name} reaches the tests`);
  }
  assert.equal(nightly.jobs['native-ray-query-metal-build']['runs-on'], 'macos-15');
  assert.equal(nightly.jobs['native-ray-query-metal-build']['timeout-minutes'], 30);
});

test('Nightly issue closure requires Linux, both hosted probes and Metal to pass', () => {
  const success = nightly.jobs['notify-success'];
  assert.deepEqual(success.needs, [
    'linux-ci',
    'smoke-browser-dawn',
    'native-ray-query-metal-build',
  ]);
  for (const id of success.needs) {
    assert.ok(success.if.includes(`needs.${id}.result == 'success'`));
  }
  assert.match(success.if, /github.ref == 'refs\/heads\/main'/);
});

test('Nightly reports timeout cancellation as well as failure', () => {
  const failure = nightly.jobs['notify-failure'];
  assert.deepEqual(failure.needs, nightly.jobs['notify-success'].needs);
  assert.match(failure.if, /always\(\)/);
  assert.match(failure.if, /contains\(needs\.\*\.result, 'failure'\)/);
  assert.match(failure.if, /contains\(needs\.\*\.result, 'cancelled'\)/);
});

test('nightly Dawn covers original GI cases once across the existing native and smoke jobs', () => {
  const full = { FORGEAX_CI_CORE_VALIDATION: '0', FORGEAX_DAWN_LIGHTWEIGHT: '0' };
  const split = { ...full, FORGEAX_DAWN_SPLIT_SMOKE: '1' };
  const fleet = ci.jobs['smoke-fleet'];
  assert.deepEqual(fleet.strategy.matrix.group, [0, 1, 2, 3]);
  const step = fleet.steps.find((item) => item.run?.includes('run-nightly-dawn-smoke.mjs'));
  assert.ok(step.if.includes('inputs.nightly_full_profile'));
  assert.equal(step['timeout-minutes'], 40);
  assert.ok(ci.jobs['vitest-dawn-required'].needs.includes('smoke-fleet'));
  assert.ok(
    ci.jobs['vitest-dawn-required'].steps[0].run.includes('test "$SMOKE_RESULT" = success'),
  );

  const radianceFile = 'packages/runtime/src/__tests__/renderer-radiance-cache.dawn.test.ts';
  for (const env of [full, split]) {
    const gi2 = dawnExecutionGroups(undefined, '2/4', env).find(({ id }) => id === 'gi-2');
    assert.ok(gi2.files.includes(radianceFile));
  }
  assert.deepEqual(
    nightlyDawnSmokeLanes.flatMap((groups, lane) =>
      groups.filter(({ id }) => id === 'moving-occluder-screen').map(() => lane),
    ),
    [0],
  );
  const assigned = nightlyDawnSmokeLanes.flat();
  const partitioned = assigned.filter((group) => group.partition);
  const room = partitioned.filter(({ id }) => id.startsWith('rooms-'));
  const directional = partitioned.filter(({ id }) => id.startsWith('directional-'));
  assert.equal(directional.length, 4);
  for (const mode of ['field', 'screen'])
    for (const shape of ['sphere', 'ellipsoid'])
      assert.equal(
        directional.filter(({ partition }) =>
          new RegExp(partition.pattern).test(`transformed ${shape} ${mode}`),
        ).length,
        1,
      );
  assert.equal(new Set(directional.flatMap(({ files }) => files)).size, 1);
  const cavity = partitioned.filter(({ id }) => id.startsWith('cavity-'));
  assert.equal(cavity.length, 2);
  for (const mode of ['field', 'screen'])
    assert.equal(
      cavity.filter(({ partition }) => new RegExp(partition.pattern).test(mode)).length,
      1,
    );
  assert.equal(new Set(cavity.flatMap(({ files }) => files)).size, 1);
  for (const [mode, lane] of [
    ['field', 0],
    ['screen', 3],
  ]) {
    const owners = nightlyDawnSmokeLanes[lane].filter((group) => group.id === `concave-${mode}`);
    assert.equal(owners.length, 1);
    const [group] = owners;
    assert.ok(group.files[0].endsWith('/renderer-gi-concave.dawn.test.ts'));
    assert.ok(new RegExp(group.partition.pattern).test(`one concave mesh ${mode}`));
    assert.equal(group.lockedGraphics, true);
    const env = dawnGroupEnvironment(group, full, 1);
    assert.equal(env.LP_NUM_THREADS, '8');
    assert.equal(env.GALLIVM_PERF, 'nopt');
  }
  const moving = partitioned.filter(({ id }) => id.startsWith('moving-occluder-'));
  assert.equal(moving.length, 2);
  for (const mode of ['field', 'screen']) {
    const owners = moving.filter(({ partition }) =>
      new RegExp(partition.pattern).test(`open and closed transitions ${mode}`),
    );
    assert.equal(owners.length, 1);
    assert.ok(owners[0].files[0].endsWith('/renderer-gi-moving-occluder.dawn.test.ts'));
  }
  assert.equal(
    partitioned.length,
    room.length + directional.length + cavity.length + moving.length + 2,
  );
  for (const mode of ['field', 'screen'])
    for (const orientation of ['axis', 'yaw-roll'])
      assert.equal(
        room.filter(({ partition }) =>
          new RegExp(partition.pattern).test([mode, orientation].join('/')),
        ).length,
        1,
      );
  assert.equal(room.length, 4);
  const screenAxis = room.find((group) => group.id === 'rooms-screen/axis');
  assert.equal(screenAxis.lockedGraphics, true);
  const screenEnvironment = dawnGroupEnvironment(screenAxis, { ...full, LP_NUM_THREADS: '4' }, 1);
  assert.equal(screenEnvironment.GALLIVM_PERF, 'nopt');
  assert.equal(screenEnvironment.LP_NUM_THREADS, '8');
  const rotatedField = room.find((group) => group.id === 'rooms-field/yaw-roll');
  assert.equal(rotatedField.lockedGraphics, true);
  const fieldEnvironment = dawnGroupEnvironment(rotatedField, { ...full, GALLIVM_PERF: 'nopt' }, 1);
  assert.equal(fieldEnvironment.GALLIVM_PERF, '');
  assert.equal(fieldEnvironment.LP_NUM_THREADS, '8');
  assert.equal(new Set(room.flatMap(({ files }) => files)).size, 1);
  const whole = assigned.filter((group) => !group.partition).flatMap(({ files }) => files);
  assert.equal(new Set(whole).size, whole.length);
  const moved = nightlyDawnSmokeFiles(split);
  assert.equal(moved.length, whole.length + 5);
  assert.deepEqual(nightlyDawnSmokeFiles(full), []);
  for (const [id, originalLane, nightlyLane] of [
    ['gi-4', 3, 4],
    ['gi-6', 2, 4],
    ['three-surface-expression', 2, 4],
    ['screen-probe', 3, 1],
  ]) {
    for (const [env, lane] of [
      [split, nightlyLane],
      [full, originalLane],
    ]) {
      const owners = [1, 2, 3, 4].filter((index) =>
        dawnExecutionGroups(undefined, `${index}/4`, env).some((group) => group.id === id),
      );
      assert.deepEqual(owners, [lane]);
    }
  }
  const selected = (env) =>
    dawnExecutionGroups(undefined, undefined, env).flatMap(({ files }) => files);
  assert.deepEqual(
    selected(split),
    selected(full).filter((file) => !moved.includes(file)),
  );
  assert.throws(
    () => nightlyDawnSmokeFiles({ ...split, FORGEAX_CI_CORE_VALIDATION: '1' }),
    /full workload/,
  );
});
