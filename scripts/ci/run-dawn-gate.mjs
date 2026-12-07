#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dawnOrdinaryWorkers } from '../lib/runner-resources.mjs';
import { coreValidationFiles } from './core-validation.mjs';
import { reportDawnEnvironment } from './dawn-environment-diagnostics.mjs';
import {
  DAWN_GATE_GROUPS,
  DAWN_GATE_SHARDS,
  DAWN_VITEST_CONFIG,
  dawnAuthoringCapturesOutsideCi,
  dawnGateGroupPriority,
  dawnGateShards,
  dawnMatrixOwnsGroup,
  dawnNativeConcurrency,
  dawnNativeExecutionOrder,
  dawnProfileGroup,
  nightlyDawnSmokeFiles,
} from './dawn-gate-roster.mjs';
import { graphicsEnvironment, verifyBundle } from './local-graphics.mjs';
import { isRetryableOutput, runBrowserCommand } from './run-browser-gate-with-retry.mjs';
import { DAWN_TEST_PARTITIONS, runDawnPartitions } from './run-dawn-partitions.mjs';
import { runDirectLightDawn } from './run-direct-light-dawn.mjs';

export { dawnNativeConcurrency, dawnNativeExecutionOrder } from './dawn-gate-roster.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const VITEST = resolve(ROOT, 'node_modules/vitest/vitest.mjs');

export function validateDawnGateRoster(root = ROOT) {
  const ids = DAWN_GATE_SHARDS.flat();
  if (
    ids.length !== DAWN_GATE_GROUPS.length ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !DAWN_GATE_GROUPS.some((group) => group.id === id))
  )
    throw new Error('each Dawn group must belong to exactly one configured lane');
  const owners = new Map();
  for (const group of DAWN_GATE_GROUPS) {
    if (group.vitestShard === undefined && group.files.length === 0) {
      throw new Error(`Dawn group ${group.id} is empty`);
    }
    for (const file of group.files) {
      if (!existsSync(resolve(root, file))) throw new Error(`missing Dawn file: ${file}`);
      if (owners.has(file)) {
        throw new Error(`Dawn file ${file} belongs to both ${owners.get(file)} and ${group.id}`);
      }
      owners.set(file, group.id);
    }
  }
  return owners;
}

export function dawnVitestArgs(group, { ordinaryWorkers = 1 } = {}) {
  if (ordinaryWorkers !== 1 && ordinaryWorkers !== 2) {
    throw new Error('Dawn ordinary workers must be exactly 1 or 2');
  }
  const parallel =
    group.vitestShard !== undefined && ordinaryWorkers === 2 && !group.serialOrdinary;
  return [
    VITEST,
    'run',
    '--config',
    DAWN_VITEST_CONFIG,
    '--project=dawn',
    group.vitestShard === undefined ? '--passWithNoTests=false' : '--passWithNoTests=true',
    `--maxWorkers=${parallel ? 2 : 1}`,
    ...(group.vitestShard === undefined
      ? []
      : [
          '--reporter=default',
          `--reporter=${resolve(ROOT, 'scripts/ci/modeling-file-phase-reporter.mjs')}`,
        ]),
    ...(parallel ? ['--pool=forks', '--fileParallelism=true'] : ['--no-file-parallelism']),
    group.isolate === false ? '--no-isolate' : '--isolate',
    ...(group.isolate === false ? ['--retry=0', '--bail=1'] : []),
    ...(group.vitestShard === undefined ? [] : [`--shard=${group.vitestShard}`]),
    ...group.files,
  ];
}

async function dawnCapacityGroups(groups, nativeConcurrency, environment) {
  if (nativeConcurrency === 1) return groups;
  const { dawnPlanningOwnerCosts } = await import('../../config/dawn-timings.ts');
  return dawnNativeExecutionOrder(groups, dawnPlanningOwnerCosts(environment));
}

