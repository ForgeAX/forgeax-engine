import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PackProgramImport } from '@forgeax/engine-pack/runtime';
import { resolve as resolveImport } from 'import-meta-resolve';
import { localEnginePackageRoot } from '../engine-binding.js';
import { nativeModuleIdentity, resolveNativeModuleKey } from './native-module-identity.js';

export function packProgramImportIdentities(imports: Readonly<Record<string, PackProgramImport>>) {
  return Object.fromEntries(
    Object.entries(imports).map(([name, binding]) => [name, binding.identity]),
  );
}

export const PACK_PROGRAM_ENGINE_IMPORTS = [
  '@forgeax/engine/ecs',
  '@forgeax/engine/scene',
  '@forgeax/engine/geometry',
  '@forgeax/engine/plugin',
  '@forgeax/engine/pack/source',
  '@forgeax/engine/types',
] as const;

const RUNTIME_IDENTITY_CACHE_VERSION = 1 as const;
const MAX_DISK_IDENTITY_ENTRIES = 64;
const memoryRuntimeIdentityCache = new Map<string, string>();
const inFlightRuntimeIdentity = new Map<string, Promise<string>>();

interface CollectedPackageClosureEntry {
  readonly manifestPath: string;
  readonly manifestMetaJson: string;
  readonly distDir: string;
  readonly distFiles: readonly string[];
}

function resolveRuntimeIdentityCachePath(): string | undefined {
  if (process.env.FORGEAX_RUNTIME_IDENTITY_NO_CACHE === '1') return undefined;
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg) return resolve(xdg, 'forgeax/runtime-program-identity-v1.json');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return resolve(process.env.LOCALAPPDATA, 'ForgeaX/cache/runtime-program-identity-v1.json');
  }
  const home = homedir();
  return home ? resolve(home, '.cache/forgeax/runtime-program-identity-v1.json') : undefined;
}

async function readDiskRuntimeIdentity(closureKey: string): Promise<string | undefined> {
  const cachePath = resolveRuntimeIdentityCachePath();
  if (!cachePath) return undefined;
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as {
      readonly schemaVersion?: number;
      readonly entries?: Readonly<Record<string, string>>;
    };
    if (parsed.schemaVersion !== RUNTIME_IDENTITY_CACHE_VERSION || !parsed.entries) {
      return undefined;
    }
    const hit = parsed.entries[closureKey];
    return typeof hit === 'string' && hit.startsWith('sha256:') ? hit : undefined;
  } catch {
    return undefined;
  }
}

async function writeDiskRuntimeIdentity(closureKey: string, identity: string): Promise<void> {
  const cachePath = resolveRuntimeIdentityCachePath();
  if (!cachePath) return;
  try {
    let existing: Record<string, string> = {};
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as {
        readonly schemaVersion?: number;
        readonly entries?: Readonly<Record<string, string>>;
      };
      if (parsed.schemaVersion === RUNTIME_IDENTITY_CACHE_VERSION && parsed.entries) {
        existing = { ...parsed.entries };
      }
    } catch {}
    existing[closureKey] = identity;
    const keys = Object.keys(existing);
    if (keys.length > MAX_DISK_IDENTITY_ENTRIES) {
      for (const staleKey of keys.slice(0, keys.length - MAX_DISK_IDENTITY_ENTRIES)) {
        delete existing[staleKey];
      }
    }
    await mkdir(dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(
      tmpPath,
      JSON.stringify({ schemaVersion: RUNTIME_IDENTITY_CACHE_VERSION, entries: existing }),
      'utf8',
    );
    await rename(tmpPath, cachePath);
  } catch {
    // Disk cache errors must never break engine identity computation.
  }
}

