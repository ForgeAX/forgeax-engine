// Run app typecheck with machine-adaptive concurrency.
// Each app's `typecheck` is a cold `tsc --noEmit` (~1.5GB peak, no incremental
// reuse), so `pnpm --parallel` (unbounded) thrashes swap on low-RAM machines.
// Pick a concurrency that fits both core count and a conservative RAM budget.

import { spawnSync } from 'node:child_process';
import { BEVY_CORE_SUBSET_IDS, bevySmokeApps } from './bevy-demo.mjs';
import { pnpmCommand } from './lib/pnpm-command.mjs';
import { runnerResources, workspaceConcurrency } from './lib/runner-resources.mjs';

const { cpus, memoryBytes, containerized } = runnerResources();
const totalGB = Math.ceil(memoryBytes / 1024 ** 3);
const coreSubset = process.argv.includes('--core-subset');

// Use cgroup quota for CPU containers; direct CVM runners retain their host
// resource values.
const auto = workspaceConcurrency({ cpus, memoryBytes, reserveGB: 2, workerGB: 2 });

// Explicit override wins, e.g. FORGEAX_TYPECHECK_CONCURRENCY=1 on a busy laptop.
const n = process.env.FORGEAX_TYPECHECK_CONCURRENCY ?? String(auto);

// On PR core validation, typecheck a curated subset of representative apps
// covering every engine feature, showcase, water, preview and Bevy subsystem;
// Nightly runs full typecheck across every workspace app.
const CORE_NON_BEVY_TYPECHECK_APPS = [
  './apps/preview',
  './apps/hello/triangle',
  './apps/hello/gltf',
  './apps/hello/skin',
  './apps/hello/fbx-skin',
  './apps/hello/custom-shader',
  './apps/hello/compressed-texture',
  './apps/hello/bloom',
  './apps/hello/ssr',
  './apps/hello/taa',
  './apps/hello/physics',
  './apps/hello/audio',
  './apps/hello/multithreaded-execution',
  './apps/learn-render/5.advanced-lighting/3.3.csm',
  './apps/learn-render/5.advanced-lighting/8.deferred-shading',
  './apps/learn-render/6.pbr/4.transmission-refraction',
  './apps/showcase/tide-gate-09',
  './apps/water/water-mesh',
];

const filterArgs = coreSubset
  ? [
      ...CORE_NON_BEVY_TYPECHECK_APPS,
      ...bevySmokeApps(process.cwd())
        .filter((app) => BEVY_CORE_SUBSET_IDS.has(app.spec.id))
        .map((app) => app.pkg.name),
    ]
  : ['./apps/**'];

console.error(
  `[typecheck] ${totalGB.toFixed(0)}GB / ${cpus} cpu (${containerized ? 'cgroup' : 'host'}) -> --workspace-concurrency=${n}${coreSubset ? ` (core-subset, ${filterArgs.length} representative apps)` : ''}`,
);

const [manager, ...managerArgs] = pnpmCommand();
const r = spawnSync(
  manager,
  [
    ...managerArgs,
    '-r',
    ...filterArgs.flatMap((selector) => ['--filter', selector]),
    `--workspace-concurrency=${n}`,
    '--no-sort',
    'run',
    'typecheck',
  ],
  { stdio: 'inherit', shell: false },
);

process.exit(r.status ?? 1);
