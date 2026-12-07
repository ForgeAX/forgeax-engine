import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fetchWithRetry, sha256 } from './engine-package-lib.mjs';

const execute = promisify(execFile);

function win32ComSpec() {
  return process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
}

/** Use Windows's built-in bsdtar so Git Bash MSYS2 tar never misparses `D:\` paths. */
export function tarExecutable() {
  if (process.platform !== 'win32') return 'tar';
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  return resolve(systemRoot, 'System32', 'tar.exe');
}

async function matchesDirectPnpmVersion(pnpmVersion, env) {
  try {
    const { stdout } =
      process.platform === 'win32'
        ? await execute(win32ComSpec(), ['/d', '/s', '/c', 'pnpm', '--version'], { env })
        : await execute('pnpm', ['--version'], { env });
    return stdout.trim() === pnpmVersion;
  } catch {
    return false;
  }
}

/** Run pnpm at the requested pinned version across Linux, macOS, and Windows. */
export async function runPnpm(pnpmVersion, pnpmArgs, options = {}) {
  const env = { ...process.env, CI: process.env.CI ?? 'true', ...options.env };
  const execOptions = { maxBuffer: 64 * 1024 * 1024, ...options, env };
  if (await matchesDirectPnpmVersion(pnpmVersion, env)) {
    if (process.platform === 'win32') {
      return execute(win32ComSpec(), ['/d', '/s', '/c', 'pnpm', ...pnpmArgs], execOptions);
    }
    return execute('pnpm', pnpmArgs, execOptions);
  }
  const packageManager = `pnpm@${pnpmVersion}`;
  if (process.platform === 'win32') {
    const corepackCli = resolve(
      dirname(process.execPath),
      'node_modules/corepack/dist/corepack.js',
    );
    return execute(process.execPath, [corepackCli, packageManager, ...pnpmArgs], execOptions);
  }
  return execute('corepack', [packageManager, ...pnpmArgs], execOptions);
}

function offlineBundleReadme(version) {
  return [
    `# ForgeAX Engine ${version} (Portable Offline Bundle)`,
    '',
    'This archive contains the complete ForgeAX Engine runtime, CLI, and an offline pnpm store.',
    'Extract it to any directory and run the bundled `forgeax` launcher without internet access.',
    '',
    '## Quick start',
    '',
    'macOS / Linux:',
    '',
    '```sh',
    './bin/forgeax project new ../my-game --template game-3d',
    'cd ../my-game',
    'pnpm dev',
    '```',
    '',
    'Windows (cmd / PowerShell):',
    '',
    '```bat',
    '.\\bin\\forgeax.cmd project new ..\\my-game --template game-3d',
    'cd ..\\my-game',
    'pnpm dev',
    '```',
    '',
    '## Directory layout',
    '',
    '- `bin/`: `forgeax` / `forgeax.cmd` entrypoints (automatically enable the bundled offline store).',
    '- `runtime/`: self-contained `@forgeax/engine` runtime installation.',
    '- `store/`: offline pnpm content-addressable store and resolved template lockfiles.',
    '- `engine-bundle.json`: bundle version, platform, and offline store metadata.',
    '',
  ].join('\n');
}

function posixLauncher() {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'SOURCE="$0"',
    'while [ -L "$SOURCE" ]; do',
    '  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"',
    '  SOURCE="$(readlink "$SOURCE")"',
    '  case "$SOURCE" in /*) ;; *) SOURCE="$DIR/$SOURCE" ;; esac',
    'done',
    'ROOT="$(cd -P "$(dirname "$SOURCE")/.." && pwd)"',
    'export FORGEAX_ENGINE_OFFLINE_BUNDLE="$ROOT"',
    'export FORGEAX_DISABLE_UPDATE_CHECK=1',
    'exec node "$ROOT/runtime/node_modules/@forgeax/engine/dist/bin/forgeax.mjs" "$@"',
    '',
  ].join('\n');
}

function windowsLauncher() {
  return [
    '@echo off',
    'setlocal',
    'for %%I in ("%~dp0..") do set "ROOT=%%~fI"',
    'set "FORGEAX_ENGINE_OFFLINE_BUNDLE=%ROOT%"',
    'set "FORGEAX_DISABLE_UPDATE_CHECK=1"',
    'node "%ROOT%\\runtime\\node_modules\\@forgeax\\engine\\dist\\bin\\forgeax.mjs" %*',
    '',
  ].join('\r\n');
}

