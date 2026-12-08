import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ByteCache } from '@forgeax/engine-types';
import { DdcStoreError } from './errors.js';
import { semanticDdcKey as ownerSemanticDdcKey } from './key.js';

export interface BuildDdcInput {
  readonly schemaVersion: string;
  readonly importerVersion: string;
  readonly codecVersion: string;
  readonly sourceDependencies: readonly (
    | string
    | { readonly path: string; readonly digest: string }
  )[];
  readonly settings: unknown;
  readonly declaredGuids: readonly string[];
  readonly cookProfile: string;
  readonly sourceOverrides?: unknown;
  readonly publish?: unknown;
}

/**
 * Build-cache root used when the host names none. Entries are content-addressed,
 * keyed relative to the project root and published atomically, so a copied
 * project reuses its products and several checkouts may share one root, which
 * the host passes as `sharedRoot`.
 */
export function defaultBuildCacheRoot(projectRoot: string, sharedRoot?: string): string {
  const shared = sharedRoot?.trim();
  return shared ? resolve(shared) : resolve(projectRoot, '.forgeax', 'ddc', 'build-cache');
}

export function resolveDdcRoot(cwd: string): string {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) {
      return join(current, 'node_modules/.cache/forgeax-ddc');
    }
    const parent = dirname(current);
    if (parent === current) return join(resolve(cwd), 'node_modules/.cache/forgeax-ddc');
    current = parent;
  }
}

/** Keep existing lowercase names; use a reserved namespace for other scope IDs. */
export function resolveRuntimeDdcRoot(
  projectDdcRoot: string,
  binding?: { readonly scopeId: string; readonly generation: number },
): string {
  if (binding === undefined) return resolve(projectDdcRoot, 'runtime', 'unbound');
  const { scopeId, generation } = binding;
  if (scopeId.length === 0)
    throw new DdcStoreError({
      code: 'ddc-scope-mismatch',
      detail: 'runtime scope id must not be empty',
      expected: 'a non-empty original scope id',
      actual: scopeId,
      rootKind: 'project-ddc',
    });
  const name = /^[a-z0-9._-]{1,200}$/.test(scopeId)
    ? scopeId
    : `~${createHash('sha256').update(JSON.stringify(scopeId)).digest('hex')}`;
  return resolve(projectDdcRoot, 'runtime', `${name}-${generation}`);
}

/** Derive the build key while keeping publish URLs out of the semantic identity. */
export function semanticBuildKey(input: BuildDdcInput): string {
  const hasSourceOverrides =
    input.sourceOverrides !== undefined &&
    typeof input.sourceOverrides === 'object' &&
    input.sourceOverrides !== null &&
    !Array.isArray(input.sourceOverrides) &&
    Object.keys(input.sourceOverrides).length > 0;
  const settings = hasSourceOverrides
    ? { settings: input.settings, sourceOverrides: input.sourceOverrides }
    : input.settings;
  return ownerSemanticDdcKey({
    schemaVersion: input.schemaVersion,
    importer: input.importerVersion,
    codec: input.codecVersion,
    settings,
    sourceBytes: input.sourceDependencies
      .map((dependency) =>
        typeof dependency === 'string'
          ? dependency.replaceAll('\\', '/').replace(/^.*\/(assets\/)/, '$1')
          : dependency.digest,
      )
      .sort()
      .map((digest) => new TextEncoder().encode(digest)),
    declaredGuids: input.declaredGuids,
    targetProfile: input.cookProfile,
    producer: input.importerVersion,
  });
}

/** Default bound of `<buildCacheRoot>/native-cook`: a few full-scene sets of baked maps. */
export const NATIVE_COOK_CACHE_MAX_BYTES = 4 * 1024 ** 3;

export interface NativeCookCacheOptions {
  readonly maxBytes?: number;
}

export interface NativeCookGcResult {
  readonly deleted: readonly string[];
  readonly retainedBytes: number;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const nativeCookRoot = (buildCacheRoot: string) => join(buildCacheRoot, 'native-cook');

function dirChildren(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

export function collectNativeCookGarbage(
  buildCacheRoot: string,
  options: { readonly maxBytes: number; readonly keep?: string },
): NativeCookGcResult {
  const entries: { path: string; size: number; time: number }[] = [];
  const root = nativeCookRoot(buildCacheRoot);
  for (const ns of dirChildren(root))
    for (const shard of dirChildren(join(root, ns)))
      for (const name of dirChildren(join(root, ns, shard))) {
        const path = join(root, ns, shard, name);
        try {
          const stat = statSync(path);
          if (stat.isFile()) entries.push({ path, size: stat.size, time: stat.mtimeMs });
        } catch {}
      }
  entries.sort((a, b) => b.time - a.time || (a.path < b.path ? -1 : 1));
  const deleted: string[] = [];
  let retainedBytes = 0;
  for (const entry of entries) {
    if (entry.path === options.keep || retainedBytes + entry.size <= options.maxBytes) {
      retainedBytes += entry.size;
      continue;
    }
    try {
      rmSync(entry.path, { force: true });
      deleted.push(entry.path);
    } catch {
      retainedBytes += entry.size;
    }
  }
  return { deleted, retainedBytes };
}

export function createNativeCookCache(
  buildCacheRoot: string,
  namespace: string,
  options: NativeCookCacheOptions = {},
): ByteCache {
  if (namespace.length === 0) throw new TypeError('native cook cache namespace is empty');
  const maxBytes = options.maxBytes ?? NATIVE_COOK_CACHE_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 0)
    throw new RangeError('native cook cache maxBytes is a non-negative finite byte count');
  const directory = join(nativeCookRoot(buildCacheRoot), sha256(namespace));
  const file = (key: string) => {
    const hash = sha256(key);
    const shard = join(directory, hash.slice(0, 2));
    return { shard, path: join(shard, hash) };
  };
  return {
    get(key) {
      const { path } = file(key);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(path));
      } catch {
        return undefined;
      }
      try {
        const now = new Date();
        utimesSync(path, now, now);
      } catch {}
      return bytes;
    },
    put(key, bytes) {
      const { shard, path } = file(key);
      const staged = `${path}.${randomUUID()}.tmp`;
      try {
        mkdirSync(shard, { recursive: true });
        writeFileSync(staged, bytes);
        renameSync(staged, path);
      } catch {
        try {
          rmSync(staged, { force: true });
        } catch {}
        return;
      }
      collectNativeCookGarbage(buildCacheRoot, { maxBytes, keep: path });
    },
  };
}