// Unmeasured native owners keep both slots. The ordinary invocation already
// owns two workers, so it starts only after every native process has drained.
export async function executeDawnGroups(
  groups,
  runGroup,
  { nativeConcurrency = 1, continueOnFailure = false } = {},
) {
  if (nativeConcurrency !== 1 && nativeConcurrency !== 2)
    throw new Error('Dawn native concurrency must be exactly 1 or 2');
  if (
    groups.some(
      (group) =>
        group.nativeProcessSlots !== undefined &&
        group.nativeProcessSlots !== 1 &&
        group.nativeProcessSlots !== 2,
    )
  )
    throw new Error('Dawn native slots must be exactly 1 or 2');
  const failures = [];
  const run = async (group) => {
    try {
      await runGroup(group);
    } catch (error) {
      failures.push({ group: group.id, error });
    }
  };
  const stopped = () => failures.length > 0 && !continueOnFailure;
  if (nativeConcurrency === 1) {
    for (const group of groups) {
      if (stopped()) break;
      await run(group);
    }
    return failures;
  }
  const active = new Set();
  for (const group of groups.filter((entry) => entry.vitestShard === undefined)) {
    const slots = group.nativeProcessSlots ?? 2;
    if (slots === 2) {
      await Promise.all(active);
      if (stopped()) break;
      await run(group);
    } else {
      if (active.size === 2) await Promise.race(active);
      if (stopped()) break;
      const task = run(group).finally(() => active.delete(task));
      active.add(task);
    }
  }
  await Promise.all(active);
  for (const group of groups.filter((entry) => entry.vitestShard !== undefined)) {
    if (stopped()) break;
    await run(group);
  }
  return failures;
}

export function dawnGroupEnvironment(group, environment, ordinaryWorkers, nativeConcurrency = 1) {
  const rasterThreads = Number(group.env?.LP_NUM_THREADS ?? environment.LP_NUM_THREADS);
  const limitSoftwareGpuWorkers =
    group.limitSoftwareGpuWorkers || (nativeConcurrency === 2 && group.nativeProcessSlots === 1);
  const rasterThreadLimit =
    group.softwareGpuHeapRasterThreads ?? (limitSoftwareGpuWorkers ? 4 : undefined);
  const env = {
    ...environment,
    ...group.env,
    ...(group.serialOrdinary ? { FORGEAX_DAWN_SERIAL_ORDINARY: String(ordinaryWorkers) } : {}),
    ...(group.vitestShard !== undefined && ordinaryWorkers === 2
      ? { LP_NUM_THREADS: '4', FORGEAX_SHADER_COMPILE_WORKERS: '1' }
      : {}),
    ...(rasterThreadLimit === undefined
      ? {}
      : {
          LP_NUM_THREADS: String(
            Number.isInteger(rasterThreads) && rasterThreads > 0
              ? Math.min(rasterThreadLimit, rasterThreads)
              : rasterThreadLimit,
          ),
        }),
    ...(limitSoftwareGpuWorkers
      ? { FORGEAX_SHADER_COMPILE_WORKERS: group.env?.FORGEAX_SHADER_COMPILE_WORKERS ?? '1' }
      : {}),
    ...(group.softwareGpuHeapRasterThreads !== undefined
      ? { MALLOC_ARENA_MAX: '2', MALLOC_TRIM_THRESHOLD_: '131072' }
      : {}),
  };
  if (!group.lockedGraphics) return env;
  const bundle = env.FORGEAX_CI_GRAPHICS_ROOT;
  if (!bundle) {
    if (env.GITHUB_ACTIONS === 'true')
      throw new Error(`Dawn ${group.id} requires the locked Lavapipe bundle in GitHub CI`);
    return env;
  }
  verifyBundle(bundle);
  const selected = graphicsEnvironment(bundle, env);
  console.log(
    '[dawn-graphics]',
    JSON.stringify({ owner: group.id, icd: selected.VK_DRIVER_FILES }),
  );
  return selected;
}

export function selectDawnGroups(id, shard, environment = process.env) {
  if (id !== undefined && shard !== undefined) {
    throw new Error('Dawn group and shard selectors are mutually exclusive');
  }
  if (shard !== undefined) return selectDawnShard(shard, environment);
  if (id === undefined) return DAWN_GATE_GROUPS;
  const group = DAWN_GATE_GROUPS.find((candidate) => candidate.id === id);
  if (!group) throw new Error(`unknown Dawn group: ${id}`);
  return [group];
}

