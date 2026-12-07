import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  extractZipArchive,
  packOfflineEngineZip,
  runPnpm,
  tarExecutable,
} from './engine-offline-bundle.mjs';

const execute = promisify(execFile);

async function readArchiveEntry(archivePath, entryPath) {
  const { stdout } = await execute(tarExecutable(), ['-xOf', archivePath, entryPath], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** Read version, pinned pnpm, and template manifests directly from a sealed `@forgeax/engine` `.tgz`. */
export async function readEngineArchiveBundleInputs(archivePath, fallbackPnpmVersion) {
  const manifest = JSON.parse(await readArchiveEntry(archivePath, 'package/package.json'));
  const inventory = JSON.parse(
    await readArchiveEntry(archivePath, 'package/authoring/engine-authoring.json'),
  );
  const version = manifest.version;
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('offline-bundle-archive-version-missing');
  }
  const pnpmVersion = inventory.requirements?.pnpm ?? fallbackPnpmVersion;
  if (typeof pnpmVersion !== 'string' || pnpmVersion.length === 0) {
    throw new Error('offline-bundle-pnpm-version-missing');
  }
  const templateManifests = [];
  for (const template of inventory.templates ?? []) {
    const id = typeof template === 'string' ? template : template.id;
    const templateRoot =
      typeof template === 'string' ? `templates/${template}` : (template.root ?? `templates/${id}`);
    const pkgJson = JSON.parse(
      await readArchiveEntry(archivePath, `package/authoring/${templateRoot}/package.json`),
    );
    const workspaceYaml = await readArchiveEntry(
      archivePath,
      `package/authoring/${templateRoot}/pnpm-workspace.yaml`,
    );
    templateManifests.push({ id, manifest: pkgJson, workspaceYaml });
  }
  if (templateManifests.length === 0) {
    throw new Error('offline-bundle-templates-missing');
  }
  return { version, pnpmVersion, templateManifests };
}

async function countMatchingEntries(root, predicate) {
  let count = 0;
  let entries;
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = resolve(root, name);
    const info = await lstat(full);
    if (predicate(full, info)) count += 1;
    if (info.isDirectory() && !info.isSymbolicLink()) {
      count += await countMatchingEntries(full, predicate);
    }
  }
  return count;
}

async function runBundleLauncher(bundleRoot, launcherArgs, options = {}) {
  const env = { ...process.env, ...options.env };
  const execOptions = { maxBuffer: 64 * 1024 * 1024, ...options, env };
  if (process.platform === 'win32') {
    const comSpec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
    const launcher = resolve(bundleRoot, 'bin', 'forgeax.cmd');
    return execute(comSpec, ['/d', '/s', '/c', launcher, ...launcherArgs], execOptions);
  }
  return execute(resolve(bundleRoot, 'bin', 'forgeax'), launcherArgs, execOptions);
}

function parseTrailingJson(stdout) {
  const lines = stdout.trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {}
  }
  throw new Error(`offline-smoke-json-missing: ${stdout.slice(0, 400)}`);
}

