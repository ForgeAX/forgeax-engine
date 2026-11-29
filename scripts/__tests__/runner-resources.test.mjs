import assert from 'node:assert/strict';
import test from 'node:test';
import { availableRunnerMemory } from '../lib/available-runner-memory.mjs';

import {
  appBuildConcurrency,
  coverageGroupConcurrency,
  coverageVitestWorkers,
  dawnOrdinaryWorkers,
  readMemoryPressureDiagnostics,
  runnerResources,
  shaderCompileWorkers,
  shaderProducerHeapSize,
  workspaceConcurrency,
} from '../lib/runner-resources.mjs';

function probe(files, hostMemoryBytes = 64 * 1024 ** 3, availableParallelism = 32) {
  return runnerResources({
    hostMemoryBytes,
    availableParallelism,
    exists: (path) => path in files,
    readFile: (path) => files[path],
  });
}

test('Dawn opt-in never expands to the visible host-wide worker count', () => {
  const host = { cpus: 96, memoryBytes: 128 * 1024 ** 3 };
  assert.equal(dawnOrdinaryWorkers({}, host), 1);
  assert.equal(dawnOrdinaryWorkers({ FORGEAX_DAWN_ORDINARY_WORKERS: '2' }, host), 2);
  assert.throws(
    () => dawnOrdinaryWorkers({ FORGEAX_DAWN_ORDINARY_WORKERS: '96' }, host),
    /exactly 1 or 2/,
  );
});

test('uses cgroup v2 CPU and memory limits for CPU containers', () => {
  const result = probe({
    '/sys/fs/cgroup/cpu.max': '400000 100000',
    '/sys/fs/cgroup/memory.max': String(8 * 1024 ** 3),
  });
  assert.deepEqual(result, { cpus: 4, memoryBytes: 8 * 1024 ** 3, containerized: true });
});

test('uses cgroup v1 CPU and memory limits for CPU containers', () => {
  const result = probe({
    '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '200000',
    '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(4 * 1024 ** 3),
  });
  assert.deepEqual(result, { cpus: 2, memoryBytes: 4 * 1024 ** 3, containerized: true });
});

test('container quota never exceeds affinity/cpuset and fractional CPUs round down', () => {
  const quota = { '/sys/fs/cgroup/cpu.max': '800000 100000' };
  assert.equal(probe(quota, 64 * 1024 ** 3, 2).cpus, 2);
  assert.equal(probe({ '/sys/fs/cgroup/cpu.max': '250000 100000' }).cpus, 2);
  assert.equal(probe({ '/sys/fs/cgroup/cpu.max': '50000 100000' }).cpus, 1);
  assert.equal(probe({ '/sys/fs/cgroup/cpu.max': 'max 100000' }, 64 * 1024 ** 3, 2).cpus, 2);
});

test('uses host resources on direct CVM runners', () => {
  const result = probe({
    '/sys/fs/cgroup/cpu.max': 'max 100000',
    '/sys/fs/cgroup/memory.max': 'max',
  });
  assert.deepEqual(result, { cpus: 32, memoryBytes: 64 * 1024 ** 3, containerized: false });
});

test('leaves one CPU free while fitting workers in the actual memory limit', () => {
  assert.equal(
    workspaceConcurrency({ cpus: 4, memoryBytes: 8_000_000_000, reserveGB: 2, workerGB: 2 }),
    2,
  );
});

test('derives a conservative coverage worker budget from CPU and memory', () => {
  assert.equal(coverageVitestWorkers({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }), 3);
  assert.equal(coverageVitestWorkers({ cpus: 8, memoryBytes: 16 * 1024 ** 3 }), 6);
  assert.equal(coverageVitestWorkers({ cpus: 32, memoryBytes: 64 * 1024 ** 3 }), 6);
});

test('derives isolated coverage group concurrency from CPU and memory', () => {
  assert.equal(coverageGroupConcurrency({ cpus: 4, memoryBytes: 8_000_000_000 }), 1);
  assert.equal(coverageGroupConcurrency({ cpus: 8, memoryBytes: 16_000_000_000 }), 2);
  assert.equal(coverageGroupConcurrency({ cpus: 16, memoryBytes: 32_000_000_000 }), 2);
  assert.equal(coverageGroupConcurrency({ cpus: 64, memoryBytes: 256 * 1024 ** 3 }), 2);
});

