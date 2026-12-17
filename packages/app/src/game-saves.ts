import type { RecordStore } from '@forgeax/engine-platform';
import { createBrowserSaveRecords } from '@forgeax/engine-platform/browser';
import { parseToolJsonSchema, type ToolJsonSchema } from '@forgeax/engine-tool-runtime';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { GameProjectionValue } from './game-context';

export interface GameSave {
  readonly version: number;
  readonly data: GameProjectionValue;
}

export interface GameSaveFailure {
  /**
   * `unsupported-version` comes only from a {@link GameSaveFormat}: the stored
   * save is newer than the format, or older than its first migration.
   */
  readonly code: 'invalid-slot' | 'invalid-save' | 'unsupported-version' | 'storage-unavailable';
  readonly slot: string;
  readonly cause?: unknown;
  /** Stored version, for `unsupported-version`. */
  readonly version?: number;
  /** Where the data left the declared shape, for a format's `invalid-save`. */
  readonly reason?: string;
}

export interface GameSaves {
  read(slot: string): Promise<Result<GameSave | null, GameSaveFailure>>;
  write(slot: string, save: GameSave): Promise<Result<void, GameSaveFailure>>;
}

export interface GameSaveStorage {
  read(slot: string): Promise<string | null>;
  write(slot: string, bytes: string): Promise<void>;
}

const validSlot = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const maxSaveBytes = 1024 * 1024;

function validSave(save: unknown): save is GameSave {
  if (save === null || typeof save !== 'object' || Array.isArray(save)) return false;
  const record = save as Record<string, unknown>;
  return (
    Number.isSafeInteger(record.version) &&
    Number(record.version) > 0 &&
    Object.hasOwn(record, 'data')
  );
}

function checkSize(bytes: string): void {
  if (new TextEncoder().encode(bytes).byteLength > maxSaveBytes)
    throw new RangeError('Game saves must be at most 1 MiB');
}

/** Persistence is project-scoped. The game owns interpretation and migration of its data. */
export function createGameSaves(storage: GameSaveStorage): GameSaves {
  return {
    async read(slot) {
      if (!validSlot.test(slot)) return err({ code: 'invalid-slot', slot });
      let bytes: string | null;
      try {
        bytes = await storage.read(slot);
      } catch (cause) {
        return err({ code: 'storage-unavailable', slot, cause });
      }
      if (bytes === null) return ok(null);
      try {
        checkSize(bytes);
        const save: unknown = JSON.parse(bytes);
        if (!validSave(save)) return err({ code: 'invalid-save', slot });
        return ok(save);
      } catch (cause) {
        return err({ code: 'invalid-save', slot, cause });
      }
    },
    async write(slot, save) {
      if (!validSlot.test(slot)) return err({ code: 'invalid-slot', slot });
      let bytes: string;
      try {
        bytes = JSON.stringify(save, (_key, value: unknown) => {
          if (
            value === undefined ||
            typeof value === 'function' ||
            typeof value === 'symbol' ||
            (typeof value === 'number' && !Number.isFinite(value))
          )
            throw new TypeError('A game save contains a value outside JSON');
          return value;
        });
        checkSize(bytes);
        if (!validSave(JSON.parse(bytes))) return err({ code: 'invalid-save', slot });
      } catch (cause) {
        return err({ code: 'invalid-save', slot, cause });
      }
      try {
        await storage.write(slot, bytes);
        return ok(undefined);
      } catch (cause) {
        return err({ code: 'storage-unavailable', slot, cause });
      }
    },
  };
}

export function createRecordGameSaves(records: RecordStore): GameSaves {
  const signal = new AbortController().signal;
  return createGameSaves({
    async read(slot) {
      const bytes = (await records.read(slot, signal)).unwrap();
      return bytes === undefined ? null : new TextDecoder().decode(bytes);
    },
    async write(slot, value) {
      (await records.replace(slot, new TextEncoder().encode(value), signal)).unwrap();
    },
  });
}

