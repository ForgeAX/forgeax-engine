import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface EngineAuthoringPackage {
  readonly role: 'runtime' | 'tool';
  readonly name: string;
  readonly version: string;
  readonly root: string;
  readonly fileCount: number;
  readonly byteCount: number;
}

interface EngineAuthoringTemplate {
  readonly id: string;
  readonly root: string;
}

export interface EngineSkill {
  readonly id: string;
  readonly root: string;
  readonly fileCount: number;
  readonly byteCount: number;
}

export interface EngineAuthoringManifest {
  readonly engineVersion: string;
  readonly engineCommit: string;
  readonly requirements: {
    readonly node: string;
    readonly pnpm: string;
    readonly pnpmStoreFormat: string;
  };
  readonly packages: readonly EngineAuthoringPackage[];
  readonly templates: readonly EngineAuthoringTemplate[];
  readonly skills: readonly EngineSkill[];
  readonly artifacts: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

export interface EngineAuthoringContext {
  readonly root: string;
  readonly manifest: EngineAuthoringManifest;
  readonly templates: ReadonlyMap<string, string>;
}

const ENGINE_BUILD_CACHE_SEED = 'build-cache';
const PROJECT_BUILD_CACHE_REFERENCE = '.forgeax/engine-build-cache.json';

export async function configureEngineBuildCache(
  authoringRoot: string,
  projectRoot: string,
): Promise<void> {
  const seed = resolve(authoringRoot, ENGINE_BUILD_CACHE_SEED);
  if (!(await readable(seed))) return;
  const reference = resolve(projectRoot, PROJECT_BUILD_CACHE_REFERENCE);
  await mkdir(dirname(reference), { recursive: true });
  await writeFile(reference, JSON.stringify(await realpath(seed)));
}

export async function readEngineBuildCache(projectRoot: string): Promise<string | undefined> {
  try {
    const seed: unknown = JSON.parse(
      await readFile(resolve(projectRoot, PROJECT_BUILD_CACHE_REFERENCE), 'utf8'),
    );
    return typeof seed === 'string' && isAbsolute(seed) && (await readable(seed))
      ? seed
      : undefined;
  } catch {
    return undefined;
  }
}

async function readable(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function findEngineAuthoringContext(): Promise<EngineAuthoringContext | undefined> {
  const configured = process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
  let cursor = resolve(configured ?? dirname(fileURLToPath(import.meta.url)));
  for (;;) {
    const authoringRoot = configured !== undefined ? cursor : resolve(cursor, 'authoring');
    const path = resolve(authoringRoot, 'engine-authoring.json');
    if (await readable(path)) {
      const manifest = JSON.parse(await readFile(path, 'utf8')) as EngineAuthoringManifest;
      if (configured === undefined) {
        const installed = JSON.parse(await readFile(resolve(cursor, 'package.json'), 'utf8')) as {
          readonly name: string;
          readonly version: string;
        };
        if (installed.name !== '@forgeax/engine' || installed.version !== manifest.engineVersion)
          throw new Error('engine-authoring-version-mismatch');
      }
      return {
        root: authoringRoot,
        manifest,
        templates: new Map(
          manifest.templates.map((template) => [
            template.id,
            resolve(authoringRoot, template.root),
          ]),
        ),
      };
    }
    if (configured !== undefined) return undefined;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

export interface EngineOfflineBundle {
  readonly root: string;
  readonly storeDir: string;
  readonly templateLocksDir: string;
}

interface EngineBundleMetadata {
  readonly offlineStore?: unknown;
  readonly templateLocks?: unknown;
}

async function readOfflineBundleAt(bundleRoot: string): Promise<EngineOfflineBundle | undefined> {
  const metadataPath = resolve(bundleRoot, 'engine-bundle.json');
  if (!(await readable(metadataPath))) return undefined;
  let parsed: EngineBundleMetadata;
  try {
    parsed = JSON.parse(await readFile(metadataPath, 'utf8')) as EngineBundleMetadata;
  } catch {
    return undefined;
  }
  const storeRel = typeof parsed.offlineStore === 'string' ? parsed.offlineStore : 'store/pnpm';
  const locksRel = typeof parsed.templateLocks === 'string' ? parsed.templateLocks : 'store/locks';
  const storeDir = resolve(bundleRoot, storeRel);
  if (!(await readable(storeDir))) return undefined;
  return {
    root: bundleRoot,
    storeDir,
    templateLocksDir: resolve(bundleRoot, locksRel),
  };
}

/**
 * Locate an adjacent portable offline bundle (containing `engine-bundle.json` and `store/pnpm`)
 * either via `FORGEAX_ENGINE_OFFLINE_BUNDLE` or by walking up from the installed authoring root.
 */
export async function findEngineOfflineBundle(
  authoringRoot: string,
): Promise<EngineOfflineBundle | undefined> {
  const configured = process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE;
  if (configured !== undefined && configured.length > 0) {
    return readOfflineBundleAt(resolve(configured));
  }
  let cursor = resolve(authoringRoot);
  for (let depth = 0; depth < 6; depth++) {
    const found = await readOfflineBundleAt(cursor);
    if (found !== undefined) return found;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

export async function findBundledViewHost(): Promise<string | undefined> {
  const context = await findEngineAuthoringContext();
  if (context === undefined) return undefined;
  const path = resolve(context.root, 'tools/view/host.pack.json');
  return (await readable(path)) ? path : undefined;
}

const UPDATE_MIGRATION_RISK =
  'Existing games remain pinned to their Engine version. Review the release notes, migrate, and test each game when upgrading.';

type EngineUpdateStatus =
  | {
      readonly status: 'available';
      readonly currentVersion: string;
      readonly latestVersion: string;
      readonly migrationRisk: typeof UPDATE_MIGRATION_RISK;
    }
  | {
      readonly status: 'current';
      readonly currentVersion: string;
      readonly latestVersion: string;
    }
  | {
      readonly status: 'skipped';
      readonly currentVersion: string;
      readonly reason: 'offline' | 'disabled';
    }
  | {
      readonly status: 'unavailable';
      readonly currentVersion: string;
      readonly reason: string;
    };

interface ParsedVersion {
  readonly core: readonly [string, string, string];
  readonly prerelease?: readonly string[];
}

function parseVersion(version: string): ParsedVersion | undefined {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      version,
    );
  if (match === null) return undefined;
  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  const prerelease = match[4]?.split('.');
  if (
    prerelease?.some(
      (identifier) =>
        identifier.length === 0 || (/^\d+$/.test(identifier) && /^0\d+/.test(identifier)),
    )
  )
    return undefined;
  return {
    core: [major, minor, patch],
    ...(prerelease === undefined ? {} : { prerelease }),
  };
}

function compareNumericIdentifier(current: string, latest: string): number {
  if (current.length !== latest.length) return latest.length > current.length ? 1 : -1;
  if (current === latest) return 0;
  return latest > current ? 1 : -1;
}

function comparePrerelease(current: readonly string[], latest: readonly string[]): number {
  const length = Math.max(current.length, latest.length);
  for (let index = 0; index < length; index += 1) {
    const currentIdentifier = current[index];
    const latestIdentifier = latest[index];
    if (currentIdentifier === undefined) return 1;
    if (latestIdentifier === undefined) return -1;
    if (currentIdentifier === latestIdentifier) continue;
    const currentNumeric = /^\d+$/.test(currentIdentifier);
    const latestNumeric = /^\d+$/.test(latestIdentifier);
    if (currentNumeric && latestNumeric)
      return compareNumericIdentifier(currentIdentifier, latestIdentifier);
    if (currentNumeric !== latestNumeric) return latestNumeric ? -1 : 1;
    return latestIdentifier > currentIdentifier ? 1 : -1;
  }
  return 0;
}

export function newerEngineVersion(currentVersion: string, latestVersion: string): boolean {
  const current = parseVersion(currentVersion);
  const latest = parseVersion(latestVersion);
  if (current === undefined || latest === undefined) return false;
  for (let index = 0; index < current.core.length; index += 1) {
    const precedence = compareNumericIdentifier(
      current.core[index] ?? '0',
      latest.core[index] ?? '0',
    );
    if (precedence !== 0) return precedence > 0;
  }
  if (current.prerelease !== undefined && latest.prerelease === undefined) return true;
  if (current.prerelease === undefined || latest.prerelease === undefined) return false;
  return comparePrerelease(current.prerelease, latest.prerelease) > 0;
}

function offline(): boolean {
  return ['1', 'true'].includes((process.env.npm_config_offline ?? '').toLowerCase());
}

export async function checkEngineUpdate(currentVersion: string): Promise<EngineUpdateStatus> {
  if (process.env.FORGEAX_DISABLE_UPDATE_CHECK === '1')
    return { status: 'skipped', currentVersion, reason: 'disabled' };
  if (offline()) return { status: 'skipped', currentVersion, reason: 'offline' };
  try {
    const registry = process.env.npm_config_registry ?? 'https://registry.npmjs.org/';
    const response = await fetch(new URL('@forgeax%2Fengine', `${registry.replace(/\/$/, '')}/`), {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`registry-http-${response.status}`);
    const metadata = (await response.json()) as {
      readonly 'dist-tags'?: Readonly<Record<'latest' | 'next' | 'rc', unknown>>;
    };
    const tag = currentVersion.includes('-dev.') ? 'next' : 'latest';
    const channelVersion = metadata['dist-tags']?.[tag];
    if (typeof channelVersion !== 'string') throw new Error(`registry-${tag}-version-missing`);
    // An rc install follows its test line until that line is promoted to latest.
    const rcVersion = currentVersion.includes('-rc.') ? metadata['dist-tags']?.rc : undefined;
    const latestVersion =
      typeof rcVersion === 'string' && newerEngineVersion(channelVersion, rcVersion)
        ? rcVersion
        : channelVersion;
    return newerEngineVersion(currentVersion, latestVersion)
      ? {
          status: 'available',
          currentVersion,
          latestVersion,
          migrationRisk: UPDATE_MIGRATION_RISK,
        }
      : { status: 'current', currentVersion, latestVersion };
  } catch (cause) {
    return {
      status: 'unavailable',
      currentVersion,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
