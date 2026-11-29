export const DAWN_VITEST_CONFIG = 'config/vitest.dawn.config.ts';

import { coreDeferredFiles } from './core-validation.mjs';
import { DAWN_COMPACT_TEST_FILES } from './dawn-compact-roster.mjs';
import { DAWN_HEAVY_TEST_PARTITIONS } from './dawn-heavy-roster.mjs';

export const DIRECT_LIGHT_DAWN_TEST_FILE =
  'apps/parity/color-lighting/cases/direct-light/__tests__/direct-light.dawn.test.ts';
export const VFX_DEPTH_DAWN_TEST_FILE =
  'packages/runtime/src/__tests__/vfx-depth-material.dawn.test.ts';

const radianceCacheFile = 'packages/runtime/src/__tests__/renderer-radiance-cache.dawn.test.ts';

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

// The three required Smoke owners run all transmission partitions and the
// canonical frame receipt. Direct Dawn invocations keep the complete group.
export function dawnMatrixOwnsGroup(id, environment = process.env) {
  return id !== 'transmission' || environment.FORGEAX_DAWN_TRANSMISSION_IN_SMOKE !== '1';
}

// Every file excluded from the ordinary Dawn project has one execution owner.
// Vitest configuration and local/PR/nightly execution derive from these groups.
export const DAWN_ISOLATED_GROUPS = [
  {
    id: 'shadow-quality',
    files: [
      'packages/runtime/src/__tests__/cube-plane-shadow-contact.dawn.test.ts',
      'packages/runtime/src/__tests__/curved-shadow-receiver.dawn.test.ts',
    ],
  },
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
    id: 'feature-depth',
    nativeProcessSlots: 1,
    files: ['packages/runtime/src/__tests__/feature-depth-material.dawn.test.ts'],
  },
  {
    // This capture/replay file ran to completion in a fresh fork but lost
    // its worker beside ordinary Dawn files under the same memory limit.
    id: 'alpha-hash',
    nativeProcessSlots: 2,
    // The complete historical file cost is 186.15 seconds. Include admission
    // headroom so every retained cohort fits the existing placement bounds.
    placementReserveSeconds: 200,
    files: ['packages/runtime/src/__tests__/alpha-hash.dawn.test.ts'],
  },
  {
    // The full Three Surface cook and replay needs the native lane after
    // run 44387085437 exhausted all three case budgets in ordinary-2.
    id: 'three-surface-expression',
    nativeProcessSlots: 2,
    placementReserveSeconds: 420,
    files: ['packages/three/src/__tests__/surface-expression.dawn.test.ts'],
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
    // Run 41597394498 reached this full capture journey at minute 36. The
    // retained complete-owner maximum is 187 seconds; preserve ten minutes of
    // startup/capture headroom without starving ordinary work on other lanes.
    placementReserveSeconds: 600,
    // Run 41306958512 missed the original sky-preparation deadline inside
    // ordinary-3. Keep all cues, pixel controls and sixty completed frames
    // in one fresh native lifetime; the scene and readiness budget stay fixed.
    files: ['apps/modeling-show/__tests__/show.dawn.test.ts'],
  },
  {
    id: 's6c-capture',
    nativeProcessSlots: 2,
    // Complete case execution took 557 seconds in run 45660863359 and
    // 981 seconds on the more contended runner in run 45672761560.
    // Reserve 15m30s for exclusive placement. The test keeps its own deadline.
    placementReserveSeconds: 930,
    files: ['packages/modeling/examples/mech-gt/__tests__/s6c.case.dawn.test.ts'],
  },
  {
    id: 'surface-pipelines',
    // The planar fixtures cook a cold authored Pack before native readback.
    // The paired one-compiler allocation exhausted both original case limits.
    nativeProcessSlots: 2,
    // Run 42325043736 completed ordinary-4 after 2,058 seconds, leaving
    // this complete owner too little of the unchanged 40-minute step.
    // Reserve the existing complete-owner maximum plus both newly serial
    // planar files before ordinary backfill; case/frame/step bounds remain.
    placementReserveSeconds: 840,
    files: [
      'packages/runtime/src/__tests__/surface-standard-pipeline.dawn.test.ts',
      'packages/runtime/src/__tests__/standard-deferred-parity.dawn.test.ts',
      'packages/runtime/src/__tests__/clipping-planes.dawn.test.ts',
      // Full planar capture/replay crossed its unchanged 180-second case
      // bound in run 43943068121's two-worker ordinary lane. Reuse this
      // serial Surface owner for both complete planar carriers.
      'packages/runtime/src/__tests__/planar-reflection.dawn.test.ts',
      'packages/runtime/src/__tests__/standard-planar-reflection.dawn.test.ts',
      // Same cold Surface Pack and renderer path as the planar carriers.
      'packages/runtime/src/__tests__/cooked-transmission-low-limit.dawn.test.ts',
      'packages/render/src/__tests__/standard-lean-inputs.dawn.test.ts',
    ],
  },
  {
    id: 'vfx-depth',
    nativeProcessSlots: 1,
    // Runs 44113035424 and 44136739089 interrupted this complete owner.
    // Retain its historical maximum and ten-minute admission headroom.
    placementReserveSeconds: 600,
    files: [VFX_DEPTH_DAWN_TEST_FILE],
  },
  {
    id: 'nested-discard',
    nativeProcessSlots: 1,
    // Complete multi-scene pixel coverage needs an independent native lifetime.
    files: ['packages/runtime/src/__tests__/dawn/nested-discard-pixels.dawn.test.ts'],
  },
  {
    // This capture/replay owner lost its native worker inside ordinary-4.
    // Keep the complete source-texture proof in one fresh native process.
    id: 'rect-source',
    nativeProcessSlots: 1,
    files: ['packages/runtime/src/__tests__/rect-light-source-texture.dawn.test.ts'],
  },
  {
    id: 'transmission',
    nativeProcessSlots: 1,
    // Run 43718751716 reached this complete owner after minute 34 and lost
    // its final partition at the unchanged 40-minute gate. Start its retained
    // complete-owner forecast before ordinary backfill; no deadline changes.
    placementReserveSeconds: 294.878,
    files: ['packages/render/src/transmission/__tests__/standard-transmission.dawn.test.ts'],
  },
  ...DAWN_HEAVY_TEST_PARTITIONS.map((files, index) => ({
    id: `heavy-${index + 1}`,
    nativeProcessSlots: 1,
    // Recovery sequences retain their module state within one test.
    files,
    isolate: false,
  })),
  {
    id: 'shadow-fields',
    nativeProcessSlots: 1,
    files: ['packages/runtime/src/__tests__/shadow-fields-observable.dawn.test.ts'],
  },
  {
    id: 'specular-aa',
    nativeProcessSlots: 1,
    files: ['packages/runtime/src/__tests__/specular-aa.dawn.test.ts'],
  },
  // Global-illumination owners grow together; complete file groups keep them
  // off the discovered ordinary shards and leave room for later GI files.
  {
    id: 'gi-1',
    nativeProcessSlots: 1,
    // Run 44152394166 stopped after its first file. Reserve the larger
    // complete historical owner, never the partial file duration.
    placementReserveSeconds: 241.472,
    files: [
      'packages/runtime/src/__tests__/renderer-probe-global.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/raster-source.dawn.test.ts',
    ],
  },
  {
    id: 'path-tracer',
    // The cold shared-material cook needs the full compiler allocation before
    // the first native replay. Keep the complete file and every case deadline.
    nativeProcessSlots: 2,
    // The complete owner took 355.022 seconds in run 45026514954.
    placementReserveSeconds: 360,
    files: ['packages/render/src/__tests__/raytracing/path-tracer.dawn.test.ts'],
  },
  {
    id: 'gi-2',
    // Radiance Cache exhausted the runner even with exclusive admission.
    softwareGpuHeapRasterThreads: 1,
    // Run 44692964983 took 534 seconds in the complete serial owner.
    // Reserve its observed cost plus startup drift before ordinary backfill.
    placementReserveSeconds: 670,
    // The path-buffer fixture cooks the complete ray-material input set and
    // replays both sources. Keep the full compiler allocation for this owner.
    nativeProcessSlots: 2,
    files: [
      'packages/runtime/src/__tests__/renderer-reflections.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-probe-placement.dawn.test.ts',
      radianceCacheFile,
      'packages/render/src/__tests__/raytracing/path-buffer.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/diffuse-gi.dawn.test.ts',
    ],
  },
  {
    id: 'gi-3',
    // Cold GI Coverage approached the 16 GB runner limit with its own worker.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 4,
    files: [
      'packages/runtime/src/__tests__/renderer-irradiance-field-edit.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-gi-coverage.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/global-sdf-gpu-rays.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/global-card-lookup.dawn.test.ts',
    ],
  },
  {
    id: 'gi-4',
    // The cold GI-4 worker reached the 16 GB limit. Preserve exclusive admission
    // and use the bounded allocator profile for the retained denoise witness.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 4,
    files: [
      'packages/runtime/src/__tests__/renderer-irradiance-field-add.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-irradiance-field-clipmap.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-reflection-denoise.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/irradiance-field-reflection-filter.dawn.test.ts',
    ],
  },
  {
    id: 'gi-5',
    // Keep the LLVM compile path bounded at first dispatch, including a cold
    // driver cache. Four raster workers previously exhausted the runner.
    softwareGpuHeapRasterThreads: 2,
    lockedGraphics: true,
    env: { GALLIVM_PERF: 'nopt' },
    nativeProcessSlots: 2,
    // The software GPU workers exceeded the runner's memory limit in CI run 44993818078.
    limitSoftwareGpuWorkers: true,
    // Run 42122803571 reached this complete journey at minute 37 and
    // interrupted it at the unchanged step deadline. Reserve ten minutes
    // and admit it before ordinary backfill; the test budgets stay fixed.
    placementReserveSeconds: 600,
    files: [
      'packages/runtime/src/__tests__/renderer-irradiance-field-residency.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-irradiance-field-multiview.dawn.test.ts',
      'packages/runtime/src/__tests__/renderer-baked-field.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/irradiance-bake.dawn.test.ts',
    ],
  },
  {
    id: 'gi-6',
    nativeProcessSlots: 1,
    files: [
      'packages/runtime/src/__tests__/renderer-irradiance-field.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/irradiance-field-visibility.dawn.test.ts',
    ],
  },
  {
    id: 'world-card-bounds',
    // The finite-ray traversal exhausted its 90-second case bound in
    // ordinary-4. The index's cold strict and guard-mutant pipelines also
    // hit the original case limit there in run 45683012521.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 1,
    placementReserveSeconds: 300,
    files: [
      'packages/render/src/__tests__/raytracing/world-card-bounds.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/world-bounds-index.dawn.test.ts',
    ],
    env: { GALLIVM_PERF: 'nopt' },
  },
  {
    id: 'default-gbuffer-gi',
    // The host Mesa stack exhausted memory or stalled across both raster profiles.
    // Use the pinned graphics bundle for this owner's Linux CI process.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 1,
    // Run 45372755880 completed this owner in 749.850 seconds before
    // ordinary-4 timed out. Budget the complete owner before ordinary backfill.
    placementReserveSeconds: 750,
    files: ['packages/runtime/src/__tests__/default-gbuffer-gi.dawn.test.ts'],
    lockedGraphics: true,
    // Run 45388190303 exceeded the 900 s limit during field settling.
    // The same locked driver passed the complete case with nopt in 294 s.
    env: { GALLIVM_PERF: 'nopt' },
  },
  {
    id: 'canonical-query',
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 8,
    lockedGraphics: true,
    env: {
      GALLIVM_PERF: 'nopt',
      LP_NUM_THREADS: '8',
      FORGEAX_SHADER_COMPILE_WORKERS: '4',
    },
    files: [
      'packages/render/src/__tests__/raytracing/irradiance-field-clearance-qualification.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/sdf-surface-endpoint-aggregation.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/screen-probe-interpolation.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/world-mesh-suffix.dawn.test.ts',
      'packages/runtime/src/__tests__/screen-canonical-receiver.dawn.test.ts',
    ],
  },
  {
    id: 'screen-probe-support',
    // Run 45814612938 spent 233 s in the first submit even with the worker cap.
    // Share the locked Lavapipe bundle with Default GBuffer GI.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    lockedGraphics: true,
    placementReserveSeconds: 240,
    files: ['packages/render/src/__tests__/raytracing/screen-probe-support.dawn.test.ts'],
    env: { GALLIVM_PERF: 'nopt' },
  },
  {
    id: 'screen-probe',
    // The full capture/replay can exceed the runner's memory limit even alone.
    nativeProcessSlots: 2,
    limitSoftwareGpuWorkers: true,
    softwareGpuHeapRasterThreads: 4,
    // Retain the complete forecast while core runs the focused history witness.
    placementReserveSeconds: 190.617,
    files: [
      'packages/runtime/src/__tests__/renderer-screen-probe.dawn.test.ts',
      'packages/render/src/__tests__/raytracing/screen-probe-history.dawn.test.ts',
    ],
  },
];