async function collectEngineClosureAndFingerprint(manifestPath: string): Promise<{
  readonly closureKey: string;
  readonly entries: readonly CollectedPackageClosureEntry[];
}> {
  const require = createRequire(manifestPath);
  const visitedManifests = new Set<string>();
  const includedPackages = new Set<string>();
  const entries: CollectedPackageClosureEntry[] = [];
  const fpHash = createHash('sha256');
  fpHash.update(`v${RUNTIME_IDENTITY_CACHE_VERSION}\0`);

  const visit = async (currentManifestPath: string): Promise<void> => {
    if (visitedManifests.has(currentManifestPath)) return;
    visitedManifests.add(currentManifestPath);
    const [rawManifest, pkgStat] = await Promise.all([
      readFile(currentManifestPath, 'utf8'),
      stat(currentManifestPath),
    ]);
    const manifest = JSON.parse(rawManifest) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    if (includedPackages.has(manifest.name)) return;
    includedPackages.add(manifest.name);
    const manifestMetaJson = JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      dependencies: manifest.dependencies,
    });
    const distDir = resolve(dirname(currentManifestPath), 'dist');
    const distFiles = (await readdir(distDir, { recursive: true }))
      .map((path) => path.replaceAll('\\', '/'))
      .filter((path) => /\.(?:mjs|js)$/.test(path))
      .sort();
    const distStats = await Promise.all(distFiles.map((file) => stat(resolve(distDir, file))));
    fpHash.update(`${manifestMetaJson}\0${pkgStat.size}:${pkgStat.mtimeMs}\0`);
    for (let i = 0; i < distFiles.length; i++) {
      const s = distStats[i];
      fpHash.update(`${distFiles[i]}:${s?.size ?? 0}:${s?.mtimeMs ?? 0}\0`);
    }
    entries.push({ manifestPath: currentManifestPath, manifestMetaJson, distDir, distFiles });
    for (const name of Object.keys(manifest.dependencies ?? {})
      .filter((dep) => dep.startsWith('@forgeax/engine-'))
      .sort()) {
      await visit(
        require.resolve(`${name}/package.json`, { paths: [dirname(currentManifestPath)] }),
      );
    }
  };

  await visit(manifestPath);
  return { closureKey: fpHash.digest('hex'), entries };
}

async function computeRuntimeProgramIdentityUncached(
  entries: readonly CollectedPackageClosureEntry[],
): Promise<string> {
  const hash = createHash('sha256');
  const READ_BATCH_SIZE = 16;
  for (const entry of entries) {
    hash.update(entry.manifestMetaJson);
    for (let i = 0; i < entry.distFiles.length; i += READ_BATCH_SIZE) {
      const batch = entry.distFiles.slice(i, i + READ_BATCH_SIZE);
      const buffers = await Promise.all(
        batch.map((file) => readFile(resolve(entry.distDir, file))),
      );
      for (let j = 0; j < batch.length; j++) {
        hash.update(batch[j] as string);
        hash.update(buffers[j] as Buffer);
      }
    }
  }
  return `sha256:${hash.digest('hex')}`;
}

/** One code identity for the delivered Engine closure, independent of checkout location. */
export async function runtimeProgramIdentity(manifestPath: string): Promise<string> {
  const realManifest = await realpath(manifestPath).catch(() => resolve(manifestPath));
  const pending = inFlightRuntimeIdentity.get(realManifest);
  if (pending !== undefined) return pending;
  const run = (async () => {
    const { closureKey, entries } = await collectEngineClosureAndFingerprint(manifestPath);
    const memHit = memoryRuntimeIdentityCache.get(closureKey);
    if (memHit !== undefined) return memHit;
    const diskHit = await readDiskRuntimeIdentity(closureKey);
    if (diskHit !== undefined) {
      memoryRuntimeIdentityCache.set(closureKey, diskHit);
      return diskHit;
    }
    const computed = await computeRuntimeProgramIdentityUncached(entries);
    memoryRuntimeIdentityCache.set(closureKey, computed);
    await writeDiskRuntimeIdentity(closureKey, computed);
    return computed;
  })();
  inFlightRuntimeIdentity.set(realManifest, run);
  try {
    return await run;
  } finally {
    if (inFlightRuntimeIdentity.get(realManifest) === run) {
      inFlightRuntimeIdentity.delete(realManifest);
    }
  }
}

