import assert from 'node:assert/strict';
import { existsSync, globSync } from 'node:fs';
import { test } from 'node:test';
import modelingDeferred from '../core-coverage-modeling-deferred.json' with { type: 'json' };
import {
  coreDeferredCoverageFiles,
  coreValidationFiles,
  dailyModelingStressFiles,
} from '../core-validation.mjs';
import deferred from '../core-validation-deferred.json' with { type: 'json' };
import { browserFileWeight, browserTestFiles } from '../run-split-vitest-browser.mjs';

const core = { FORGEAX_CI_CORE_VALIDATION: '1' };

test('core-validation-deferred entries exist, stay unique, preserve RHI, and keep retained owners active', () => {
  const files = [...deferred.map(({ file }) => file), 'new-owner.browser.test.ts'];
  assert.deepEqual(coreValidationFiles(files, {}), files);
  assert.deepEqual(coreValidationFiles(files, { FORGEAX_CI_CORE_VALIDATION: '0' }), files);
  assert.deepEqual(coreValidationFiles(files, core), ['new-owner.browser.test.ts']);
  assert.equal(new Set(deferred.map(({ file }) => file)).size, deferred.length);

  const coverageExcluded = new Set(coreDeferredCoverageFiles(core));
  for (const row of deferred) {
    assert.ok(existsSync(row.file), `Deferred file does not exist: ${row.file}`);
    assert.ok(row.reason.length > 30, `Reason too short for: ${row.file}`);
    assert.ok(
      !row.file.startsWith('packages/rhi-'),
      `RHI tests must never be deferred: ${row.file}`,
    );
    if (row.retained) {
      const retainedList = Array.isArray(row.retained) ? row.retained : [row.retained];
      for (const retained of retainedList) {
        assert.ok(existsSync(retained), `Retained owner missing for ${row.file}: ${retained}`);
        assert.deepEqual(
          coreValidationFiles([retained], core),
          [retained],
          `Retained owner is also deferred for ${row.file}: ${retained}`,
        );
        assert.ok(
          !coverageExcluded.has(retained),
          `Retained unit/integration owner is excluded in core coverage for ${row.file}: ${retained}`,
        );
      }
    }
  }
});

test('no Dawn and Browser twin stem pair has both files deferred simultaneously', () => {
  const deferredSet = new Set(deferred.map(({ file }) => file));
  const dawnFiles = globSync(['packages/**/*.dawn.test.ts', 'apps/**/*.dawn.test.ts']).map((f) =>
    f.replaceAll('\\', '/'),
  );
  const browserSet = new Set(
    globSync(['packages/**/*.browser.test.ts', 'apps/**/*.browser.test.ts']).map((f) =>
      f.replaceAll('\\', '/'),
    ),
  );
  for (const dawnFile of dawnFiles) {
    const stem = dawnFile.slice(0, -'.dawn.test.ts'.length);
    const browserFile = `${stem}.browser.test.ts`;
    if (browserSet.has(browserFile)) {
      assert.ok(
        !(deferredSet.has(dawnFile) && deferredSet.has(browserFile)),
        `Both Dawn and Browser twins are deferred: ${dawnFile} and ${browserFile}`,
      );
    }
  }
});

test('unit and integration suites retain near-lossless PR coverage outside reviewed DevKit multi-minute E2Es', () => {
  const nonGpuDeferred = deferred
    .map(({ file }) => file)
    .filter((file) => !/\.(?:browser|dawn)\.test\.ts$/.test(file));
  assert.deepEqual(nonGpuDeferred.sort(), [
    'packages/devkit/src/__tests__/live-dev-look.e2e.test.ts',
    'packages/devkit/src/__tests__/new-project-workers.e2e.test.ts',
    'packages/devkit/src/__tests__/project-play.e2e.test.ts',
  ]);
  const coverageExcluded = new Set(coreDeferredCoverageFiles(core));
  for (const file of [
    ...dailyModelingStressFiles,
    ...modelingDeferred.map(({ retained }) => retained),
  ]) {
    assert.ok(!coverageExcluded.has(file), `Modeling core witness unexpectedly excluded: ${file}`);
  }
});

test('Browser core profile retains ~75-85% of measured work while deduplicating Dawn rendering twins', () => {
  const files = browserTestFiles();
  const selected = coreValidationFiles(files, core);
  const weight = (values) => values.reduce((sum, file) => sum + browserFileWeight(file), 0);
  const ratio = weight(selected) / weight(files);
  assert.ok(ratio >= 0.75 && ratio <= 0.9, `Unexpected Browser weight ratio: ${ratio}`);
  for (const suffix of ['render', 'output', 'shadow-directional']) {
    assert.ok(
      selected.includes(`packages/three/src/__tests__/${suffix}.browser.test.ts`),
      `Missing Three browser owner: ${suffix}`,
    );
  }
});