const roomFile = 'packages/runtime/src/__tests__/renderer-gi-rooms.dawn.test.ts';
const roomCases = ['field/axis', 'field/yaw-roll', 'screen/axis', 'screen/yaw-roll'];
const directionalFile = 'packages/runtime/src/__tests__/renderer-gi-directional.dawn.test.ts';
const directionalCases = ['sphere field', 'ellipsoid field', 'sphere screen', 'ellipsoid screen'];
const cavityFile = 'packages/runtime/src/__tests__/renderer-gi-cavity.dawn.test.ts';
const concaveFile = 'packages/runtime/src/__tests__/renderer-gi-concave.dawn.test.ts';
const gatherModes = ['field', 'screen'];
const movingOccluderFile =
  'packages/runtime/src/__tests__/renderer-gi-moving-occluder.dawn.test.ts';
const scenePartitions = (cases) => cases.map((name) => ({ pattern: `${name}$`, count: 1 }));
export const nightlyPartitionsByFile = new Map([
  [roomFile, scenePartitions(roomCases)],
  [cavityFile, scenePartitions(gatherModes)],
  [concaveFile, scenePartitions(gatherModes)],
  [movingOccluderFile, scenePartitions(gatherModes)],
  [directionalFile, scenePartitions(directionalCases)],
]);