/** Native Node imports resolve to the same Engine selection as native compilation. */
export async function createNodePackProgramImports(
  root: string,
  specifiers: readonly string[] = PACK_PROGRAM_ENGINE_IMPORTS,
): Promise<Readonly<Record<string, PackProgramImport>>> {
  const resolveProgramImport = createNodePackProgramResolver(root);
  return Object.fromEntries(
    await Promise.all(
      specifiers.map(async (specifier) => [specifier, await resolveProgramImport(specifier)]),
    ),
  );
}

async function selectProgramEngine(root: string, projectManifest: string) {
  const packageRoot = await localEnginePackageRoot(root);
  const manifest =
    packageRoot === undefined
      ? createRequire(projectManifest).resolve('@forgeax/engine/package.json')
      : resolve(packageRoot, 'package.json');
  const parent = pathToFileURL(manifest).href;
  if (packageRoot !== undefined && resolveImport('@forgeax/engine/package.json', parent) !== parent)
    throw new TypeError(`engine-local-package-invalid: ${manifest}`);
  return {
    parent,
    local: packageRoot !== undefined,
    identity: await runtimeProgramIdentity(manifest),
  };
}

/** One Engine selection and code identity per native compile or archive restore. */
export function createNodePackProgramResolver(
  root: string,
  trace: <T>(stage: string, operation: () => Promise<T>) => Promise<T> = (_stage, operation) =>
    operation(),
): (specifier: string) => Promise<PackProgramImport> {
  const projectManifest = resolve(root, 'package.json');
  let engine: ReturnType<typeof selectProgramEngine> | undefined;
  return (specifier) =>
    resolveProgramImport(root, projectManifest, specifier, () => {
      engine ??= trace('host-compile-engine-identity', () =>
        selectProgramEngine(root, projectManifest),
      );
      return engine;
    });
}

async function resolveProgramImport(
  root: string,
  projectManifest: string,
  specifier: string,
  selectEngine: () => ReturnType<typeof selectProgramEngine>,
): Promise<PackProgramImport> {
  let nativeUrl: string | undefined;
  if (isBuiltin(specifier))
    nativeUrl = specifier.startsWith('node:') ? specifier : `node:${specifier}`;
  else if (specifier.startsWith('npm:')) nativeUrl = await resolveNativeModuleKey(root, specifier);
  else if (specifier === '@deepseek-ai/cordis')
    nativeUrl = pathToFileURL(
      createRequire(import.meta.resolve('@forgeax/engine-plugin')).resolve(specifier),
    ).href;
  if (nativeUrl !== undefined)
    return { url: nativeUrl, identity: await nativeModuleIdentity(nativeUrl) };
  if (
    specifier === '@forgeax/engine' ||
    specifier.startsWith('@forgeax/engine/') ||
    specifier.startsWith('@forgeax/engine-')
  ) {
    const { identity, local, parent } = await selectEngine();
    // These services belong to the executing Host and must keep its live tokens.
    if (specifier === '@forgeax/engine/plugin' || specifier === '@forgeax/engine-plugin')
      return { url: import.meta.resolve('@forgeax/engine-plugin'), identity };
    if (
      specifier === '@forgeax/engine/tool-runtime' ||
      specifier === '@forgeax/engine-tool-runtime'
    )
      return { url: import.meta.resolve('@forgeax/engine-tool-runtime'), identity };
    if (specifier.startsWith('@forgeax/engine-devkit/host/'))
      return { url: import.meta.resolve(specifier), identity };
    const url = resolveImport(
      specifier,
      local || specifier.startsWith('@forgeax/engine-')
        ? parent
        : pathToFileURL(projectManifest).href,
    );
    if (local && !(await stat(fileURLToPath(url))).isFile())
      throw new TypeError(`engine-local-module-invalid: ${url}`);
    return { url, identity };
  }
  throw new TypeError(`native program import requires a recorded package locator: ${specifier}`);
}
