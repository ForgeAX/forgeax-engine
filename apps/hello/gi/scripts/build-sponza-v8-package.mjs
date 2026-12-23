#!/usr/bin/env node
// Official build-time packager for the zero-Node pure-V8 Sponza Native HWRT Demo.
//
// Produces a self-contained app directory:
//   <out>/game/game.mjs                     Bundled pure-V8 ESM (0 node:* imports, 0 .node, 0 .wasm)
//   <out>/game/pack-index.json              Pre-cooked Sponza catalog
//   <out>/game/assets/...                   Pre-cooked Sponza runtime packs & artifacts
//   <out>/game/shaders/manifest.json        Pre-cooked WGSL shader templates
//   <out>/game/extras/extras.runtime-pack.json + artifacts/... + meta.json
//                                           Build-time pre-cooked Water, Glass, ClearCoat, Gobo, Orbs
//   <out>/game/ui-fonts/ui.woff2            Portable Blitz UI font
//   <out>/runtime/forgeax-v8-host[.exe]     Staged when --v8-host-binary is provided (+ DXC/CRT DLLs on Windows)
//   <out>/ForgeaX Sponza HWRT.exe           Compiled thin native launcher on Windows (or shell launcher on POSIX)

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';

import { projectImportProductForBuild } from '@forgeax/engine-import';
import {
  createRuntimePackPublication,
  finalizePackageTransportSource,
} from '@forgeax/engine-pack/build';
import { encodeMaterialProgramWire } from '@forgeax/engine-pack/runtime';
import { decodeDocumentText } from '@forgeax/engine/codec';
import { nativePackageUrl } from '@forgeax/engine/platform-native';
import { setCookerRasterSourceDigests } from './native-sponza-cook-cache.mjs';
import {
  cookSponzaRound1StandardMaterials,
  cookSponzaRound1WaterAndGobo,
} from './native-sponza-round1.mjs';
import { cookAllSponzaOrbPackAssets } from './native-sponza-ue59-orbs.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptDir, '..');
const repoRoot = resolve(appRoot, '..', '..', '..');

function readArg(args, name, fallback) {
  const eq = `--${name}=`;
  const flag = `--${name}`;
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith(eq)) return args[i].slice(eq.length);
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
  }
  return fallback;
}

