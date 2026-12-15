import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type DdcEntry,
  type DdcEntryInput,
  DdcEntryStore,
  type StagedDdcEntry,
} from './entry-store.js';
import { DdcStoreError } from './errors.js';
import { canonicalDdcJson } from './key.js';

export type DdcLifecycleState = 'missing' | 'cooking' | 'current' | 'stale' | 'failed';

export interface DdcLease {
  readonly guid: string;
  readonly desiredKey: string;
  readonly attempt: string;
  readonly generation: number;
  readonly expectedRevision: number;
  readonly instanceId: string;
  readonly expiresAt: number;
}

export interface DdcHead {
  readonly guid: string;
  readonly desiredKey: string;
  readonly state: DdcLifecycleState;
  readonly currentKey: string | undefined;
  readonly lastKnownGoodKey: string | undefined;
  readonly revision?: number;
  readonly generation?: number;
  readonly activeLease?: DdcLease;
  readonly failure?: { readonly code: string; readonly detail: string };
}

export interface DdcCurrentEntry {
  readonly head: DdcHead;
  readonly entry: DdcEntry | null;
}

export type DdcCommitResult =
  | {
      readonly result: 'current';
      /** The head accepted by this CAS, independent of later writers. */
      readonly head: DdcHead;
      readonly restoreFence: DdcRestoreFence;
    }
  | {
      readonly result: 'invalid';
      readonly key: string;
      readonly revision: number;
      readonly restoreFence: DdcRestoreFence;
    }
  | {
      readonly result: 'stale' | 'lease-lost';
      readonly key: string;
      readonly revision: number;
    };

export interface DdcRestoreFence {
  readonly attempt: string;
  readonly generation: number;
  readonly revision: number;
  readonly desiredKey: string;
  readonly outcome: 'current' | 'invalid' | 'failed';
  readonly key?: string;
  readonly currentKey?: string;
  readonly lastKnownGoodKey?: string;
  readonly failure?: { readonly code: string; readonly detail: string };
}

export interface DdcRestoreResult {
  readonly result: 'restored' | 'not-owner';
  readonly revision: number;
  readonly generation?: number;
}

export type DdcRollbackSnapshot = Omit<DdcHead, 'activeLease'>;

export interface DdcBeginResult {
  readonly lease: DdcLease;
  readonly previousHead: DdcRollbackSnapshot;
}

export interface DdcPublicationAttempt extends DdcBeginResult {
  commit(): Promise<DdcCommitResult>;
  discard(): Promise<void>;
  restore(): Promise<DdcRestoreResult>;
}

interface HeadRecord {
  readonly guid: string;
  readonly desiredKey: string;
  readonly revision: number;
  readonly currentKey?: string;
  readonly lastKnownGoodKey?: string;
  readonly generation?: number;
  readonly active?: DdcLease;
  readonly stale?: boolean;
  readonly empty?: boolean;
  readonly failure?: {
    readonly desiredKey: string;
    readonly code: string;
    readonly detail: string;
  };
}

interface GenerationRecord {
  readonly schemaVersion: 'forgeax-ddc-generation/v2';
  readonly next: number;
}

const LOCK_WAIT_MS = 10;
const LOCK_TIMEOUT_MS = 5000;
const LEASE_TTL_MS = 30_000;