/** Extract a portable offline `.zip` and verify zero-network project creation, check, test, typecheck, and build. */
export async function smokeTestOfflineEngineZip({ zipPath, expectedVersion }) {
  const workRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-smoke-'));
  try {
    const extractDir = resolve(workRoot, 'bundle');
    const emptyCache = resolve(workRoot, 'empty-cache');
    const gameDir = resolve(workRoot, 'smoke-empty');
    await Promise.all([
      mkdir(extractDir, { recursive: true }),
      mkdir(emptyCache, { recursive: true }),
    ]);
    await extractZipArchive(zipPath, extractDir);

    const topEntries = await readdir(extractDir);
    const bundleDirName =
      expectedVersion !== undefined ? `forgeax-engine-${expectedVersion}` : topEntries[0];
    if (!bundleDirName || !topEntries.includes(bundleDirName)) {
      throw new Error(`offline-smoke-bundle-root-missing: ${topEntries.join(', ')}`);
    }
    const bundleRoot = resolve(extractDir, bundleDirName);
    const metadata = JSON.parse(await readFile(resolve(bundleRoot, 'engine-bundle.json'), 'utf8'));
    if (expectedVersion !== undefined && metadata.engineVersion !== expectedVersion) {
      throw new Error(
        `offline-smoke-version-mismatch: ${metadata.engineVersion} !== ${expectedVersion}`,
      );
    }

    const symlinks = await countMatchingEntries(
      resolve(bundleRoot, 'runtime/node_modules'),
      (_, i) => i.isSymbolicLink(),
    );
    if (symlinks !== 0) throw new Error(`offline-smoke-symlinks-found: ${symlinks}`);

    const viewMaps = await countMatchingEntries(
      resolve(bundleRoot, 'runtime/node_modules/@forgeax/engine/authoring/tools/view'),
      (full) => full.endsWith('.map'),
    );
    if (viewMaps !== 0) throw new Error(`offline-smoke-view-maps-found: ${viewMaps}`);

    const offlineEnv = {
      XDG_CACHE_HOME: emptyCache,
      npm_config_offline: 'true',
      CI: 'true',
    };

    const created = parseTrailingJson(
      (
        await runBundleLauncher(
          bundleRoot,
          ['project', 'new', gameDir, '--template', 'empty', '--json'],
          { env: offlineEnv },
        )
      ).stdout,
    );
    if (created.ok !== true) throw new Error('offline-smoke-project-new-failed');

    const workspaceYaml = await readFile(resolve(gameDir, 'pnpm-workspace.yaml'), 'utf8');
    if (!/^storeDir:/m.test(workspaceYaml)) {
      throw new Error('offline-smoke-storedir-missing');
    }

    const checked = parseTrailingJson(
      (
        await runBundleLauncher(bundleRoot, ['project', 'check', '--json'], {
          cwd: gameDir,
          env: offlineEnv,
        })
      ).stdout,
    );
    if (checked.ok !== true) throw new Error('offline-smoke-project-check-failed');

    const tested = parseTrailingJson(
      (
        await runBundleLauncher(bundleRoot, ['project', 'test', '--json'], {
          cwd: gameDir,
          env: offlineEnv,
        })
      ).stdout,
    );
    if (tested.ok !== true) throw new Error('offline-smoke-project-test-failed');

    await runPnpm(metadata.pnpm, ['run', 'typecheck'], { cwd: gameDir, env: offlineEnv });

    const built = parseTrailingJson(
      (
        await runBundleLauncher(bundleRoot, ['project', 'build', '--json'], {
          cwd: gameDir,
          env: offlineEnv,
        })
      ).stdout,
    );
    if (built.ok !== true) throw new Error('offline-smoke-project-build-failed');

    return {
      ok: true,
      version: metadata.engineVersion,
      platform: metadata.platform,
      arch: metadata.arch,
      symlinks,
      viewMaps,
      artifactCount: built.value?.artifactCount ?? null,
    };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

function cliValue(args, name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const smokeZip = cliValue(args, '--smoke-zip');
  if (smokeZip !== undefined) {
    const smoke = await smokeTestOfflineEngineZip({
      zipPath: resolve(smokeZip),
      expectedVersion: cliValue(args, '--version'),
    });
    process.stdout.write(`${JSON.stringify(smoke)}\n`);
    return;
  }

  const archive = cliValue(args, '--archive');
  const output = cliValue(args, '--output');
  if (!archive || !output) {
    throw new Error(
      'usage: pack-offline-zip-from-tgz.mjs --archive <tgz> --output <dir> [--pnpm-version <ver>] [--smoke] | --smoke-zip <zip> [--version <ver>]',
    );
  }
  const archivePath = resolve(archive);
  const outputDir = resolve(output);
  const fallbackPnpm = cliValue(args, '--pnpm-version');
  const { version, pnpmVersion, templateManifests } = await readEngineArchiveBundleInputs(
    archivePath,
    fallbackPnpm,
  );
  const zipName = `forgeax-engine-${version}-${process.platform}-${process.arch}.zip`;
  const destination = resolve(outputDir, zipName);
  const bundle = await packOfflineEngineZip({
    engineArchive: archivePath,
    templateManifests,
    destination,
    version,
    pnpmVersion,
  });
  const checksumPath = `${destination}.sha256`;
  await writeFile(checksumPath, `${bundle.sha256}  ${basename(destination)}\n`);

  let smoke;
  if (args.includes('--smoke')) {
    smoke = await smokeTestOfflineEngineZip({ zipPath: destination, expectedVersion: version });
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, version, ...bundle, checksumPath, ...(smoke ? { smoke } : {}) })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
