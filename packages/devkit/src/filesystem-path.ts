import { createHash, randomUUID } from 'node:crypto';
import { close, open as openDescriptor, read } from 'node:fs';
import { access, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

interface FilesystemPathApi {
  readonly sep: string;
  relative(from: string, to: string): string;
  isAbsolute(path: string): boolean;
}

const nativePath: FilesystemPathApi = { isAbsolute, relative, sep };

/** Normalize only separators for native paths and Vite IDs; preserve case and path identity. */
export function filesystemPathKey(path: string): string {
  return path.replaceAll('\\', '/');
}

/** Root fences use native path rules; comparison keys grant no directory authority. */
export function filesystemPathRelative(
  root: string,
  candidate: string,
  allowRoot = true,
  pathApi: FilesystemPathApi = nativePath,
): string | undefined {
  const local = pathApi.relative(root, candidate);
  if (local === '') return allowRoot ? local : undefined;
  if (local === '..' || local.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(local))
    return undefined;
  return local;
}

export function isFilesystemPathWithin(
  root: string,
  candidate: string,
  allowRoot = true,
  pathApi: FilesystemPathApi = nativePath,
): boolean {
  return filesystemPathRelative(root, candidate, allowRoot, pathApi) !== undefined;
}

export function filesystemPathSegments(
  path: string,
  pathApi: Pick<FilesystemPathApi, 'sep'> = nativePath,
): string[] {
  return path.split(pathApi.sep);
}

/** Deterministic depth-first file inventory with portable relative paths. */
export async function sortedFilePaths(
  root: string,
  options: { readonly skipFile?: string; readonly rejectSymlink?: (path: string) => Error } = {},
): Promise<string[]> {
  const paths: string[] = [];
  async function visit(prefix: string): Promise<void> {
    const entries = await readdir(resolve(root, prefix), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      let info: Pick<typeof entry, 'isDirectory' | 'isFile'> = entry;
      if (entry.isSymbolicLink()) {
        const absolute = resolve(root, path);
        if (options.rejectSymlink) throw options.rejectSymlink(absolute);
        info = await stat(absolute);
      }
      if (info.isDirectory()) await visit(path);
      else if (info.isFile() && entry.name !== options.skipFile) paths.push(path);
    }
  }
  await visit('');
  return paths;
}

/** An existence hint only; callers that own a path still verify it when opening. */
export function pathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

export function isMissingPathError(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT';
}

/** The caller owns the parent directory; only complete bytes replace the target. */
export async function writeFileAtomic(
  path: string,
  bytes: string | Uint8Array,
  {
    mode,
    syncFile = false,
    signal,
  }: { mode?: number; syncFile?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  signal?.throwIfAborted();
  const staged = `${path}.${randomUUID()}.tmp`;
  const file = await open(staged, 'wx', mode);
  try {
    try {
      await file.writeFile(bytes, { signal });
      if (syncFile) await file.sync();
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await rename(staged, path);
  } catch (cause) {
    try {
      await rm(staged, { force: true });
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'File publication and staging cleanup failed', {
        cause,
      });
    }
    throw cause;
  }
}

/** A symlink to a directory keeps the same destination semantics as readdir. */
export async function directoryOccupancy(path: string): Promise<'absent' | 'empty' | 'occupied'> {
  try {
    return (await readdir(path)).length === 0 ? 'empty' : 'occupied';
  } catch (cause) {
    if (!isMissingPathError(cause)) throw cause;
    return 'absent';
  }
}

/** Publish into a vacant destination and track entries to roll back a failed install. */
export async function publishPreparedDirectory<T>(
  prepared: string,
  destination: string,
  expected: 'absent' | 'empty',
  activate: () => Promise<T>,
  activationOutputs: readonly string[] = [],
): Promise<T> {
  if ((await directoryOccupancy(destination)) !== expected)
    throw new Error(`Directory changed before publication: ${destination}`);
  const moved: string[] = [];
  let adopted = false;
  let activating = false;
  try {
    if (expected === 'absent') {
      await rename(prepared, destination);
      adopted = true;
    } else {
      for (const name of await readdir(prepared)) {
        await rename(resolve(prepared, name), resolve(destination, name));
        moved.push(name);
      }
      await rm(prepared, { recursive: true });
    }
    activating = true;
    return await activate();
  } catch (cause) {
    const paths = adopted
      ? [destination]
      : [...new Set([...moved, ...(activating ? activationOutputs : [])])].map((name) =>
          resolve(destination, name),
        );
    await Promise.all(paths.map((path) => rm(path, { recursive: true, force: true })));
    throw cause;
  }
}

export function fileHashScratch() {
  return { buffer: Buffer.allocUnsafe(16 * 1024) };
}

/** Seal the bytes read from one open file; a changing path cannot switch the input mid-hash. */
export function hashFile(
  path: string,
  scratch = fileHashScratch(),
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256');
    openDescriptor(path, 'r', (error, fd) => {
      if (error) return reject(error);
      let bytes = 0;
      function finish(cause?: unknown) {
        close(fd, (error) => {
          if (error || cause) reject(error ?? cause);
          else resolve({ bytes, sha256: digest.digest('hex') });
        });
      }
      function consume(error: NodeJS.ErrnoException | null, count: number) {
        if (error || count === 0) return finish(error);
        const { buffer } = scratch;
        try {
          digest.update(buffer.subarray(0, count));
          bytes += count;
          if (count === buffer.length && buffer.length < 1024 * 1024)
            scratch.buffer = Buffer.allocUnsafe(1024 * 1024);
          readNext();
        } catch (cause) {
          finish(cause);
        }
      }
      function readNext() {
        read(fd, scratch.buffer, 0, scratch.buffer.length, null, consume);
      }
      readNext();
    });
  });
}

/** Preserve manifest order with a bounded number of open files and reusable buffers. */
export async function mapFileHashes<T>(
  root: string,
  paths: readonly string[],
  project: (path: string, hash: { readonly bytes: number; readonly sha256: string }) => T,
): Promise<T[]> {
  const results: T[] = [];
  const buffers = Array.from({ length: Math.min(paths.length, 32) }, fileHashScratch);
  for (let i = 0; i < paths.length; i += buffers.length) {
    const batch = paths.slice(i, i + buffers.length);
    results.push(
      ...(await Promise.all(
        batch.map(async (path, index) =>
          project(path, await hashFile(resolve(root, path), buffers[index])),
        ),
      )),
    );
  }
  return results;
}