export function selectDawnShard(value, environment = process.env) {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
  if (match === null) throw new Error('Dawn shard must use INDEX/TOTAL');
  const index = Number(match[1]);
  const total = Number(match[2]);
  const shards = dawnGateShards(environment);
  // Support 2-shard PR mode by pairing lanes (0+2) and (1+3) into two balanced
  // shards while keeping the 4-lane Nightly layout unchanged.
  if (total === 2 && (index === 1 || index === 2)) {
    const pairedLanes = index === 1 ? [shards[0], shards[2]] : [shards[1], shards[3]];
    const pairedIds = new Set([...pairedLanes[0], ...pairedLanes[1]]);
    const ordinaryTemplate = DAWN_GATE_GROUPS.find((group) => group.id === `ordinary-${index}`);
    const nativeGroups = DAWN_GATE_GROUPS.filter(
      (group) => group.vitestShard === undefined && pairedIds.has(group.id),
    );
    return [...nativeGroups, { ...ordinaryTemplate, vitestShard: `${index}/2` }].sort(
      dawnGateGroupPriority,
    );
  }
  if (total !== DAWN_GATE_SHARDS.length || index < 1 || index > total) {
    throw new Error(
      `Dawn shard ${value} is outside the configured ${DAWN_GATE_SHARDS.length} lanes`,
    );
  }
  const ids = new Set(shards[index - 1]);
  return DAWN_GATE_GROUPS.filter((group) => ids.has(group.id)).sort(dawnGateGroupPriority);
}

function dawnExecutionEnvironment(id, environment) {
  return id === undefined ? environment : { ...environment, FORGEAX_CI_CORE_VALIDATION: '0' };
}

export function dawnExecutionGroups(id, shard, environment = process.env) {
  const selectionEnvironment = dawnExecutionEnvironment(id, environment);
  const authoringOnly = new Set(
    id === undefined
      ? [...dawnAuthoringCapturesOutsideCi(environment), ...nightlyDawnSmokeFiles(environment)]
      : [],
  );
  return selectDawnGroups(id, shard, environment)
    .filter((group) => id !== undefined || dawnMatrixOwnsGroup(group.id, environment))
    .map((group) => ({
      ...dawnProfileGroup(group, selectionEnvironment),
      files: coreValidationFiles(group.files, selectionEnvironment).filter(
        (file) => !authoringOnly.has(file),
      ),
    }))
    .filter((group) => group.vitestShard !== undefined || group.files.length > 0);
}

export function dawnOrdinaryInvocations(group, env, ordinaryWorkers) {
  if (
    !group.serialOrdinary ||
    ordinaryWorkers !== 2 ||
    (!group.fullMemoryPhases &&
      (env.FORGEAX_CI_CORE_VALIDATION !== '1' || env.FORGEAX_DAWN_LIGHTWEIGHT !== '1'))
  )
    return [{ group, env, label: `Dawn ${group.id}` }];

  const bounded = { ...env };
  delete bounded.FORGEAX_DAWN_SERIAL_ORDINARY;
  return [
    {
      group,
      label: `Dawn ${group.id} exclusive`,
      // The exclusive phase runs a single Vitest worker (--maxWorkers=1); give
      // its sole Lavapipe instance 6 raster threads instead of the 2-worker cap.
      env: {
        ...env,
        FORGEAX_DAWN_ORDINARY_MEMORY_PHASE: 'exclusive',
        LP_NUM_THREADS: '6',
        FORGEAX_SHADER_COMPILE_WORKERS: '2',
      },
    },
    {
      group: { ...group, serialOrdinary: false },
      label: `Dawn ${group.id} bounded`,
      env: { ...bounded, FORGEAX_DAWN_ORDINARY_MEMORY_PHASE: 'bounded' },
    },
  ];
}

async function runDawnVitest(group, env, ordinaryWorkers) {
  for (const invocation of dawnOrdinaryInvocations(group, env, ordinaryWorkers)) {
    const run = () =>
      runBrowserCommand(
        [process.execPath, ...dawnVitestArgs(invocation.group, { ordinaryWorkers })],
        {
          cwd: ROOT,
          env: invocation.env,
          label: invocation.label,
          gpuLease: true,
          ...(group.isolate === false ? { timeoutMs: 6 * 60_000 } : {}),
        },
      );
    let result = await run();
    if (
      result.status !== 0 &&
      !result.cancelled &&
      group.retryMode &&
      isRetryableOutput(group.retryMode, result.output)
    ) {
      console.warn(
        `::warning::${invocation.label} matched a retry signature; retrying once in a fresh process`,
      );
      result = await run();
    }
    if (result.status !== 0) {
      throw Object.assign(
        new Error(`${invocation.label} exited ${result.status}; ${result.failure}`),
        {
          exitCode: result.status ?? 1,
        },
      );
    }
  }
}