/** Browser pages and Engine Workers share the same project slots on the current origin. */
export function createBrowserGameSaves(
  readFactory: () => IDBFactory | undefined,
  projectId: string,
): GameSaves {
  return createRecordGameSaves(createBrowserSaveRecords(readFactory, projectId));
}

/** Upgrades the data of one stored version to the next version. */
export type GameSaveMigration = (data: GameProjectionValue) => GameProjectionValue;

export interface GameSaveFormatOptions {
  /** Version written by this build of the game; a positive integer. */
  readonly version: number;
  /** Shape of the current version's data, in the JSON Schema subset tools use. */
  readonly schema: ToolJsonSchema;
  /**
   * `migrations[n]` upgrades version `n` data to version `n + 1`. The entries
   * must run without a gap from the oldest supported version to `version - 1`.
   */
  readonly migrations?: Readonly<Record<number, GameSaveMigration>>;
}

/** One save shape of a game: what it writes now and which older versions it still reads. */
export interface GameSaveFormat<Data> {
  readonly version: number;
  /**
   * Read a slot as current-version data. Older supported versions are upgraded in
   * memory; the slot is rewritten only by the next `write`.
   */
  read(saves: GameSaves, slot: string): Promise<Result<Data | null, GameSaveFailure>>;
  /** Write current-version data. Data outside the declared shape is refused. */
  write(saves: GameSaves, slot: string, data: Data): Promise<Result<void, GameSaveFailure>>;
}

/**
 * Declare a save shape once and read or write it through `GameHost.saves`.
 *
 * ```ts
 * const Progress = defineGameSaveFormat<{ level: number; coins: number }>({
 *   version: 2,
 *   schema: {
 *     type: 'object',
 *     required: ['level', 'coins'],
 *     properties: { level: { type: 'integer', minimum: 1 }, coins: { type: 'integer', minimum: 0 } },
 *   },
 *   migrations: { 1: (old) => ({ ...(old as { level: number }), coins: 0 }) },
 * });
 * const loaded = await Progress.read(host.saves, 'progress');
 * ```
 */
export function defineGameSaveFormat<Data>(options: GameSaveFormatOptions): GameSaveFormat<Data> {
  const { version, schema } = options;
  const migrations = options.migrations ?? {};
  if (!Number.isSafeInteger(version) || version < 1)
    throw new RangeError('A game save format version must be a positive integer');
  const declared = Object.keys(migrations).map(Number);
  if (declared.some((from) => !Number.isSafeInteger(from) || from < 1 || from >= version))
    throw new RangeError(`Game save migrations must start from versions 1 to ${version - 1}`);
  const oldest = declared.length === 0 ? version : Math.min(...declared);
  for (let from = oldest; from < version; from++)
    if (typeof migrations[from] !== 'function')
      throw new RangeError(`Game save format ${version} has no migration from version ${from}`);
  const check = (data: unknown) => parseToolJsonSchema<Data>(data, schema);
  return {
    version,
    async read(saves, slot) {
      const stored = await saves.read(slot);
      if (!stored.ok) return stored;
      if (stored.value === null) return ok(null);
      const from = stored.value.version;
      if (from > version || from < oldest)
        return err({ code: 'unsupported-version', slot, version: from });
      let data = stored.value.data;
      try {
        for (let step = from; step < version; step++)
          data = (migrations[step] as GameSaveMigration)(data);
      } catch (cause) {
        return err({ code: 'invalid-save', slot, version: from, cause });
      }
      const parsed = check(data);
      return parsed.ok
        ? ok(parsed.value)
        : err({ code: 'invalid-save', slot, version: from, reason: parsed.error });
    },
    async write(saves, slot, data) {
      const parsed = check(data);
      if (!parsed.ok) return err({ code: 'invalid-save', slot, reason: parsed.error });
      return saves.write(slot, { version, data: data as GameProjectionValue });
    },
  };
}
