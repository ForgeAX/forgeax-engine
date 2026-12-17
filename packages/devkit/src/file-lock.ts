import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';

export function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Signal zero treats a process owned by another user as alive. */
export function processAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return errnoCode(cause) === 'EPERM';
  }
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      done();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Creates a file exclusively (`wx`); returns false when it already exists. */
export async function tryCreateExclusiveFile(
  path: string,
  text: string,
  mode?: number,
): Promise<boolean> {
  try {
    await writeFile(path, text, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    return true;
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') return false;
    throw error;
  }
}

/** Removes a lock file only while it still holds `expected` verbatim. */
export async function removeFileIfExact(path: string, expected: string): Promise<void> {
  const current = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (current === expected) await rm(path, { force: true });
}

export async function fileAgeMs(path: string, fallbackMs = 0): Promise<number> {
  return stat(path).then(
    (info) => Date.now() - info.mtimeMs,
    () => fallbackMs,
  );
}

export interface PollingLockOptions {
  readonly dir: string;
  readonly pollMs: number;
  readonly deadline?: number;
  readonly tryAcquire: () => Promise<(() => Promise<void>) | undefined>;
  /** Return true when a stale lock was removed and acquisition should retry immediately. */
  readonly recoverStale: () => Promise<boolean>;
}

/** Shared polling loop for stale-PID file and directory locks. */
export async function acquirePollingLock(
  options: PollingLockOptions,
): Promise<(() => Promise<void>) | undefined> {
  await mkdir(options.dir, { recursive: true });
  for (;;) {
    const release = await options.tryAcquire();
    if (release !== undefined) return release;
    if (await options.recoverStale()) continue;
    if (options.deadline !== undefined && Date.now() >= options.deadline) return undefined;
    await sleepWithSignal(options.pollMs);
  }
}
