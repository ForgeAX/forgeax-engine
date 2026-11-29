#!/usr/bin/env node
// Transport is optional. The source checkout and existing build commands own inputs.
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBrowserGlueAsset } from '../../packages/wgpu-wasm/scripts/prepare-browser-glue.mjs';
import { verifyProvenance } from '../../packages/wgpu-wasm/scripts/provenance.mjs';
import { appPackages } from '../build-task-cache.mjs';
import { runBrowserCommand } from './run-browser-gate-with-retry.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// Producer profiles bind exact compiler bytes, not merely a common Rust source key.
export async function restoreShaderCompiler(root, compiler) {
  await verifyProvenance({ pkgDirectory: compiler });
  const destination = join(root, 'packages/wgpu-wasm/pkg');
  rmSync(destination, { recursive: true, force: true });
  cpSync(compiler, destination, { recursive: true });
  await prepareBrowserGlueAsset(
    join(destination, 'wgpu_wasm.js'),
    join(root, 'packages/wgpu-wasm/dist/wgpu_wasm_glue.bytes'),
  );
}

export async function prepareInputs({
  restore,
  rebuild,
  verify,
  publish,
  recover = async () => {},
  restoreOnly = false,
  now = Date.now,
}) {
  const start = now();
  let source = 'build';
  try {
    if (await restore()) {
      await verify('restore');
      await publish();
      source = 'artifact';
    }
  } catch (error) {
    if (error.cancelled) throw error;
    console.warn(`[ci-inputs] acceleration unavailable: ${error.message}; rebuilding from source`);
  }
  const restoreMs = now() - start;
  if (source === 'build') {
    await recover();
    if (!restoreOnly) {
      await rebuild();
      await verify('build');
    }
  }
  const receipt = {
    source: source === 'build' && restoreOnly ? 'pending' : source,
    restoreMs: restoreOnly ? now() - start : restoreMs,
    buildMs: source === 'build' && !restoreOnly ? now() - start - restoreMs : 0,
  };
  console.log(`[ci-inputs] ${JSON.stringify(receipt)}`);
  return receipt;
}

// The artifact contract owns source-recovery scope as well as transfer scope.
// Explicit app roots prevent one missing archive from rebuilding every demo.
export function sourceAppBuilds(root, consumer) {
  const roots = consumer.sourceAppRoots;
  if (
    !Array.isArray(roots) ||
    roots.length === 0 ||
    roots.some(
      (value) =>
        typeof value !== 'string' ||
        !value.startsWith('apps/') ||
        value.split('/').some((part) => !part || part === '.' || part === '..'),
    )
  )
    throw new Error('app artifact consumer requires valid sourceAppRoots');
  const apps = appPackages(root).map((app) => app.relativeDirectory.replaceAll('\\', '/'));
  const matches = (app, prefix) => app === prefix || app.startsWith(`${prefix}/`);
  for (const prefix of roots) {
    if (!apps.some((app) => matches(app, prefix)))
      throw new Error(`source app root has no buildable apps: ${prefix}`);
  }
  return { roots, apps: apps.filter((app) => roots.some((prefix) => matches(app, prefix))) };
}

