export const DAWN_VITEST_CONFIG = 'config/vitest.dawn.config.ts';

import { coreDeferredFiles } from './core-validation.mjs';
import { DAWN_COMPACT_TEST_FILES } from './dawn-compact-roster.mjs';
import { DAWN_HEAVY_TEST_PARTITIONS } from './dawn-heavy-roster.mjs';

export const DIRECT_LIGHT_DAWN_TEST_FILE =
  'apps/parity/color-lighting/cases/direct-light/__tests__/direct-light.dawn.test.ts';

// Modeling's full example captures remain local authoring tools. Engine CI
// uses the portable model-render fixtures and the 60-frame Modeling Show.
const modelingAuthoringCaptures = [
  'packages/modeling/examples/mech-gt/__tests__/s6.case.dawn.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s6b-paint.case.dawn.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s6a.case.dawn.test.ts',
  'packages/modeling/examples/c4carrier/__tests__/uv-workflows.case.dawn.test.ts',
  'packages/modeling/examples/c4carrier/__tests__/turret-asset.case.dawn.test.ts',
];

export function dawnAuthoringCapturesOutsideCi(environment = process.env) {
  return environment.FORGEAX_DAWN_OMIT_AUTHORING_CAPTURES === '1' ? modelingAuthoringCaptures : [];
}

// The three required Smoke owners run transmission smoke checks.
export function dawnMatrixOwnsGroup(id, environment = process.env) {
  return id !== 'transmission' || environment.FORGEAX_DAWN_TRANSMISSION_IN_SMOKE !== '1';
}

// Every file excluded from the ordinary Dawn project has one execution owner.
// Vitest configuration and local/PR/nightly execution derive from these groups.
export const DAWN_ISOLATED_GROUPS = [
  {
    id: 'renderer',
    nativeProcessSlots: 1,
    files: [
      'packages/runtime/src/__tests__/point-light-shadow.dawn.test.ts',
      'packages/runtime/src/__tests__/dawn/instances-uniform-fallback.dawn.test.ts',
      'packages/render/src/features/editor-assistance/__tests__/editor-assistance.dawn.test.ts',
    ],
  },
  {
    // The complete S6 capture journey owns a fresh native parent process;
    // keep both case tests and their original budgets outside ordinary backfill.
    id: 'modeling-s6',
    nativeProcessSlots: 1,
    // Run 429298 measured a 443-second full-profile capture. Reserve ten
    // minutes so it still starts before ordinary backfill with time for drift.
    placementReserveSeconds: 600,
    files: ['packages/modeling/examples/mech-gt/__tests__/s6.case.dawn.test.ts'],
  },
  {
    // Keep the full 1024-square bake on the measured Mesa driver and give
    // its correspondence and map evaluation passes all eight raster workers.
    id: 'modeling-bake',
    lockedGraphics: true,
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 8,
    env: { LP_NUM_THREADS: '8' },
    placementReserveSeconds: 120,
    files: ['packages/modeling/src/__tests__/bake-atoms.dawn.test.ts'],
  },
  {
    id: 'modeling-show',
    // Reserve the whole runner for cold Pack cooking and native PBR preparation.
    nativeProcessSlots: 2,
    placementReserveSeconds: 600,
    files: ['apps/modeling-show/__tests__/show.dawn.test.ts'],
  },
  {
    id: 's6c-capture',
    nativeProcessSlots: 2,
    placementReserveSeconds: 930,
    files: ['packages/modeling/examples/mech-gt/__tests__/s6c.case.dawn.test.ts'],
  },
  {
    id: 'surface-pipelines',
    nativeProcessSlots: 2,
    placementReserveSeconds: 300,
    files: [
      'packages/runtime/src/__tests__/cooked-transmission-low-limit.dawn.test.ts',
      'packages/render/src/__tests__/standard-lean-inputs.dawn.test.ts',
    ],
  },
  {
    id: 'nested-discard',
    nativeProcessSlots: 1,
    // Complete multi-scene pixel coverage needs an independent native lifetime.
    files: ['packages/runtime/src/__tests__/dawn/nested-discard-pixels.dawn.test.ts'],
  },
  {
    id: 'light-function-atlas',
    nativeProcessSlots: 1,
    files: ['packages/render/src/pipeline/__tests__/light-function-pass.dawn.test.ts'],
  },
  ...DAWN_HEAVY_TEST_PARTITIONS.map((files, index) => ({
    id: `heavy-${index + 1}`,
    nativeProcessSlots: 1,
    // Recovery sequences retain their module state within one test.
    files,
    isolate: false,
  })),
];

export const nightlyPartitionsByFile = new Map();

export const nightlyDawnSmokeLanes = [[], [], [], []];

export function nightlyDawnSmokeFiles(environment = process.env) {
  if (environment.FORGEAX_DAWN_SPLIT_SMOKE !== '1') return [];
  if (
    environment.FORGEAX_CI_CORE_VALIDATION !== '0' ||
    environment.FORGEAX_DAWN_LIGHTWEIGHT !== '0'
  )
    throw new Error('Nightly Dawn smoke placement requires the full workload');
  return [...new Set(nightlyDawnSmokeLanes.flat().flatMap(({ files }) => files))];
}

export const DAWN_ISOLATED_TEST_FILES = DAWN_ISOLATED_GROUPS.flatMap(({ files }) => files);

