import { readdir, rm, stat } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Where the CLI keeps V8 code for its own modules. One directory serves every Engine
 * version: Node keys each entry by the content of the file it was compiled from.
 * `NODE_COMPILE_CACHE` selects another directory; `NODE_DISABLE_COMPILE_CACHE` turns it off.
 */
export function compileCacheDirectory(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  if (env.NODE_DISABLE_COMPILE_CACHE) return undefined;
  if (env.NODE_COMPILE_CACHE) return env.NODE_COMPILE_CACHE;
  const base =
    platform === 'win32'
      ? env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
      : platform === 'darwin'
        ? join(home, 'Library', 'Caches')
        : env.XDG_CACHE_HOME?.trim() || join(home, '.cache');
  return join(base, 'ForgeaX', 'compile-cache');
}

/**
 * Shared user-level content-addressed DDC build cache reused across workspaces
 * and run snapshots. Entries are strictly keyed by engine producer version,
 * cooker identities, and SHA-256 digests of every input file in the closure.
 * Disabled when `FORGEAX_DISABLE_SHARED_BUILD_CACHE=1` or when the caller
 * explicitly selected a cache directory via `FORGEAX_BUILD_CACHE_DIR`.
 */
export function sharedBuildCacheDirectory(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  const disabled = env.FORGEAX_DISABLE_SHARED_BUILD_CACHE?.trim().toLowerCase();
  if (disabled === '1' || disabled === 'true') return undefined;
  if (env.FORGEAX_BUILD_CACHE_DIR?.trim()) return undefined;
  const base =
    platform === 'win32'
      ? env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
      : platform === 'darwin'
        ? join(home, 'Library', 'Caches')
        : env.XDG_CACHE_HOME?.trim() || join(home, '.cache');
  return join(base, 'ForgeaX', 'build-cache');
}

/**
 * A live owner replaces its project process on every edit, and each replacement and each
 * pack worker compiles the same large modules again. The cache covers this process now and,
 * through the environment, the processes and worker threads it starts.
 */
export function useCompileCache(): void {
  const directory = compileCacheDirectory(process.env, process.platform, homedir());
  if (directory === undefined) return;
  try {
    // Node 22.1 added the call; the workspace type definitions predate it.
    (nodeModule as { enableCompileCache?: (directory: string) => unknown }).enableCompileCache?.(
      directory,
    );
    process.env.NODE_COMPILE_CACHE = directory;
  } catch {
    // An unwritable cache directory costs time, never a command.
  }
}

/** Node never removes an entry, and every Engine version and edited module adds some. */
export const COMPILE_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;

/**
 * Keeps the cache within its budget: when it is over, removes the entries written longest
 * ago until three quarters of the budget remain. A removed entry costs one recompilation.
 * Returns the bytes removed. Called once per live owner, off its start path.
 */
export async function pruneCompileCache(
  directory: string | undefined,
  budgetBytes: number = COMPILE_CACHE_BUDGET_BYTES,
): Promise<number> {
  if (!directory) return 0;
  const entries: { path: string; bytes: number; written: number }[] = [];
  let total = 0;
  for (const item of await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    () => [],
  )) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) continue;
    entries.push({ path, bytes: info.size, written: info.mtimeMs });
    total += info.size;
  }
  if (total <= budgetBytes) return 0;
  entries.sort((a, b) => a.written - b.written);
  let removed = 0;
  for (const entry of entries) {
    if (total - removed <= budgetBytes * 0.75) break;
    await rm(entry.path, { force: true }).catch(() => undefined);
    removed += entry.bytes;
  }
  return removed;
}