test('bounds native Vite builds on constrained and large runners', () => {
  assert.equal(appBuildConcurrency({ cpus: 8, memoryBytes: 16_000_000_000 }), 2);
  assert.equal(appBuildConcurrency({ cpus: 4, memoryBytes: 8_000_000_000 }), 1);
  assert.equal(appBuildConcurrency({ cpus: 32, memoryBytes: 64 * 1024 ** 3 }), 4);
  assert.equal(appBuildConcurrency({ cpus: 1, memoryBytes: 2 * 1024 ** 3 }), 1);
});

test('memory-pressure diagnostics name the largest resident processes on Linux', (t) => {
  if (process.platform !== 'linux') return t.skip('ps --sort is Linux-only');
  const diagnostics = readMemoryPressureDiagnostics();
  assert.ok(diagnostics.topRss.length > 1);
  assert.match(diagnostics.topRss[0], /RSS/);
});

test('shader production respects CPU, memory and the same sixteen-worker ceiling', () => {
  assert.equal(shaderCompileWorkers({ cpus: 64, memoryBytes: 184 * 1024 ** 3 }), 16);
  assert.equal(shaderCompileWorkers({ cpus: 64, memoryBytes: 4 * 1024 ** 3 }), 2);
  assert.equal(shaderCompileWorkers({ cpus: 64, memoryBytes: 4_000_000_000 }), 1);
  assert.equal(shaderCompileWorkers({ cpus: 4, memoryBytes: 64 * 1024 ** 3 }), 3);
  assert.equal(shaderCompileWorkers({ cpus: 1, memoryBytes: 2 * 1024 ** 3 }), 1);
  const container = { cpus: 8, memoryBytes: 16_000_000_000 };
  assert.equal(shaderCompileWorkers(container, ''), 7);
  assert.equal(shaderCompileWorkers(container, '64'), 7);
  assert.equal(shaderCompileWorkers(container, '2'), 2);
  assert.equal(shaderCompileWorkers(container, 'invalid'), 7);
});

test('shader producer heap grows with runner memory and preserves native headroom', () => {
  assert.equal(shaderProducerHeapSize({ memoryBytes: 8 * 1024 ** 3 }), 4096);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 12 * 1024 ** 3 }), 6144);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 16 * 1024 ** 3 }), 8192);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 24 * 1024 ** 3 }), 12288);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 32 * 1024 ** 3 }), 16384);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 48 * 1024 ** 3 }), 24576);
  assert.equal(shaderProducerHeapSize({ memoryBytes: 128 * 1024 ** 3 }), 24576);
});

test('parallel compiler owners share container resources and retain smaller overrides', () => {
  const container = probe({
    '/sys/fs/cgroup/cpu.max': '800000 100000',
    '/sys/fs/cgroup/memory.max': String(16 * 1024 ** 3),
  });
  assert.equal(shaderCompileWorkers(container, '7', 2), 3);
  assert.equal(shaderCompileWorkers(container, '2', 2), 2);
  assert.equal(shaderCompileWorkers(container, '7', 1), 7);
  assert.equal(shaderCompileWorkers({ ...container, memoryBytes: 6 * 1024 ** 3 }, '7', 2), 1);
});

test('live cgroup headroom discounts inactive file cache and keeps an unknown controller static', () => {
  const resources = { containerized: true, memoryBytes: 16_000_000_000 };
  for (const [root, limit, current, inactive] of [
    ['/sys/fs/cgroup', 'memory.max', 'memory.current', 'inactive_file'],
    [
      '/sys/fs/cgroup/memory',
      'memory.limit_in_bytes',
      'memory.usage_in_bytes',
      'total_inactive_file',
    ],
  ]) {
    const files = new Map([
      [`${root}/${limit}`, '16000000000'],
      [`${root}/${current}`, '14000000000'],
      [`${root}/memory.stat`, `active_file 800000000\n${inactive} 500000000\n`],
    ]);
    const read = (key) => {
      if (!files.has(key)) throw new Error('unavailable');
      return files.get(key);
    };
    assert.equal(availableRunnerMemory(resources, read), 2_500_000_000);
    files.set(`${root}/${limit}`, 'max');
    assert.equal(availableRunnerMemory(resources, read), resources.memoryBytes);
  }
});