const fullScene = {
  nativeProcessSlots: 2,
  limitSoftwareGpuWorkers: true,
  softwareGpuHeapRasterThreads: 4,
  lockedGraphics: true,
  env: { FORGEAX_DAWN_ISOLATED: '1' },
};

const eightThreadScene = (llvmPerf) => ({
  softwareGpuHeapRasterThreads: 8,
  env: { FORGEAX_DAWN_ISOLATED: '1', GALLIVM_PERF: llvmPerf, LP_NUM_THREADS: '8' },
});

const roomDrivers = {
  'field/yaw-roll': eightThreadScene(''),
  'screen/axis': eightThreadScene('nopt'),
};

function roomPartition(index) {
  const name = roomCases[index];
  return {
    ...fullScene,
    ...roomDrivers[name],
    id: `rooms-${name}`,
    files: [roomFile],
    partition: nightlyPartitionsByFile.get(roomFile)[index],
  };
}

function rayScenePartition(file, cases, index, family) {
  return {
    ...fullScene,
    id: `${family}-${cases[index].replace(' ', '-')}`,
    files: [file],
    partition: nightlyPartitionsByFile.get(file)[index],
    ...eightThreadScene('nopt'),
  };
}

export const nightlyDawnSmokeLanes = [
  [
    DAWN_ISOLATED_GROUPS.find(({ id }) => id === 'gi-5'),
    {
      ...fullScene,
      id: 'canonical-card-silhouette',
      env: { GALLIVM_PERF: 'nopt' },
      files: [
        'packages/render/src/__tests__/raytracing/card-unknown-support.dawn.test.ts',
        'packages/render/src/__tests__/raytracing/card-support-tags.dawn.test.ts',
        'packages/render/src/__tests__/raytracing/world-silhouette.dawn.test.ts',
      ],
    },
    rayScenePartition(directionalFile, directionalCases, 0, 'directional'),
    rayScenePartition(cavityFile, gatherModes, 0, 'cavity'),
    rayScenePartition(concaveFile, gatherModes, 0, 'concave'),
    rayScenePartition(movingOccluderFile, gatherModes, 1, 'moving-occluder'),
  ],
  [rayScenePartition(cavityFile, gatherModes, 1, 'cavity'), roomPartition(0), roomPartition(3)],
  [
    roomPartition(1),
    roomPartition(2),
    {
      ...fullScene,
      id: 'colored-panels',
      files: ['packages/runtime/src/__tests__/renderer-gi-scenes.dawn.test.ts'],
    },
    rayScenePartition(directionalFile, directionalCases, 1, 'directional'),
    rayScenePartition(movingOccluderFile, gatherModes, 0, 'moving-occluder'),
  ],
  [
    {
      ...fullScene,
      id: 'curved',
      // Mesa 25.2.8 faults in the optimized LLVM path on convex receivers.
      env: { GALLIVM_PERF: 'nopt' },
      files: ['packages/runtime/src/__tests__/renderer-gi-curved.dawn.test.ts'],
    },
    rayScenePartition(concaveFile, gatherModes, 1, 'concave'),
    rayScenePartition(directionalFile, directionalCases, 2, 'directional'),
    rayScenePartition(directionalFile, directionalCases, 3, 'directional'),
  ],
];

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
// Independent long capture journeys occupy separate lanes; one slow runner
// must not amplify both Modeling captures before the same ordinary backfill.
// Run 44039100905 exhausted lanes one and four. Match the current core costs
// and spread complete native owners and reserved headroom across these lanes;
// one-pass backfill retains every file without historical layout constraints.
// The complete 44724367065 Dawn cohort reached its longest ordinary child
// on lane four. Moving the serial Surface owner to lane one rebalances ordinary
// backfill and preserves the historical replay bounds across all four lanes.
// Run 44681831426 completed GI-4 and GI-6 in 531 seconds before lane two
// timed out in its ordinary child. Spread both owners across lanes one and four.
// After GI-4 becomes exclusive, exchange GI-3 and Heavy-4 to retain headroom
// across the complete historical cohorts.
// Run 44935915143 used 37 minutes in complete native owners before ordinary-1.
// Separate the serial Surface, Three Surface and GI-4 workloads across lanes.
// Run 45026514954 reached ordinary-1 after 23 minutes of native owners.
// Exchange Path Tracer and Compact-1 to use lane four's measured headroom.
// Exclusive GI-5 changed the ordinary backfill for the full 44152394166 replay.
// Exchange GI-1 and Nested Discard to recover the existing lane budget.
// Run 45372755880's measured Default GBuffer GI reserve shifts ordinary work.
// Move Path Tracer and Shadow Fields to lanes one and two. Exchange the
// Surface owners and move Specular AA to preserve the complete-cohort bounds.
// Move Rect Source to lane two after retiring the old SSR ordinary files.
// Run 45660863359 reached ordinary-2 after 26 minutes of native owners.
// Exchange Transmission and Renderer to use lane four's measured headroom.
// Run 45672761560 kept one ordinary-1 worker in S6c for over 16 minutes.
// Give S6c its own process in lane three and move Screen Probe Support to one.
// Exchange GI-3 and Heavy-2 after the World Bounds Index joins lane two.
// Move the complete Surface owner to lane four while keeping archived cohorts in bounds.
export const DAWN_GATE_SHARDS = Object.freeze([
  Object.freeze([
    'ordinary-1',
    'modeling-bake',
    'compact-1',
    'direct-light',
    'shadow-quality',
    'nested-discard',
    'rect-source',
    'modeling-s6',
    'path-tracer',
    'heavy-4',
    'heavy-2',
    'canonical-query',
    'screen-probe-support',
  ]),
  Object.freeze([
    'ordinary-2',
    'compact-2',
    'gi-2',
    'alpha-hash',
    'feature-depth',
    'renderer',
    'heavy-3',
    'three-surface-expression',
    'shadow-fields',
    'world-card-bounds',
    'gi-6',
    'specular-aa',
  ]),
  Object.freeze([
    'ordinary-3',
    'gi-3',
    'compact-3',
    'gi-4',
    'heavy-1',
    'modeling-show',
    's6c-capture',
    'screen-probe',
  ]),
  Object.freeze([
    'ordinary-4',
    'gi-5',
    'surface-pipelines',
    'gi-1',
    'transmission',
    'vfx-depth',
    'default-gbuffer-gi',
  ]),
]);