function runOrThrow(cmd, args, cwd, label) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? -1}`);
  }
}

async function ensureSponzaDist(sponzaDist) {
  if (existsSync(join(sponzaDist, 'pack-index.json'))) return;
  console.log('[build-sponza-v8] apps/hello/gi/dist missing; building @forgeax/hello-gi...');
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  runOrThrow(pnpmCmd, ['--filter', '@forgeax/hello-gi', 'build'], repoRoot, 'hello-gi build');
  if (!existsSync(join(sponzaDist, 'pack-index.json'))) {
    throw new Error(`Expected pack-index.json in ${sponzaDist} after building @forgeax/hello-gi`);
  }
}

const BROWSER_ASSET_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.wasm', '.css', '.html', '.map']);

async function copyBaseSponzaAssets(sponzaDist, gameDir) {
  await mkdir(gameDir, { recursive: true });
  await copyFile(join(sponzaDist, 'pack-index.json'), join(gameDir, 'pack-index.json'));
  await cp(join(sponzaDist, 'assets'), join(gameDir, 'assets'), {
    recursive: true,
    filter: (src) => !BROWSER_ASSET_EXTENSIONS.has(extname(src).toLowerCase()),
  });
  await cp(join(sponzaDist, 'shaders'), join(gameDir, 'shaders'), { recursive: true });
}

function collectMaterialEntries(cookedMap, outEntries, outNameToGuid) {
  for (const [name, entry] of cookedMap) {
    outEntries.push(entry.row);
    outNameToGuid[name] = entry.row.guid;
  }
}

async function loadShaderLibraryDigests(gameDir) {
  const manifestBytes = await readFile(join(gameDir, 'shaders', 'manifest.json'));
  const decoded = await decodeDocumentText(manifestBytes);
  if (!decoded.ok) return undefined;
  const manifest = JSON.parse(decoded.value);
  const sources = manifest?.library?.sources;
  return sources && typeof sources === 'object' ? Object.keys(sources) : undefined;
}

async function writePreCookedPack(gameDir, extrasDir, packName, entries, compact) {
  const packagePath = `extras/${packName}.runtime-pack.json`;
  const packageUrl = new URL(packagePath, nativePackageUrl).href;
  const finalized = await finalizePackageTransportSource(
    projectImportProductForBuild({ assets: entries }),
    {
      base: '/',
      packagePath,
      artifactPath: (guid, key) => `artifacts/${guid}/${key}`,
      ...(compact ? { materialProgramTransport: 'raster-source' } : {}),
    },
  );
  const publication = createRuntimePackPublication({
    scopeId: 'hello-gi',
    sourcePath: `sponza-v8-${packName}`,
    sourceRevision: '1',
    packageUrl,
    pack: finalized.pack,
  });
  await writeFile(
    join(gameDir, packagePath),
    JSON.stringify(encodeMaterialProgramWire(publication.pack)),
  );
  for (const artifact of finalized.artifacts) {
    const rel = artifact.path.replace(/^\/+/, '');
    const dest = join(extrasDir, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, artifact.bytes);
  }
  const catalogEntries = publication.pack.assets.map(({ guid, kind, refs }) => ({
    guid,
    kind,
    refs,
    sourcePath: `sponza-v8-${packName}`,
    packageUrl,
    publication: publication.publication,
  }));
  return { catalogEntries, artifactCount: finalized.artifacts.length };
}

async function cookStandardExtras(rasterSourceDigests) {
  const canTryCompact = Array.isArray(rasterSourceDigests) && rasterSourceDigests.length > 0;
  if (canTryCompact) {
    try {
      setCookerRasterSourceDigests(rasterSourceDigests);
      const [round1Std, orbs] = await Promise.all([
        cookSponzaRound1StandardMaterials(),
        cookAllSponzaOrbPackAssets(),
      ]);
      setCookerRasterSourceDigests(undefined);
      return { round1Std, orbs, compact: true };
    } catch (err) {
      setCookerRasterSourceDigests(undefined);
      console.warn(
        `[build-sponza-v8] raster-source compaction skipped (${err?.message ?? err}); using full webgpu-storage-ray pack.`,
      );
    }
  }
  setCookerRasterSourceDigests(undefined);
  const [round1Std, orbs] = await Promise.all([
    cookSponzaRound1StandardMaterials(),
    cookAllSponzaOrbPackAssets(),
  ]);
  return { round1Std, orbs, compact: false };
}

async function writePreCookedExtras(gameDir) {
  console.log('[build-sponza-v8] Pre-cooking Round-1 + Orb assets at build time...');
  const rasterSourceDigests = await loadShaderLibraryDigests(gameDir);

  // Cook water pack with full webgpu-storage-ray artifacts (single-layer-water is outside base shader lib).
  setCookerRasterSourceDigests(undefined);
  const round1Water = await cookSponzaRound1WaterAndGobo();

  // Cook standard PBR extras (waterProps, glass, clearcoat, orbs) with raster-source compaction when paired.
  const { round1Std, orbs, compact } = await cookStandardExtras(rasterSourceDigests);

  const standardEntries = [];
  const materials = { waterProps: {}, glass: {}, clearcoat: {}, orbs: {} };
  collectMaterialEntries(round1Std.waterProps, standardEntries, materials.waterProps);
  collectMaterialEntries(round1Std.glass, standardEntries, materials.glass);
  collectMaterialEntries(round1Std.clearcoat, standardEntries, materials.clearcoat);
  collectMaterialEntries(orbs, standardEntries, materials.orbs);

  const extrasDir = join(gameDir, 'extras');
  await mkdir(extrasDir, { recursive: true });
  const [waterPack, standardPack] = await Promise.all([
    writePreCookedPack(gameDir, extrasDir, 'water', round1Water.water.baseEntries, false),
    writePreCookedPack(gameDir, extrasDir, 'standard', standardEntries, compact),
  ]);
  const catalogEntries = [...waterPack.catalogEntries, ...standardPack.catalogEntries];
  const meta = {
    schemaVersion: 'sponza-v8-extras/1',
    zoneGuid: round1Water.water.zoneGuid,
    bodyGuid: round1Water.water.bodyGuid,
    waterEntries: round1Water.water.baseEntries.map(({ guid, kind }) => ({ guid, kind })),
    materials,
    gobo: round1Water.gobo,
    catalogEntries,
  };
  await writeFile(join(extrasDir, 'meta.json'), JSON.stringify(meta));
  console.log(
    `[build-sponza-v8] Pre-cooked ${catalogEntries.length} extra assets (${waterPack.artifactCount} water + ${standardPack.artifactCount} standard artifacts).`,
  );
}

async function copyPortableUiFont(gameDir) {
  const devkitRequire = createRequire(join(repoRoot, 'packages/devkit/package.json'));
  const pkgPath = devkitRequire.resolve('@fontsource-variable/noto-sans-sc/package.json');
  const fontSrc = join(dirname(pkgPath), 'files', 'noto-sans-sc-latin-wght-normal.woff2');
  const fontDst = join(gameDir, 'ui-fonts', 'ui.woff2');
  await mkdir(dirname(fontDst), { recursive: true });
  await copyFile(fontSrc, fontDst);
}

async function bundleV8Entry(gameDir) {
  const entry = join(scriptDir, 'native-sponza-v8-entry.mjs');
  const disabledWasmUiId = '\0forgeax-disabled-wasm-ui';
  const zeroNodePlugin = {
    name: 'forgeax-v8-zero-node',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === '../pkg/ui-native.mjs' || id.endsWith('/pkg/ui-native.mjs')) {
        return disabledWasmUiId;
      }
      if (id.startsWith('node:')) {
        throw new Error(
          `Forbidden Node built-in import "${id}" reached pure-V8 bundle from ${importer ?? 'entry'}`,
        );
      }
      return null;
    },
    load(id) {
      if (id !== disabledWasmUiId) return null;
      return `