const headFile = (heads: string, guid: string) => join(heads, `${encodeURIComponent(guid)}.json`);
const lockFile = (root: string, name: string) =>
  join(root, 'locks', `${encodeURIComponent(name)}.lock`);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const defined = <T extends Record<string, unknown>>(
  o: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isOpt = <T>(v: unknown, pred: (x: unknown) => x is T): v is T | undefined =>
  v === undefined || pred(v);

function isLeaseRecord(v: unknown): v is DdcLease {
  return (
    isRecord(v) &&
    isString(v.guid) &&
    isString(v.desiredKey) &&
    isString(v.attempt) &&
    isNonNegInt(v.generation) &&
    isNonNegInt(v.expectedRevision) &&
    isString(v.instanceId) &&
    typeof v.expiresAt === 'number' &&
    Number.isFinite(v.expiresAt)
  );
}

function isHeadRecord(v: unknown): v is HeadRecord {
  return (
    isRecord(v) &&
    isString(v.guid) &&
    isString(v.desiredKey) &&
    isNonNegInt(v.revision) &&
    isOpt(v.currentKey, isString) &&
    isOpt(v.lastKnownGoodKey, isString) &&
    (v.generation === undefined || (isNonNegInt(v.generation) && v.generation > 0)) &&
    isOpt(v.active, isLeaseRecord) &&
    isOpt(v.stale, isBool) &&
    isOpt(v.empty, isBool) &&
    (v.failure === undefined ||
      (isRecord(v.failure) &&
        isString(v.failure.desiredKey) &&
        isString(v.failure.code) &&
        isString(v.failure.detail)))
  );
}

const HEAD_ERROR_DETAILS = {
  'syntax-invalid': 'DDC head JSON is syntactically invalid',
  'schema-invalid': 'DDC head record does not match the lifecycle schema',
  unreadable: 'DDC head file is not readable',
} as const;

const leaseExpired = (
  init: Omit<ConstructorParameters<typeof DdcStoreError>[0], 'code' | 'rootKind'>,
) => new DdcStoreError({ code: 'ddc-lease-expired', rootKind: 'project-ddc', ...init });

const malformedHeadError = (actual: keyof typeof HEAD_ERROR_DETAILS) =>
  new DdcStoreError({
    code: 'ddc-head-conflict',
    detail: HEAD_ERROR_DETAILS[actual],
    expected: 'a valid DDC head record',
    actual,
    owner: 'engine-ddc',
    rootKind: 'project-ddc',
  });

const nextLastKnownGood = (
  previous: Pick<HeadRecord, 'currentKey' | 'lastKnownGoodKey'> | null,
  targetKey: string,
): string | undefined =>
  previous?.currentKey !== undefined && previous.currentKey !== targetKey
    ? previous.currentKey
    : previous?.lastKnownGoodKey;

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, path);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Cross-process mkdir lock; a lock owned by a dead PID is reclaimable. */
export async function withDdcLock<T>(
  root: string,
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  const path = lockFile(root, name);
  const ownerPath = join(path, 'owner.json');
  await mkdir(join(root, 'locks'), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      await mkdir(path);
      await writeFile(ownerPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      try {
        return await operation();
      } finally {
        await rm(path, { recursive: true, force: true });
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      const ownerPid = await readFile(ownerPath, 'utf8')
        .then((s) => (JSON.parse(s) as { pid?: number }).pid)
        .catch(() => undefined);
      if (ownerPid !== undefined && !isPidAlive(ownerPid)) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw leaseExpired(
          ownerPid === undefined
            ? {
                detail: `DDC lock ${name} did not publish an owner record`,
                hint: 'inspect the lock owner and retry after the incomplete instance exits',
                expected: 'a lock owner record',
                actual: { path },
              }
            : {
                detail: `DDC lock ${name} remained owned by process ${ownerPid}`,
                hint: 'inspect the owner and retry after the stale instance exits',
                expected: 'an available project lock',
                actual: { ownerPid },
                lease: String(ownerPid),
              },
        );
      await delay(LOCK_WAIT_MS);
    }
  }
}

export class DdcLifecycle {
  private readonly heads: string;
  private readonly entries: DdcEntryStore;
  private readonly root: string;
  private readonly leaseTtlMs: number;

  public constructor(root: string, options?: { readonly leaseTtlMs?: number }) {
    this.root = root;
    this.heads = join(root, 'heads');
    this.entries = new DdcEntryStore(root);
    this.leaseTtlMs = options?.leaseTtlMs ?? LEASE_TTL_MS;
  }

  private withHeadLock<T>(guid: string, operation: () => Promise<T>): Promise<T> {
    return withDdcLock(this.root, `head-${guid}`, operation);
  }

  public async inspect(guid: string, desiredKey: string): Promise<DdcHead> {
    return this.projectHead(guid, desiredKey, await this.read(guid));
  }

  /** Read the accepted entry for a GUID without making callers reconstruct head paths. */
  public async readCurrentEntry(guid: string): Promise<DdcCurrentEntry> {
    const record = await this.read(guid);
    const checked =
      record?.currentKey === undefined ? null : await this.entries.readChecked(record.currentKey);
    const head = this.projectValidatedHead(guid, record?.desiredKey ?? '', record, checked);
    const entry = head.state === 'current' && checked?.ok === true ? checked.value : null;
    if (entry === null) return { head, entry: null };
    return this.withHeadLock(guid, async () =>
      canonicalDdcJson(await this.read(guid)) === canonicalDdcJson(record)
        ? { head, entry }
        : { head: { ...head, state: 'stale' }, entry: null },
    );
  }

  /** Stage one immutable entry while keeping its publication lease alive. */
  public async stagePublication(entry: DdcEntryInput): Promise<DdcPublicationAttempt> {
    const { lease: initialLease, previousHead } = await this.beginWithSnapshot(
      entry.guid,
      entry.key,
    );
    let lease = initialLease;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fence: DdcRestoreFence | undefined;
    let committing: Promise<DdcCommitResult> | undefined;
    const stop = () => {
      active = false;
      clearTimeout(timer);
    };
    const heartbeat = () => {
      timer = setTimeout(
        () => {
          if (!active) return;
          void this.heartbeat(lease)
            .then((updated) => {
              if (!active) return;
              lease = updated;
              heartbeat();
            })
            .catch(() => {});
        },
        Math.max(1, Math.floor((lease.expiresAt - Date.now()) / 2)),
      );
      timer.unref?.();
    };
    const fail = (code: string, cause: unknown) =>
      this.fail(lease, { code, detail: cause instanceof Error ? cause.message : String(cause) });
    heartbeat();
    let staged: StagedDdcEntry;
    try {
      staged = await this.entries.stage(entry);
    } catch (cause) {
      stop();
      await fail('ddc-entry-stage-failed', cause);
      throw cause;
    }
    const discardStaging = () => this.entries.discard(staged);
    return {
      get lease() {
        return lease;
      },
      previousHead,
      commit: async () => {
        if (committing !== undefined || !active)
          throw new Error('DDC publication attempt is closed');
        committing = (async () => {
          try {
            const result = await this.commit(lease, entry.key, staged);
            if (result.result === 'current' || result.result === 'invalid')
              fence = result.restoreFence;
            return result;
          } catch (cause) {
            stop();
            try {
              fence = await fail('ddc-entry-publish-failed', cause);
            } finally {
              await discardStaging().catch(() => {});
            }
            throw cause;
          } finally {
            stop();
          }
        })();
        return committing;
      },
      discard: async () => {
        if (!active) return;
        stop();
        try {
          await this.discard(lease);
        } finally {
          // Let an in-flight immutable write finish before removing its staging.
          if (committing !== undefined) await committing.catch(() => {});
          await discardStaging();
        }
      },
      restore: async () => {
        stop();
        if (committing !== undefined) await committing.catch(() => {});
        try {
          return await this.restoreIfCurrent(previousHead, lease, fence);
        } finally {
          await discardStaging().catch(() => {});
        }
      },
    };
  }

  /** Begin a lease and capture the accepted rollback snapshot under one head lock. */
  public async beginWithSnapshot(guid: string, desiredKey: string): Promise<DdcBeginResult> {
    return this.withHeadLock(guid, async () => {
      const previous = await this.read(guid);
      const previousHead = await this.projectHead(guid, desiredKey, previous, false);
      const generation = await this.allocateGeneration(previous?.generation ?? 0);
      const lease: DdcLease = {
        guid,
        desiredKey,
        attempt: randomUUID(),
        generation,
        expectedRevision: previous?.revision ?? 0,
        instanceId: `${process.pid}:${randomUUID()}`,
        expiresAt: Date.now() + this.leaseTtlMs,
      };
      const lastKnownGoodKey = nextLastKnownGood(previous, desiredKey);
      await this.write({
        guid,
        desiredKey,
        revision: previous?.revision ?? 0,
        generation,
        active: lease,
        ...defined({ currentKey: previous?.currentKey, lastKnownGoodKey }),
      });
      return { lease, previousHead };
    });
  }

  public async begin(guid: string, desiredKey: string): Promise<DdcLease> {
    return (await this.beginWithSnapshot(guid, desiredKey)).lease;
  }

  public async commit(
    lease: DdcLease,
    validatedKey: string,
    staged?: StagedDdcEntry,
  ): Promise<DdcCommitResult> {
    const entry =
      staged === undefined
        ? await this.entries.read(validatedKey)
        : await this.entries.publishForCommit(staged);
    return this.withHeadLock<DdcCommitResult>(lease.guid, async () => {
      const current = await this.read(lease.guid);
      const active = current?.active;
      if (current === null || active?.attempt !== lease.attempt)
        return { result: 'lease-lost', key: validatedKey, revision: current?.revision ?? 0 };
      if (Date.now() > active.expiresAt)
        throw leaseExpired({
          detail: 'cook lease expired before commit fencing',
          expected: { attempt: lease.attempt, revision: lease.expectedRevision },
          actual: { revision: current.revision },
          owner: 'engine-ddc',
          generation: lease.generation,
          lease: lease.attempt,
          revision: current.revision,
        });
      if (
        current.revision !== lease.expectedRevision ||
        current.desiredKey !== lease.desiredKey ||
        validatedKey !== lease.desiredKey
      ) {
        await this.write({ ...current, stale: true });
        return { result: 'stale', key: validatedKey, revision: current.revision };
      }
      if (entry === null || entry.guid !== lease.guid || entry.receipt.key !== validatedKey) {
        const restoreFence = await this.writeFailureHead(lease, current, 'invalid', {
          code: 'entry-invalid',
          detail: 'validated DDC key has no readable entry for this asset',
        });
        return {
          result: 'invalid',
          key: validatedKey,
          revision: restoreFence.revision,
          restoreFence,
        };
      }
      const lastKnownGoodKey = nextLastKnownGood(current, validatedKey);
      const nextRevision = current.revision + 1;
      const accepted: HeadRecord = {
        guid: lease.guid,
        desiredKey: lease.desiredKey,
        revision: nextRevision,
        generation: lease.generation,
        currentKey: validatedKey,
        stale: false,
        ...defined({ lastKnownGoodKey }),
      };
      await this.write(accepted);
      return {
        result: 'current',
        head: {
          guid: accepted.guid,
          desiredKey: accepted.desiredKey,
          state: 'current',
          currentKey: validatedKey,
          lastKnownGoodKey: accepted.lastKnownGoodKey,
          revision: accepted.revision,
          ...defined({ generation: accepted.generation }),
        },
        restoreFence: {
          attempt: lease.attempt,
          generation: lease.generation,
          revision: nextRevision,
          desiredKey: lease.desiredKey,
          outcome: 'current',
          key: validatedKey,
          currentKey: validatedKey,
          ...defined({ lastKnownGoodKey }),
        },
      };
    });
  }

  public async fail(
    lease: DdcLease,
    failure: { readonly code: string; readonly detail: string },
  ): Promise<DdcRestoreFence | undefined> {
    return this.withHeadLock(lease.guid, async () => {
      const current = await this.read(lease.guid);
      if (current?.active?.attempt !== lease.attempt) return;
      return this.writeFailureHead(lease, current, 'failed', failure);
    });
  }

  private async writeFailureHead(
    lease: DdcLease,
    current: HeadRecord,
    outcome: 'invalid' | 'failed',
    failure: { readonly code: string; readonly detail: string },
  ): Promise<DdcRestoreFence> {
    const { guid, attempt, desiredKey, generation } = lease;
    const locator = {
      desiredKey,
      generation,
      revision: current.revision + 1,
      ...defined({
        currentKey: outcome === 'failed' ? current.currentKey : undefined,
        lastKnownGoodKey: current.lastKnownGoodKey,
      }),
    };
    await this.write({ guid, ...locator, failure: { desiredKey, ...failure } });
    return { attempt, ...locator, outcome, failure };
  }

  public async heartbeat(lease: DdcLease): Promise<DdcLease> {
    return this.withHeadLock(lease.guid, async () => {
      const current = await this.read(lease.guid);
      if (
        current?.active?.attempt !== lease.attempt ||
        current.revision !== lease.expectedRevision ||
        current.desiredKey !== lease.desiredKey ||
        Date.now() > current.active.expiresAt
      )
        throw leaseExpired({
          detail: 'heartbeat requires the current unexpired cook lease',
          expected: lease.attempt,
          actual: current?.active?.attempt,
          lease: lease.attempt,
          generation: lease.generation,
        });
      const refreshed = { ...current.active, expiresAt: Date.now() + this.leaseTtlMs };
      await this.write({ ...current, active: refreshed });
      return refreshed;
    });
  }

  public async discard(lease: DdcLease): Promise<void> {
    await this.withHeadLock(lease.guid, async () => {
      const current = await this.read(lease.guid);
      if (current?.active?.attempt !== lease.attempt) return;
      const { active: _active, ...withoutActive } = current;
      await this.write({
        ...withoutActive,
        revision: current.revision + 1,
        generation: lease.generation,
        stale: current.currentKey === undefined,
      });
    });
  }

  /** Restore only when this exact attempt still owns the mutable head. */
  public async restoreIfCurrent(
    snapshot: DdcRollbackSnapshot,
    lease: DdcLease,
    fence?: DdcRestoreFence,
  ): Promise<DdcRestoreResult> {
    return this.withHeadLock(lease.guid, async () => {
      const current = await this.read(lease.guid);
      const owns =
        current !== null &&
        current.guid === snapshot.guid &&
        ((current.active?.attempt === lease.attempt &&
          current.active.generation === lease.generation &&
          current.active.desiredKey === lease.desiredKey) ||
          (fence !== undefined && this.matchesRestoreFence(current, lease, fence)));
      if (!owns)
        return {
          result: 'not-owner',
          revision: current?.revision ?? 0,
          ...defined({ generation: current?.generation }),
        };
      const nextRevision = current.revision + 1;
      const generation = Math.max(
        current.generation ?? 0,
        lease.generation,
        snapshot.generation ?? 0,
      );
      await this.write({
        guid: snapshot.guid,
        desiredKey: snapshot.desiredKey,
        revision: nextRevision,
        generation,
        ...defined({
          currentKey: snapshot.currentKey,
          lastKnownGoodKey: snapshot.lastKnownGoodKey,
          empty: snapshot.state === 'missing' ? true : undefined,
          stale: snapshot.state === 'stale' ? true : undefined,
          failure:
            snapshot.failure === undefined
              ? undefined
              : { desiredKey: snapshot.desiredKey, ...snapshot.failure },
        }),
      });
      return { result: 'restored', revision: nextRevision, generation };
    });
  }

  private matchesRestoreFence(
    current: HeadRecord,
    lease: DdcLease,
    fence: DdcRestoreFence,
  ): boolean {
    if (
      fence.attempt !== lease.attempt ||
      fence.generation !== lease.generation ||
      current.active !== undefined ||
      current.revision !== fence.revision ||
      current.generation !== fence.generation ||
      current.desiredKey !== fence.desiredKey ||
      current.currentKey !== fence.currentKey ||
      current.lastKnownGoodKey !== fence.lastKnownGoodKey
    )
      return false;
    if (fence.outcome === 'current')
      return (
        fence.key !== undefined &&
        current.currentKey === fence.key &&
        current.failure === undefined &&
        current.stale !== true
      );
    return (
      fence.failure !== undefined &&
      current.failure !== undefined &&
      current.failure.desiredKey === fence.desiredKey &&
      current.failure.code === fence.failure.code &&
      current.failure.detail === fence.failure.detail &&
      (fence.outcome !== 'invalid' || fence.currentKey === undefined)
    );
  }

  private async projectHead(
    guid: string,
    desiredKey: string,
    record: HeadRecord | null,
    includeActive = true,
  ): Promise<DdcHead> {
    const checked =
      record?.currentKey === undefined ? null : await this.entries.readChecked(record.currentKey);
    return this.projectValidatedHead(guid, desiredKey, record, checked, includeActive);
  }

  private projectValidatedHead(
    guid: string,
    desiredKey: string,
    record: HeadRecord | null,
    currentEntry: Awaited<ReturnType<DdcEntryStore['readChecked']>> | null,
    includeActive = true,
  ): DdcHead {
    if (record === null)
      return {
        guid,
        desiredKey,
        state: 'missing',
        currentKey: undefined,
        lastKnownGoodKey: undefined,
        revision: 0,
      };
    const failure =
      record.failure?.desiredKey === desiredKey
        ? { code: record.failure.code, detail: record.failure.detail }
        : currentEntry !== null && !currentEntry.ok
          ? { code: currentEntry.error.code, detail: currentEntry.error.detail }
          : undefined;
    const currentValue = currentEntry?.ok === true ? currentEntry.value : null;
    const state: DdcLifecycleState =
      failure !== undefined
        ? 'failed'
        : record.currentKey === desiredKey && currentValue?.guid === guid
          ? 'current'
          : record.stale === true
            ? 'stale'
            : includeActive && record.active?.desiredKey === desiredKey
              ? 'cooking'
              : record.empty === true
                ? 'missing'
                : 'stale';
    return {
      guid,
      desiredKey,
      state,
      currentKey: record.currentKey,
      lastKnownGoodKey: record.lastKnownGoodKey,
      revision: record.revision,
      ...defined({
        generation: record.generation,
        activeLease: includeActive ? record.active : undefined,
        failure,
      }),
    };
  }

  private async allocateGeneration(minimumExclusive = 0): Promise<number> {
    return withDdcLock(this.root, 'generation-counter', async () => {
      const path = join(this.root, 'generations', 'counter.json');
      await mkdir(join(this.root, 'generations'), { recursive: true });
      let next = 1;
      try {
        const record = JSON.parse(await readFile(path, 'utf8')) as GenerationRecord;
        if (
          record.schemaVersion === 'forgeax-ddc-generation/v2' &&
          Number.isSafeInteger(record.next) &&
          record.next >= 1
        )
          next = Math.max(1, record.next);
      } catch {
        // A missing counter is the first allocation, not an implicit legacy fallback.
      }
      next = Math.max(next, minimumExclusive + 1);
      await writeAtomicJson(path, { schemaVersion: 'forgeax-ddc-generation/v2', next: next + 1 });
      return next;
    });
  }

  private async read(guid: string): Promise<HeadRecord | null> {
    const path = headFile(this.heads, guid);
    let source: string;
    try {
      source = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as { readonly code?: unknown } | null)?.code === 'ENOENT') return null;
      throw malformedHeadError('unreadable');
    }
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch {
      throw malformedHeadError('syntax-invalid');
    }
    if (!isHeadRecord(value) || value.guid !== guid) throw malformedHeadError('schema-invalid');
    return value;
  }

  private async write(record: HeadRecord): Promise<void> {
    await mkdir(this.heads, { recursive: true });
    await writeAtomicJson(headFile(this.heads, record.guid), record);
  }
}