async function startSealedEngineRegistry(engineArchivePath, version, upstreamRegistry) {
  const archiveBytes = await readFile(engineArchivePath);
  const { stdout } = await execute(tarExecutable(), [
    '-xOf',
    engineArchivePath,
    'package/package.json',
  ]);
  const manifest = JSON.parse(stdout);
  const tarballPath = `/@forgeax/engine/-/engine-${version}.tgz`;
  const shasum = createHash('sha1').update(archiveBytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;

  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent((request.url ?? '/').split('?')[0]);
      if (path === '/@forgeax/engine' || path === '/@forgeax%2fengine') {
        const { port } = server.address();
        const body = JSON.stringify({
          name: '@forgeax/engine',
          'dist-tags': { latest: version },
          versions: {
            [version]: {
              ...manifest,
              dist: {
                tarball: `http://127.0.0.1:${port}${tarballPath}`,
                shasum,
                integrity,
              },
            },
          },
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(body);
        return;
      }
      if (path === tarballPath) {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': archiveBytes.length,
        });
        response.end(archiveBytes);
        return;
      }
      const upstream = await fetchWithRetry(`${upstreamRegistry}${request.url}`);
      const payload = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
        'content-length': payload.length,
      });
      response.end(payload);
    } catch (error) {
      if (!response.headersSent) response.writeHead(502);
      response.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise((ready, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', ready);
  });
  return {
    port: server.address().port,
    close: () =>
      new Promise((accept, reject) =>
        server.close((error) => (error === undefined ? accept() : reject(error))),
      ),
  };
}

