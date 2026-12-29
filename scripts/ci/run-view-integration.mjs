import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { pnpmCommand } from '../lib/pnpm-command.mjs';
import {
  comparedCiInputs,
  engineWithoutViewRequired,
  unchangedModuleEdges,
} from './ci-input-changes.mjs';
import { isRetryableOutput, runBrowserCommand } from './run-browser-gate-with-retry.mjs';
import { collectViewBackendDiagnostics } from './view-backend-diagnostics.mjs';

const root = resolve(import.meta.dirname, '../..');
const candidate = process.argv.includes('--candidate');
const steps = [
  [
    'contracts',
    'pnpm',
    ['--dir', 'tools/view', 'install', '--frozen-lockfile', '--ignore-scripts'],
  ],
  ['prepare', 'pnpm', ['build:tools']],
  ['prepare', 'node', ['tools/forgeax-mcp/codex/build-app.mjs']],
  [
    'contracts',
    'node',
    ['node_modules/typescript/bin/tsc', '-p', 'tools/forgeax-mcp/tsconfig.json'],
  ],
  [
    'contracts',
    'node',
    [
      '--test',
      ...readdirSync(resolve(root, 'tools/forgeax-mcp/__tests__/app'))
        .filter((name) => name.endsWith('.test.mjs'))
        .map((name) => `tools/forgeax-mcp/__tests__/app/${name}`),
    ],
  ],
  ['contracts', 'node', ['tools/forgeax-mcp/test/local-plugin.mjs']],
  ['contracts', 'node', ['tools/view/scripts/verify-panel-observation.mjs']],
  ['contracts', 'node', ['tools/forgeax-mcp/test/frontend-startup.mjs']],
  ['contracts', 'node', ['tools/forgeax-mcp/test/runtime-import.mjs']],
  ['contracts', 'node', ['tools/forgeax-mcp/test/runtime-acceptance.mjs']],
  [
    'game3d',
    'node',
    [
      'tools/forgeax-mcp/test/app-browser.mjs',
      resolve(root, 'templates/game-3d'),
      resolve(root, 'artifacts/view-integration/mcp-app'),
    ],
  ],
  ['contracts', 'pnpm', ['exec', 'tsc', '--noEmit', '-p', 'tools/view-plugins/tsconfig.json']],
  ['contracts', 'node', ['--test', 'tools/view-plugins/modeling/__tests__/model.test.mjs']],
  [
    'contracts',
    'node',
    [
      '--test',
      'scripts/forgeax/__tests__/engine-view.test.mjs',
      'scripts/forgeax/__tests__/engine-stage.test.mjs',
    ],
  ],
  ['contracts', 'node', ['scripts/ci/verify-view-dependency-identity.mjs']],
  ['contracts', 'node', ['scripts/ci/verify-view-export-falsifier.mjs']],
  ['contracts', 'node', ['scripts/ci/verify-view-panels-falsifier.mjs']],
  [
    'diagnostic-pages',
    'node',
    ['tools/view/scripts/verify-diagnostic-pages-integration.mjs'],
    ...(process.env.CI === 'true' ? [{ FORGEAX_BROWSER_CI_LIGHTWEIGHT: '1' }] : []),
  ],
  ['diagnostic-texture', 'node', ['tools/view/scripts/verify-texture-preview-integration.mjs']],
  [
    'diagnostic-gpu-2d',
    'node',
    ['tools/view/scripts/verify-gpu-texture-preview.mjs'],
    { FORGEAX_EVIDENCE_DIR: resolve(root, 'artifacts/view-integration/gpu-texture-2d') },
  ],
  [
    'diagnostic-gpu-array',
    'node',
    ['tools/view/scripts/verify-gpu-texture-preview.mjs'],
    {
      FORGEAX_GPU_TEXTURE_ARRAY: '1',
      FORGEAX_EVIDENCE_DIR: resolve(root, 'artifacts/view-integration/gpu-texture-array'),
    },
  ],
  [
    'diagnostic-pack-authoring',
    'node',
    ['tools/view/scripts/verify-pack-authoring-integration.mjs'],
  ],
  ['diagnostic-pack-save', 'node', ['tools/view/scripts/verify-pack-save-reopen-integration.mjs']],
  ['engine-only', 'node', ['scripts/ci/verify-engine-without-view.mjs']],
];
if (!candidate)
  steps.unshift([
    'prepare',
    'python3',
    ['scripts/forgeax/check_submodule_pins.py', '--repo', root],
  ]);