export default function disabledWasmUi() {
  throw new Error('WASM Blitz UI is disabled in pure-V8 native package; use NativeUiDocument');
}
`;
    },
  };

  console.log('[build-sponza-v8] Bundling pure-V8 entry into game/game.mjs...');
  await viteBuild({
    configFile: false,
    logLevel: 'warn',
    resolve: {
      conditions: ['forgeax-native', 'import', 'module', 'browser', 'default'],
    },
    plugins: [zeroNodePlugin],
    build: {
      outDir: gameDir,
      emptyOutDir: false,
      target: 'es2022',
      minify: true,
      sourcemap: false,
      lib: {
        entry,
        formats: ['es'],
        fileName: () => 'game.mjs',
      },
      rollupOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  });
}

async function verifyZeroNodeAndZeroWasm(outDir, gameDir) {
  const verifyScript = join(repoRoot, 'packages/native-runtime/scripts/verify-native.mjs');
  runOrThrow(process.execPath, [verifyScript, 'scan-node', gameDir], repoRoot, 'verify-native scan-node');

  const forbidden = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const ext = extname(entry.name).toLowerCase();
        const lower = entry.name.toLowerCase();
        if (ext === '.wasm' || ext === '.node' || lower === 'node.exe' || lower === 'node') {
          forbidden.push(full);
        }
      }
    }
  }
  await walk(outDir);
  if (forbidden.length > 0) {
    throw new Error(`Forbidden Node/WASM artifacts found in package:\n  ${forbidden.join('\n  ')}`);
  }
  console.log('[build-sponza-v8] PASS: 0 node:* imports, 0 .node addons, 0 .wasm files, 0 node runtime.');
}

function findWindowsCsc() {
  const windir = process.env.SystemRoot ?? 'C:\\Windows';
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

async function stageRuntimeAndLauncher(outDir, v8HostBinary, appName) {
  if (!v8HostBinary) return;
  const resolvedBin = resolve(v8HostBinary);
  if (!existsSync(resolvedBin)) {
    throw new Error(`--v8-host-binary not found: ${resolvedBin}`);
  }
  const runtimeDir = join(outDir, 'runtime');
  await mkdir(runtimeDir, { recursive: true });
  const isWindows = process.platform === 'win32' || resolvedBin.toLowerCase().endsWith('.exe');
  const hostName = isWindows ? 'forgeax-v8-host.exe' : 'forgeax-v8-host';
  await copyFile(resolvedBin, join(runtimeDir, hostName));
  if (!isWindows) {
    await chmod(join(runtimeDir, hostName), 0o755);
  }

  const binDir = dirname(resolvedBin);
  for (const sibling of ['dxcompiler.dll', 'dxil.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
    const candidate = join(binDir, sibling);
    if (existsSync(candidate)) {
      await copyFile(candidate, join(runtimeDir, sibling));
    }
  }

  if (isWindows && process.platform === 'win32') {
    const { nativeLauncherSource } = await import('@forgeax/engine/devkit');
    const csc = findWindowsCsc();
    if (!csc) {
      throw new Error('Could not find .NET Framework csc.exe to build Windows native launcher');
    }
    const csPath = join(outDir, 'launcher.tmp.cs');
    const exePath = join(outDir, `${appName}.exe`);
    await writeFile(csPath, nativeLauncherSource('ForgeaX-Sponza-HWRT-V8', appName, 'v8-host'));
    try {
      runOrThrow(
        csc,
        ['/nologo', '/target:winexe', '/optimize+', `/out:${exePath}`, csPath],
        outDir,
        'compile Windows native launcher',
      );
    } finally {
      await rm(csPath, { force: true });
    }
    console.log(`[build-sponza-v8] Compiled zero-Node launcher: ${basename(exePath)}`);
  } else if (!isWindows) {
    const launcherPath = join(outDir, appName);
    const script = `#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