// Complete native owners share four lanes; ordinary files fill the remaining
// time using the latest measured costs. Each process keeps its native lifetime.
export const DAWN_GATE_SHARDS = Object.freeze([
  Object.freeze([
    'ordinary-1',
    'modeling-bake',
    'compact-1',
    'nested-discard',
    'modeling-s6',
    'surface-pipelines',
  ]),
  Object.freeze(['ordinary-2', 'compact-2', 'direct-light', 'heavy-3', 'light-function-atlas']),
  Object.freeze(['ordinary-3', 'compact-3', 'heavy-1', 'modeling-show', 's6c-capture']),
  Object.freeze(['ordinary-4', 'renderer', 'heavy-2']),
]);

export function dawnGateShards(_environment = process.env) {
  return DAWN_GATE_SHARDS;
}

// Keep heavy first-device journeys and the owners present in the failed
// two-worker receipts out of the shared phase.
export const DAWN_ORDINARY_EXCLUSIVE_FILES = new Set([
  'apps/learn-render/1.getting-started/4.textures/src/__tests__/textures-pixel.dawn.test.ts',
  'packages/devkit/src/tools/__tests__/model-surface-views.dawn.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s6a.case.dawn.test.ts',
  'packages/water/src/render/__tests__/advanced-shallow-history.dawn.test.ts',
  'packages/runtime/src/__tests__/shadow-receiver-plane.dawn.test.ts',
  'packages/runtime/src/__tests__/ssr-held-edge.dawn.test.ts',
  'packages/three/src/__tests__/webgl-pipeline.dawn.test.ts',
]);

export const DAWN_GATE_GROUPS = [
  ...DAWN_GATE_SHARDS.map((_, index) => ({
    id: `ordinary-${index + 1}`,
    files: [],
    env: {},
    retryMode: 'vitest-dawn',
    vitestShard: `${index + 1}/${DAWN_GATE_SHARDS.length}`,
    softwareGpuHeapRasterThreads: 3,
    serialOrdinary: true,
    fullMemoryPhases: true,
  })),
  ...Array.from({ length: 3 }, (_, partition) => ({
    id: `compact-${partition + 1}`,
    nativeProcessSlots: 1,
    files: DAWN_COMPACT_TEST_FILES.filter((_file, index) => index % 3 === partition),
    env: { FORGEAX_DAWN_COMPACT: '1' },
  })),
  ...DAWN_ISOLATED_GROUPS.map((group) => ({
    ...group,
    env: { FORGEAX_DAWN_ISOLATED: '1', ...group.env },
  })),
  {
    id: 'direct-light',
    nativeProcessSlots: 1,
    placementReserveSeconds: 219.011,
    files: [DIRECT_LIGHT_DAWN_TEST_FILE],
    env: {},
  },
];

// These files retain one measured logical owner while bounding native lifetimes.
export const DAWN_ORDINARY_FILE_FAMILIES = [];

const dailyDeferred = new Set(coreDeferredFiles({ FORGEAX_CI_CORE_VALIDATION: '1' }));

export function dawnNativeConcurrency(environment, ordinaryWorkers) {
  const core = environment.FORGEAX_CI_CORE_VALIDATION;
  const lightweight = environment.FORGEAX_DAWN_LIGHTWEIGHT;
  return ordinaryWorkers === 2 && (core === '1' || core === '0') && core === lightweight ? 2 : 1;
}

export function dawnProfileGroup(group, environment) {
  if (
    environment.FORGEAX_CI_CORE_VALIDATION === '0' &&
    group.nativeProcessSlots === 1 &&
    group.files.some((file) => dailyDeferred.has(file))
  ) {
    return { ...group, nativeProcessSlots: 2 };
  }
  return group;
}

export function dawnGateGroupPriority(left, right) {
  return (
    Number(right.id.startsWith('modeling-')) - Number(left.id.startsWith('modeling-')) ||
    (right.placementReserveSeconds ?? 0) - (left.placementReserveSeconds ?? 0)
  );
}

export function dawnNativeExecutionOrder(groups, forecasts) {
  const native = groups.filter((group) => group.vitestShard === undefined);
  const priority = (group) =>
    Math.max(forecasts.get(group.id) ?? 0, group.placementReserveSeconds ?? 0);
  return [
    ...native.slice(0, 2),
    ...native.slice(2).sort((left, right) => priority(right) - priority(left)),
    ...groups.filter((group) => group.vitestShard !== undefined),
  ];
}

export function dawnNativeLaneSeconds(groups, forecasts, concurrency) {
  let slots = [0, 0];
  for (const group of dawnNativeExecutionOrder(
    [...groups].sort(dawnGateGroupPriority),
    forecasts,
  )) {
    if (group.vitestShard !== undefined) continue;
    const cost = forecasts.get(group.id);
    if (cost === undefined) throw new Error(`Dawn owner has no placement forecast: ${group.id}`);
    if (concurrency === 1 || group.nativeProcessSlots !== 1) {
      slots = [Math.max(...slots) + cost, Math.max(...slots) + cost];
    } else {
      slots.sort((a, b) => a - b);
      slots[0] += cost;
    }
  }
  return Math.max(...slots);
}

export function dawnNativeLaneReserve(groups, forecasts, concurrency) {
  const serial = dawnNativeLaneSeconds(groups, forecasts, 1);
  if (concurrency === 1) return serial;
  const paired = dawnNativeLaneSeconds(groups, forecasts, concurrency);
  return serial - Math.min(90, (serial - paired) / 4);
}