const probes = [
  'verify-owner-surface-resize.mjs',
  'verify-page-plugin-lifecycle.mjs',
  'verify-engine-plugin-boundary.mjs',
  'verify-startup-boundaries.mjs',
  'verify-game3d-workspace.mjs',
  'verify-workspace-experience.mjs',
  'verify-resource-preview-lifecycle.mjs',
];
for (const probe of probes) {
  const owner =
    probe === 'verify-engine-plugin-boundary.mjs'
      ? 'plugin'
      : probe === 'verify-game3d-workspace.mjs'
        ? 'game3d-workspace'
        : probe === 'verify-workspace-experience.mjs'
          ? 'workspace'
          : probe === 'verify-resource-preview-lifecycle.mjs'
            ? 'workspace-resources'
            : 'lifecycle';
  steps.push([
    owner,
    'node',
    [`tools/view/scripts/${probe}`],
    ...(probe === 'verify-game3d-workspace.mjs'
      ? [{ FORGEAX_ENGINE_CHECKOUT: root, FORGEAX_LOCAL_ENGINE: '1' }]
      : []),
  ]);
}
// Both languages publish live. JavaScript also exercises cold snapshot recovery.
for (const language of ['js', 'ts'])
  for (const cold of language === 'js' ? [false, true] : [false]) {
    const output = resolve(
      root,
      `artifacts/view-integration/runtime-${language}/${cold ? 'cold' : 'live'}`,
    );
    const snapshot = cold
      ? resolve(root, `artifacts/view-integration/runtime-${language}/live/saved-content.json`)
      : '';
    steps.push([
      `runtime-${language}`,
      'node',
      ['tools/view/scripts/verify-runtime-content-engine.mjs'],
      {
        FORGEAX_ENGINE_CHECKOUT: root,
        FORGEAX_RUNTIME_PACK_LANGUAGE: language,
        FORGEAX_EVIDENCE_DIR: output,
        FORGEAX_RUNTIME_PACK_SNAPSHOT: snapshot,
      },
    ]);
  }
// Keep the complete Modeling journey last so no later replay inherits its GPU work.
steps.push(['modeling', 'node', ['tools/view-plugins/integration/verify-modeling.mjs']]);
const groups = [...new Set(steps.map(([owner]) => owner).filter((owner) => owner !== 'prepare'))];
// Keep the long plugin journey away from both POINT browser tails. Modeling
// is the last GPU owner on its lane.
const shards = [
  ['contracts', 'engine-only', 'workspace-resources', 'runtime-js'],
  ['game3d'],
  ['plugin', 'workspace', 'lifecycle', 'diagnostic-pack-save', 'diagnostic-gpu-array'],
  ['diagnostic-pages', 'modeling'],
  ['game3d-workspace'],
];
if (process.argv.includes('--list-shards')) {
  console.log(JSON.stringify(shards.map((_, index) => index)));
  process.exit(0);
}
if (process.argv.includes('--list-groups')) {
  console.log(JSON.stringify(groups));
  process.exit(0);
}
const groupIndex = process.argv.indexOf('--group');
const group = groupIndex === -1 ? undefined : process.argv[groupIndex + 1];
if (groupIndex !== -1 && !groups.includes(group))
  throw new Error(`unknown-view-integration-group:${group}`);
const shardIndex = process.argv.indexOf('--shard');
const shard = shardIndex === -1 ? undefined : Number(process.argv[shardIndex + 1]);
if (
  shardIndex !== -1 &&
  (!Number.isInteger(shard) || shards[shard] === undefined || group !== undefined)
)
  throw new Error(`unknown-view-integration-shard:${process.argv[shardIndex + 1]}`);