export async function runDawnGate({ group: selectedGroup, shard, continueOnFailure = false } = {}) {
  validateDawnGateRoster();
  const environmentDiagnostics = shard === '3/4';
  if (environmentDiagnostics) reportDawnEnvironment(ROOT, 'start', true);
  // A full gate must not inherit a selector from a preceding single-owner probe.
  const prepareDawnGateEnvironment = () => {
    const environment = { ...process.env };
    for (const name of [
      'FORGEAX_DAWN_ISOLATED',
      'FORGEAX_DAWN_COMPACT',
      'FORGEAX_DAWN_PARTITION',
      'FORGEAX_DAWN_PARTITION_SCOPE',
      'FORGEAX_DAWN_SERIAL_ORDINARY',
      'FORGEAX_DAWN_ORDINARY_MEMORY_PHASE',
    ])
      delete environment[name];
    return environment;
  };
  const environment = dawnExecutionEnvironment(selectedGroup, prepareDawnGateEnvironment());
  const groups = dawnExecutionGroups(selectedGroup, shard, environment);
  const ordinaryWorkers = groups.some((group) => group.vitestShard !== undefined)
    ? dawnOrdinaryWorkers(environment)
    : 1;
  const nativeConcurrency = dawnNativeConcurrency(environment, ordinaryWorkers);
  if (!environmentDiagnostics && nativeConcurrency === 2)
    reportDawnEnvironment(ROOT, 'start', true);
  const failures = await executeDawnGroups(
    await dawnCapacityGroups(groups, nativeConcurrency, environment),
    async (group) => {
      const started = performance.now();
      let status = 0;
      const env = dawnGroupEnvironment(group, environment, ordinaryWorkers, nativeConcurrency);
      if (nativeConcurrency === 1) console.log(`::group::Dawn ${group.id}`);
      else
        console.log(
          `[dawn-group-start] ${JSON.stringify({ id: group.id, nativeConcurrency, slots: group.vitestShard === undefined ? (group.nativeProcessSlots ?? 2) : 2, rasterThreads: env.LP_NUM_THREADS ?? null, shaderCompileWorkers: env.FORGEAX_SHADER_COMPILE_WORKERS ?? null })}`,
        );
      try {
        if (Object.hasOwn(DAWN_TEST_PARTITIONS, group.id)) {
          const status = await runDawnPartitions(group.id, { env });
          if (status !== 0) {
            throw Object.assign(new Error(`Dawn ${group.id} exited ${status}`), {
              exitCode: status,
            });
          }
        } else if (group.id === 'direct-light') {
          await runDirectLightDawn({ env });
        } else {
          await runDawnVitest(group, env, ordinaryWorkers);
        }
      } catch (error) {
        status = 1;
        throw error;
      } finally {
        if (environmentDiagnostics) reportDawnEnvironment(ROOT, `after:${group.id}`);
        console.log(
          `[dawn-group-result] ${JSON.stringify({ id: group.id, status, elapsedMs: performance.now() - started, nativeConcurrency, files: group.files })}`,
        );
        if (nativeConcurrency === 1) console.log('::endgroup::');
      }
    },
    { nativeConcurrency, continueOnFailure },
  );
  for (const failure of failures)
    console.error(
      `[dawn-failure-batch] ${JSON.stringify({ group: failure.group, error: String(failure.error) })}`,
    );
  const completeDawnGateResult = () => {
    if (failures.length) return continueOnFailure ? 1 : (failures[0].error.exitCode ?? 1);
    console.log(
      `[dawn-gate] ${selectedGroup ? 'DIAGNOSTIC PASS' : 'PASS'} groups=${groups.length}${shard ? ` shard=${shard}` : ''}`,
    );
    return 0;
  };
  return completeDawnGateResult();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let group;
  let shard;
  let dryRun = false;
  let continueOnFailure = false;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--dry-run') dryRun = true;
    else if (process.argv[i] === '--continue-on-failure') continueOnFailure = true;
    else if (process.argv[i] === '--group' && process.argv[i + 1]) group = process.argv[++i];
    else if (process.argv[i] === '--shard' && process.argv[i + 1]) shard = process.argv[++i];
    else throw new Error('usage: run-dawn-gate.mjs [--dry-run] [--group ID | --shard INDEX/TOTAL]');
  }
  const groups = dawnExecutionGroups(group, shard);
  if (dryRun) {
    validateDawnGateRoster();
    console.log(JSON.stringify(groups));
  } else process.exitCode = await runDawnGate({ group, shard, continueOnFailure });
}