// Price these complete groups on their nightly native lanes before ordinary
// backfill. GI-2 retains its full Radiance Cache workload on lane two.
const nightlyNativePlacement = new Map([
  ['heavy-4', 'surface-pipelines'],
  ['surface-pipelines', 'heavy-4'],
  ['rect-source', 'heavy-3'],
  ['heavy-3', 'rect-source'],
]);
const nightlyNativeMoves = [['screen-probe'], [], [], ['gi-4', 'gi-6', 'three-surface-expression']];
export function dawnGateShards(environment = process.env) {
  if (environment.FORGEAX_DAWN_SPLIT_SMOKE !== '1') return DAWN_GATE_SHARDS;
  const moved = new Set(nightlyNativeMoves.flat());
  return DAWN_GATE_SHARDS.map((ids, lane) => [
    ...ids.map((id) => nightlyNativePlacement.get(id) ?? id).filter((id) => !moved.has(id)),
    ...nightlyNativeMoves[lane],
  ]);
}

// Keep heavy first-device journeys and the owners present in the failed
// two-worker receipts out of the shared phase.
export const DAWN_ORDINARY_EXCLUSIVE_FILES = new Set([
  'apps/learn-render/1.getting-started/4.textures/src/__tests__/textures-pixel.dawn.test.ts',
  'packages/devkit/src/tools/__tests__/model-surface-views.dawn.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s6a.case.dawn.test.ts',
  // These three GPU journeys exceeded their case limits together with a second
  // ordinary fork in run 46214553996. Keep their complete files in the serial phase.
  'packages/render/src/__tests__/advanced-shallow-history.dawn.test.ts',
  'packages/render/src/__tests__/level-initial-view.dawn.test.ts',
  'packages/render/src/__tests__/raytracing/screen-probe-reconstruction.dawn.test.ts',
  'packages/render/src/__tests__/static-mesh-vertex-streams.dawn.test.ts',
  'packages/render/src/__tests__/raytracing/world-bounds-index.dawn.test.ts',
  'packages/runtime/src/__tests__/default-gbuffer-velocity.dawn.test.ts',
  'packages/runtime/src/__tests__/forward-directional-screen-shadow.dawn.test.ts',
  'packages/runtime/src/__tests__/renderer-diffuse.dawn.test.ts',
  'packages/runtime/src/__tests__/renderer-gi-curved.dawn.test.ts',
  'packages/runtime/src/__tests__/renderer-gi-rooms.dawn.test.ts',
  'packages/runtime/src/__tests__/renderer-screen-probe-barriers.dawn.test.ts',
  'packages/runtime/src/__tests__/shadow-receiver-plane.dawn.test.ts',
  'packages/three/src/__tests__/webgl-pipeline.dawn.test.ts',
]);