DATA_ROOT="\${HOME}/Library/Application Support/ForgeaX/ForgeaX-Sponza-HWRT-V8"
mkdir -p "$DATA_ROOT/pipeline-cache"
exec "$ROOT/runtime/forgeax-v8-host" "$ROOT/game/game.mjs" --asset-root "$ROOT/game" --data-root "$DATA_ROOT" --pipeline-cache-dir "$DATA_ROOT/pipeline-cache" -- "$@"
`;
    await writeFile(launcherPath, script);
    await chmod(launcherPath, 0o755);
    console.log(`[build-sponza-v8] Created POSIX pure-V8 launcher: ${launcherPath}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = resolve(readArg(args, 'out', join(tmpdir(), 'forgeax-sponza-v8-app')));
  const sponzaDist = resolve(readArg(args, 'sponza-dist', join(appRoot, 'dist')));
  const v8HostBinary = readArg(args, 'v8-host-binary', '');
  const appName = readArg(args, 'app-name', 'ForgeaX Sponza HWRT');

  await ensureSponzaDist(sponzaDist);
  await rm(outDir, { recursive: true, force: true });
  const gameDir = join(outDir, 'game');
  await copyBaseSponzaAssets(sponzaDist, gameDir);
  await writePreCookedExtras(gameDir);
  await copyPortableUiFont(gameDir);
  await bundleV8Entry(gameDir);
  await stageRuntimeAndLauncher(outDir, v8HostBinary, appName);
  await verifyZeroNodeAndZeroWasm(outDir, gameDir);
  console.log(`[build-sponza-v8] Ready: ${outDir}`);
}

main().catch((err) => {
  console.error('[build-sponza-v8] fatal:', err?.stack ?? err);
  process.exit(1);
});