async function createZipWithPython(parentDir, entryName, destination) {
  const script = [
    'import os, sys, zipfile',
    'parent, entry, dest = sys.argv[1], sys.argv[2], sys.argv[3]',
    'root = os.path.join(parent, entry)',
    'with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '  for dirpath, _, filenames in os.walk(root):',
    '    for name in filenames:',
    '      full = os.path.join(dirpath, name)',
    '      arc = os.path.relpath(full, parent).replace(os.sep, "/")',
    '      info = zipfile.ZipInfo.from_file(full, arc)',
    '      info.compress_type = zipfile.ZIP_DEFLATED',
    '      info.external_attr = (os.stat(full).st_mode & 0xFFFF) << 16',
    '      with open(full, "rb") as fh:',
    '        zf.writestr(info, fh.read())',
  ].join('\n');
  await execute('python3', ['-c', script, parentDir, entryName, destination], {
    cwd: parentDir,
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function createZipArchive(parentDir, entryName, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await rm(destination, { force: true });
  if (process.platform === 'win32') {
    try {
      await execute(tarExecutable(), ['-a', '-c', '-f', destination, entryName], {
        cwd: parentDir,
        maxBuffer: 64 * 1024 * 1024,
      });
      return;
    } catch {
      await execute(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${resolve(parentDir, entryName).replaceAll("'", "''")}' -DestinationPath '${destination.replaceAll("'", "''")}' -CompressionLevel Optimal -Force`,
        ],
        { cwd: parentDir, maxBuffer: 64 * 1024 * 1024 },
      );
      return;
    }
  }
  try {
    await execute('zip', ['-q', '-r', '-6', destination, entryName], {
      cwd: parentDir,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await createZipWithPython(parentDir, entryName, destination);
  }
}

/** Extract a `.zip` archive into `destinationDir` across Linux, macOS, and Windows. */
export async function extractZipArchive(zipPath, destinationDir) {
  await mkdir(destinationDir, { recursive: true });
  if (process.platform === 'win32') {
    try {
      await execute(tarExecutable(), ['-xf', zipPath, '-C', destinationDir], {
        maxBuffer: 64 * 1024 * 1024,
      });
      return;
    } catch {
      await execute(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${zipPath.replaceAll("'", "''")}' -DestinationPath '${destinationDir.replaceAll("'", "''")}' -Force`,
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      return;
    }
  }
  try {
    await execute('unzip', ['-q', zipPath, '-d', destinationDir], { maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const script = [
      'import os, sys, zipfile',
      'src, dst = sys.argv[1], sys.argv[2]',
      'with zipfile.ZipFile(src) as zf:',
      '  for info in zf.infolist():',
      '    out = zf.extract(info, dst)',
      '    mode = info.external_attr >> 16',
      '    if mode and not info.is_dir():',
      '      os.chmod(out, mode & 0o777)',
    ].join('\n');
    await execute('python3', ['-c', script, zipPath, destinationDir], {
      maxBuffer: 64 * 1024 * 1024,
    });
  }
}

/**
 * Package a single self-contained, symlink-free portable offline `.zip` archive
 * built from a sealed `@forgeax/engine` tarball and pre-populated pnpm store.
 */
export async function packOfflineEngineZip({
  engineArchive,
  templateManifests,
  pnpmStoreDir,
  destination,
  version,
  pnpmVersion,
  upstreamRegistry = 'https://registry.npmjs.org',
  platform = process.platform,
  arch = process.arch,
}) {
  const workRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-offline-zip-'));
  const bundleName = `forgeax-engine-${version}`;
  const bundleRoot = resolve(workRoot, bundleName);
  const binDir = resolve(bundleRoot, 'bin');
  const runtimeDir = resolve(bundleRoot, 'runtime');
  const storeRoot = resolve(bundleRoot, 'store');
  const storePnpmDir = resolve(storeRoot, 'pnpm');
  const storeLocksDir = resolve(storeRoot, 'locks');
  const metadataCacheDir = resolve(workRoot, '.pnpm-metadata-cache');
  const packageManager = `pnpm@${pnpmVersion}`;
  const registry = await startSealedEngineRegistry(engineArchive, version, upstreamRegistry);

  try {
    await Promise.all([
      mkdir(binDir, { recursive: true }),
      mkdir(runtimeDir, { recursive: true }),
      mkdir(storePnpmDir, { recursive: true }),
      mkdir(storeLocksDir, { recursive: true }),
    ]);

    if (pnpmStoreDir !== undefined) {
      await cp(pnpmStoreDir, storePnpmDir, { recursive: true });
    }

    const engineArchiveSha256 = sha256(await readFile(engineArchive));

    // Install a self-contained, symlink-free hoisted runtime inside `runtime/`
    // so extracting the zip works identically on Windows, macOS, and Linux.
    await writeFile(
      resolve(runtimeDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@forgeax/engine-portable-runtime',
          version,
          private: true,
          packageManager,
          dependencies: { '@forgeax/engine': version },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      resolve(runtimeDir, 'pnpm-workspace.yaml'),
      [
        'nodeLinker: hoisted',
        'packageImportMethod: copy',
        'enableGlobalVirtualStore: false',
        'ignoreScripts: true',
        '',
      ].join('\n'),
    );
    await runPnpm(
      pnpmVersion,
      [
        'install',
        '--no-frozen-lockfile',
        '--ignore-scripts',
        '--child-concurrency=1',
        '--registry',
        `http://127.0.0.1:${registry.port}`,
        '--store-dir',
        storePnpmDir,
      ],
      {
        cwd: runtimeDir,
        env: { XDG_CACHE_HOME: metadataCacheDir },
      },
    );

    // Resolve final template lockfiles and ensure every template dependency is
    // present in `store/pnpm` against the sealed `@forgeax/engine` archive so
    // `forgeax project new` can run `pnpm install --frozen-lockfile --offline`.
    const templatesWorkDir = resolve(workRoot, 'templates');
    for (const { id, manifest, workspaceYaml } of templateManifests) {
      const templateDir = resolve(templatesWorkDir, id);
      await mkdir(templateDir, { recursive: true });
      await writeFile(
        resolve(templateDir, 'package.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
      await writeFile(resolve(templateDir, 'pnpm-workspace.yaml'), workspaceYaml);
      await runPnpm(
        pnpmVersion,
        [
          'install',
          '--no-frozen-lockfile',
          '--ignore-scripts',
          '--child-concurrency=1',
          '--registry',
          `http://127.0.0.1:${registry.port}`,
          '--store-dir',
          storePnpmDir,
        ],
        {
          cwd: templateDir,
          env: { XDG_CACHE_HOME: metadataCacheDir },
        },
      );
      await cp(
        resolve(templateDir, 'pnpm-lock.yaml'),
        resolve(storeLocksDir, `${id}.pnpm-lock.yaml`),
      );
      await rm(resolve(templateDir, 'node_modules'), { recursive: true, force: true });
    }

    // Remove pnpm virtual-store hardlink caches (`links/`, `projects/`) inside the store
    // before zipping so zip archives do not duplicate every file in `files/`.
    for (const storeEntry of await readdir(storePnpmDir).catch(() => [])) {
      await rm(resolve(storePnpmDir, storeEntry, 'links'), { recursive: true, force: true });
      await rm(resolve(storePnpmDir, storeEntry, 'projects'), { recursive: true, force: true });
    }

    const posixBinPath = resolve(binDir, 'forgeax');
    await writeFile(posixBinPath, posixLauncher());
    await chmod(posixBinPath, 0o755);
    await writeFile(resolve(binDir, 'forgeax.cmd'), windowsLauncher());
    await writeFile(resolve(bundleRoot, 'README.md'), offlineBundleReadme(version));
    await writeFile(
      resolve(bundleRoot, 'engine-bundle.json'),
      `${JSON.stringify(
        {
          schemaVersion: '1.0.0',
          engineVersion: version,
          platform,
          arch,
          pnpm: pnpmVersion,
          offlineStore: 'store/pnpm',
          templateLocks: 'store/locks',
          engineArchiveSha256,
        },
        null,
        2,
      )}\n`,
    );

    await createZipArchive(workRoot, bundleName, destination);
    const bytes = (await stat(destination)).size;
    const digest = sha256(await readFile(destination));
    return { path: destination, bytes, sha256: digest, platform, arch };
  } finally {
    await registry.close().catch(() => {});
    await rm(workRoot, { recursive: true, force: true });
  }
}