export const DAWN_GATE_GROUPS = [
  ...DAWN_GATE_SHARDS.map((_, index) => ({
    id: `ordinary-${index + 1}`,
    files: [],
    env: {},
    retryMode: 'vitest-dawn',
    vitestShard: `${index + 1}/${DAWN_GATE_SHARDS.length}`,
    // Runs 45108873277 and 46124716764 recorded OOM kills in lanes one, three and four.
    // Keep both ordinary workers and bound the per-worker software GPU heap.
    ...(index !== 1 ? { softwareGpuHeapRasterThreads: 2 } : {}),
    // Retain serial execution for the full profile. The daily lane drains
    // its exclusive memory cohort before admitting two bounded forks.
    ...(index >= 2 ? { serialOrdinary: true } : {}),
    // Room and curved GI overlapped at the full lane's 16 GB limit.
    ...(index >= 2 ? { fullMemoryPhases: true } : {}),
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
    // Run 42388664877 reached this complete journey at minute 39. Admit it
    // before ordinary backfill with its retained complete-owner placement forecast;
    // retain every phase and its original native process/test deadlines.
    placementReserveSeconds: 219.011,
    files: [DIRECT_LIGHT_DAWN_TEST_FILE],
    env: {},
  },
];

// These files retain one measured logical owner while bounding native lifetimes.
// The anchor's historical file cost covers the complete eighteen-test family.
export const DAWN_ORDINARY_FILE_FAMILIES = [
  {
    anchor: 'packages/three/src/__tests__/node-inputs.dawn.test.ts',
    children: [
      'packages/three/src/__tests__/node-optical-inputs.dawn.test.ts',
      'packages/three/src/__tests__/node-primitive-inputs.dawn.test.ts',
    ],
    additionalProcessReserveSeconds: 40,
  },
];

const dailyDeferred = new Set(coreDeferredFiles({ FORGEAX_CI_CORE_VALIDATION: '1' }));

export function dawnNativeConcurrency(environment, ordinaryWorkers) {
  const core = environment.FORGEAX_CI_CORE_VALIDATION;
  const lightweight = environment.FORGEAX_DAWN_LIGHTWEIGHT;
  return ordinaryWorkers === 2 && (core === '1' || core === '0') && core === lightweight ? 2 : 1;
}

export function dawnProfileGroup(group, environment) {
  // The daily memory qualification covers only the files that actually ran.
  // A full owner with additional files keeps the entire runner.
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
  // Modeling retains first start even beside a larger native reservation.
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

// Price the same two slots used by executeDawnGroups. An exclusive group
// drains both slots before it starts, and the ordinary child follows last.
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

// Retain most of the overlap as headroom for software-GPU contention. Full
// elapsed overlap otherwise over-packs ordinary files on historically slow hosts.
export function dawnNativeLaneReserve(groups, forecasts, concurrency) {
  const serial = dawnNativeLaneSeconds(groups, forecasts, 1);
  if (concurrency === 1) return serial;
  const paired = dawnNativeLaneSeconds(groups, forecasts, concurrency);
  return serial - Math.min(90, (serial - paired) / 4);
}