const selected = steps.filter(([owner]) => {
  if (owner === 'prepare') return true;
  if (shard !== undefined) return shards[shard].includes(owner);
  return (
    group === undefined ||
    owner === group ||
    (group === 'workspace' && owner === 'workspace-resources') ||
    (group === 'game3d' && owner === 'game3d-workspace')
  );
});
if (shard !== undefined) {
  const ownerOrder = new Map(shards[shard].map((owner, index) => [owner, index]));
  selected.sort(([left], [right]) => (ownerOrder.get(left) ?? -1) - (ownerOrder.get(right) ?? -1));
}
if (process.argv.includes('--dry-run')) {
  console.log(JSON.stringify(selected));
  process.exit(0);
}
const cacheOwners = new Set(['game3d', 'game3d-workspace', 'plugin', 'workspace']);
const sharedJobCache =
  candidate && shard === 1 ? process.env.FORGEAX_VIEW_JOB_BUILD_CACHE : undefined;
const localCache =
  candidate &&
  !sharedJobCache &&
  !process.env.FORGEAX_BUILD_CACHE_DIR &&
  selected.filter(([owner]) => cacheOwners.has(owner)).length > 1
    ? mkdtempSync(resolve(tmpdir(), 'view-ci-build-cache-'))
    : undefined;
const cache = sharedJobCache ?? localCache;
if (localCache !== undefined)
  process.once('exit', () => rmSync(localCache, { recursive: true, force: true }));

const comparison = candidate && shard !== undefined ? comparedCiInputs(root) : undefined;
for (const [owner, file, args, env = {}] of selected) {
  if (
    owner === 'engine-only' &&
    candidate &&
    shard !== undefined &&
    process.env.FORGEAX_CI_CORE_VALIDATION === '1' &&
    !engineWithoutViewRequired(comparison, (path) => unchangedModuleEdges(root, comparison, path))
  ) {
    console.log('[view] the change preserves the standalone Engine build boundary');
    continue;
  }
  const start = performance.now();
  const startedAt = Date.now();
  const viewProbe = args[0]?.startsWith('tools/view/scripts/verify-');
  const [command, ...prefix] =
    file === 'pnpm' ? pnpmCommand() : [file === 'node' ? process.execPath : file];
  const attempt = () =>
    runBrowserCommand(
      [
        command,
        ...prefix,
        ...(viewProbe ? [args[0].replace('tools/view/', ''), ...args.slice(1)] : args),
      ],
      {
        cwd: viewProbe ? resolve(root, 'tools/view') : root,
        label: owner,
        env: {
          ...process.env,
          ...env,
          ...(cache !== undefined && cacheOwners.has(owner)
            ? { FORGEAX_BUILD_CACHE_DIR: cache }
            : {}),
          FORGEAX_VIEW_ADDITIONAL_PAGES: '["rhi-debug","profiler","modularity-mri"]',
          FORGEAX_SKIP_HARNESS_SYNC: '1',
        },
      },
    );
  let result = await attempt();
  if (
    result.status !== 0 &&
    !result.cancelled &&
    isRetryableOutput('view-integration', result.output)
  ) {
    console.error(
      '::warning::View integration: the browser GPU process exited during this stage; retrying it once with a fresh browser',
    );
    result = await attempt();
  }
  console.log(
    JSON.stringify({
      stage: [file, ...args].join(' '),
      seconds: (performance.now() - start) / 1000,
      exitCode: result.status,
      signal: result.signal,
      candidate,
      owner,
    }),
  );
  if (result.status !== 0) {
    if (
      viewProbe ||
      args[0]?.startsWith('tools/view-plugins/integration/') ||
      args[0]?.startsWith('tools/view/scripts/verify-')
    ) {
      try {
        const files = collectViewBackendDiagnostics({
          probePid: result.pid,
          startedAt,
          outputDirectory: resolve(root, 'artifacts/view-integration', basename(args[0])),
        });
        console.error('View backend diagnostics:', files);
      } catch (error) {
        console.error('Unable to collect View backend diagnostics:', error.message);
      }
    }
    process.exit(result.status ?? 1);
  }
}