export async function main(
  argv = process.argv.slice(2),
  { root = ROOT, runCommand = runBrowserCommand } = {},
) {
  const options = {};
  const allowed = new Set([
    '--consumer',
    '--artifact-ids',
    '--core-artifact-ids',
    '--shared-artifact-id',
    '--input-fingerprint',
    '--mode',
    '--retained-core',
  ]);
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || argv[i + 1] === undefined)
      throw new Error(`invalid option: ${argv[i]}`);
    options[argv[i].slice(2)] = argv[i + 1];
  }
  const mode = options.mode ?? 'auto';
  if (!['auto', 'restore', 'build'].includes(mode)) throw new Error(`invalid mode: ${mode}`);
  const carriesCore = options['retained-core'] === 'true';
  if (carriesCore && mode !== 'build')
    throw new Error('retained core is only valid during source recovery');
  const contract = JSON.parse(readFileSync(join(root, 'scripts/ci/build-artifact-contract.json')));
  const consumer = options.consumer;
  const classes = contract.consumers[consumer]?.requiredArtifactClasses;
  if (!classes) throw new Error(`unknown CI input consumer: ${consumer}`);
  const needsApps = classes.some((name) => name.startsWith('app-dist-'));
  const needsShared = needsApps || classes.some((name) => name.startsWith('shared-'));
  const sourceApps =
    needsApps || contract.consumers[consumer].sourceAppRoots
      ? sourceAppBuilds(root, contract.consumers[consumer])
      : undefined;
  const stage = mkdtempSync(join(tmpdir(), 'forgeax-ci-inputs-'));
  const invoke = async (
    args,
    { timeoutMs = 20 * 60_000, env = process.env, nodeArgs = [] } = {},
  ) => {
    const result = await runCommand([process.execPath, ...nodeArgs, ...args], {
      cwd: root,
      env,
      timeoutMs,
      label: `ci-inputs consumer=${consumer} command=${args[0]}`,
    });
    if (result.status !== 0) {
      const error = new Error(`CI input preparation failed: ${result.failure}`);
      error.cancelled = result.cancelled || [130, 143].includes(result.status);
      throw error;
    }
  };
  const shared = 'shared-app-inputs';
  let coreRestored = false;
  let coreRetained = false;
  let sharedRestored = false;
  let sharedRetained = false;
  const publishOutputs = async (families) => {
    // Only generated output roots cross the staging boundary; never overlay source.
    const copyOutputs = (directory) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = join(directory, entry.name);
        if (
          entry.name === 'dist' ||
          entry.name === 'pkg' ||
          path === join(stage, 'packages/preview/assets/canonical-kit')
        ) {
          const destination = join(root, path.slice(stage.length + 1));
          rmSync(destination, { recursive: true, force: true });
          cpSync(path, destination, { recursive: true });
        } else copyOutputs(path);
      }
    };
    for (const family of families)
      if (existsSync(join(stage, family))) copyOutputs(join(stage, family));
    // Source-mode tests import generated Three programs; the verified Core
    // ships the identical publications as ESM entries in the package dist.
    if (existsSync(join(stage, 'packages/three/dist'))) {
      await invoke(['packages/three/scripts/build-materials.mjs'], {
        env: { ...process.env, FORGEAX_THREE_PROGRAM_INPUT: join(root, 'packages/three/dist') },
      });
    }
  };
  const readSharedInput = async (inputRoot, restored) => {
    const manifest = JSON.parse(readFileSync(join(inputRoot, shared, 'manifest.json')));
    if (restored && manifest.inputFingerprint !== options['input-fingerprint'])
      throw new Error(
        `shared input fingerprint mismatch: consumer=${consumer} expected=${options['input-fingerprint']} observed=${manifest.inputFingerprint}`,
      );
    const compiler = join(inputRoot, shared, 'compiler');
    if (existsSync(compiler)) await verifyProvenance({ pkgDirectory: compiler });
    return manifest;
  };
  const publishSharedInput = async () => {
    const compiler = join(stage, shared, 'compiler');
    if (existsSync(compiler)) await restoreShaderCompiler(root, compiler);
    rmSync(join(root, shared), { recursive: true, force: true });
    cpSync(join(stage, shared), join(root, shared), { recursive: true });
  };
  const verifyCore = (inputRoot) =>
    invoke([
      'scripts/ci/verify-build-artifact-input.mjs',
      '--consumer',
      consumer,
      '--root',
      inputRoot,
      '--transfer-artifact',
      'core-build',
    ]);
  try {
    if (existsSync(join(root, '.gitmodules'))) {
      // Persistent Runners may retain existing source at an older gitlink.
      // Synchronize both public owners before comparing artifact provenance.
      await invoke(['scripts/ci/prepare-source-checkout.mjs']);
    }
    const receipt = await prepareInputs({
      restoreOnly: mode === 'restore',
      restore: async () => {
        if (mode === 'build') return false;
        if (!options['artifact-ids'] || (needsShared && !options['shared-artifact-id'])) {
          console.warn(
            `[ci-inputs] consumer=${consumer} acceleration unavailable: ${
              !options['artifact-ids'] ? 'missing build artifact IDs' : 'missing shared artifact ID'
            }; rebuilding from source`,
          );
        }
        if (!options['artifact-ids'] && !(needsShared && options['shared-artifact-id']))
          return false;
        if (!/^[0-9a-f]{40}$/.test(process.env.EXPECTED_PRODUCT_SHA ?? ''))
          throw new Error('exact product SHA is required before using acceleration');
        const env = {
          ...process.env,
          FORGEAX_ARTIFACT_EXPECTED_SHA: process.env.EXPECTED_PRODUCT_SHA,
        };
        // Independent archives use disjoint staging paths. Start both within
        // the upstream 120-second bound: serial transfer consumed the shared
        // archive's budget and forced a full app rebuild in run 37078788317.
        const deadline = Date.now() + 120_000;
        const transfers = await Promise.allSettled(
          [
            ...(options['artifact-ids'] ? [[options['artifact-ids'], stage]] : []),
            ...(needsShared && options['shared-artifact-id']
              ? [[options['shared-artifact-id'], join(stage, 'shared-app-inputs-transfer')]]
              : []),
          ].map(async ([ids, path]) => {
            const timeoutMs = deadline - Date.now();
            if (timeoutMs <= 0) throw new Error('artifact acceleration budget exhausted');
            await invoke(
              [
                'scripts/ci/download-artifact-with-retry.mjs',
                '--artifact-ids',
                ids,
                '--path',
                path,
                // Leave time for a fresh route inside the shared wall deadline.
                '--idle-timeout-ms',
                '25000',
              ],
              { timeoutMs, env },
            );
            if (path === stage) coreRestored = true;
            else {
              await invoke(['scripts/ci/unpack-shared-app-inputs.mjs', '--root', stage]);
              sharedRestored = true;
            }
          }),
        );
        // Drain every writer before verification, recovery or stage deletion.
        // Cancellation takes precedence over an acceleration miss.
        const failure =
          transfers.find((result) => result.status === 'rejected' && result.reason.cancelled) ??
          transfers.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
        return coreRestored && (!needsShared || sharedRestored);
      },
      verify: async (source) => {
        const inputRoot = source === 'restore' ? stage : root;
        const manifest = needsShared
          ? await readSharedInput(inputRoot, source === 'restore')
          : null;
        await invoke([
          'scripts/ci/verify-build-artifact-input.mjs',
          '--consumer',
          consumer,
          '--root',
          inputRoot,
          ...(manifest ? ['--input-fingerprint', manifest.inputFingerprint] : []),
        ]);
      },
      publish: async () => {
        await publishOutputs(['packages', ...(needsApps ? ['apps'] : [])]);
        if (needsShared) await publishSharedInput();
      },
      recover: async () => {
        if (mode === 'build' && needsShared && existsSync(join(root, shared, 'manifest.json'))) {
          try {
            const manifest = await readSharedInput(root, true);
            await invoke([
              'scripts/ci/verify-build-artifact-input.mjs',
              '--consumer',
              consumer,
              '--root',
              root,
              '--input-fingerprint',
              manifest.inputFingerprint,
              '--transfer-artifact',
              'shared-app-inputs',
            ]);
            sharedRetained = true;
          } catch (error) {
            if (error.cancelled) throw error;
            console.warn(`[ci-inputs] retained shared input unavailable: ${error.message}`);
          }
        }
        if (coreRestored) {
          // Preserve the exact-source Core transfer when only shared inputs fail.
          try {
            await verifyCore(stage);
            await publishOutputs(['packages']);
            coreRetained = !needsApps;
          } catch (error) {
            if (error.cancelled) throw error;
            console.warn(`[ci-inputs] core recovery unavailable: ${error.message}`);
          }
        }
        if (sharedRestored) {
          try {
            const manifest = await readSharedInput(stage, true);
            await invoke([
              'scripts/ci/verify-build-artifact-input.mjs',
              '--consumer',
              consumer,
              '--root',
              stage,
              '--input-fingerprint',
              manifest.inputFingerprint,
              '--transfer-artifact',
              'shared-app-inputs',
            ]);
            await publishSharedInput();
            sharedRetained = true;
          } catch (error) {
            if (error.cancelled) throw error;
            console.warn(`[ci-inputs] shared recovery unavailable: ${error.message}`);
          }
        }
        rmSync(stage, { recursive: true, force: true });
      },
      rebuild: async () => {
        if (needsApps) {
          // A failed app transfer must not discard the independently usable
          // core/shared inputs. Apply their existing verification before reuse.
          await main(
            [
              '--consumer',
              'app-shard',
              '--artifact-ids',
              options['core-artifact-ids'] ?? '',
              '--shared-artifact-id',
              options['shared-artifact-id'] ?? '',
              '--input-fingerprint',
              options['input-fingerprint'] ?? '',
              '--mode',
              mode,
            ],
            { root, runCommand },
          );
          const family = contract.shardFamilies.find((entry) => entry.id === 'app-dist');
          for (const [index, className] of family.members.entries()) {
            if (!classes.includes(className)) continue;
            const output = mkdtempSync(join(tmpdir(), 'forgeax-ci-app-shard-'));
            try {
              await invoke([
                'scripts/ci/build-app-shard.mjs',
                '--root',
                root,
                '--shard-count',
                String(family.members.length),
                '--shard-index',
                String(index),
                '--output-dir',
                output,
                '--shared-input-manifest',
                `${shared}/manifest.json`,
                // This heavy app is built by its owning smoke, as in the producers.
                '--omit-transfer-app',
                'learn-render/3.model-loading/1.model-loading',
                '--skip-build-app',
                'learn-render/3.model-loading/1.model-loading',
                ...sourceApps.apps.flatMap((app) => ['--app', app.slice('apps/'.length)]),
                '--retain-artifact-only',
              ]);
            } finally {
              rmSync(output, { recursive: true, force: true });
            }
          }
          // Match restored artifact layout. The next workflow step expands
          // only this consumer's app roots, not every demo in the repository.
          return;
        } else {
          if (carriesCore) await verifyCore(root);
          if (!coreRetained && !carriesCore) {
            for (const owner of ['wgpu-wasm', 'fbx', 'codec', 'ui-blitz'])
              await invoke([`packages/${owner}/scripts/ensure-wasm.mjs`]);
            await invoke(['scripts/build.mjs', '--packages-only']);
          }
          if (!needsShared) return;
          if (!sharedRetained)
            await invoke([
              'scripts/ci/build-shared-app-inputs.mjs',
              '--root',
              root,
              '--out',
              shared,
              '--catalog-only',
            ]);
          // App producers build their own shader manifests from the catalog.
          if (consumer === 'app-shard') return;
        }
        await invoke([
          'scripts/ci/materialize-app-shader-manifests.mjs',
          '--root',
          root,
          '--shared-input-manifest',
          `${shared}/manifest.json`,
          ...(sourceApps?.roots ?? []).flatMap((app) => ['--app-root', app]),
        ]);
      },
    });
    return mode === 'restore' ? { ...receipt, retainedCore: coreRetained } : receipt;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((receipt) => {
      if (process.env.GITHUB_OUTPUT)
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `needs-build=${receipt.source === 'pending'}\nretained-core=${receipt.retainedCore === true}\n`,
        );
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = error.cancelled ? 130 : 1;
    });
}
