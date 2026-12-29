import type { RecordStore } from '@forgeax/engine-platform';
import { createBrowserSaveRecords } from '@forgeax/engine-platform/browser';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { GameProjectionValue } from './game-context';

type SaveJsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

/** Small JSON Schema subset validated locally so game saves stay dependency-free on the runtime path. */
export interface GameSaveJsonSchema {
  readonly type?: SaveJsonSchemaType | readonly SaveJsonSchemaType[];
  readonly properties?: Readonly<Record<string, GameSaveJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: GameSaveJsonSchema;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly minLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly description?: string;
}

interface SaveSchemaFailure {
  readonly path: string;
  readonly message: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameSaveJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameSaveJson(item, right[index]))
    );
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameSaveJson(left[key], right[key]))
  );
}

const SAVE_SCHEMA_TYPE_CHECKS: Readonly<Record<SaveJsonSchemaType, (v: unknown) => boolean>> = {
  null: (v) => v === null,
  array: Array.isArray,
  object: isPlainRecord,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isSafeInteger(v),
  boolean: (v) => typeof v === 'boolean',
};

function matchesSaveSchemaType(type: GameSaveJsonSchema['type'], value: unknown): boolean {
  if (type === undefined) return true;
  return typeof type === 'object'
    ? type.some((candidate) => matchesSaveSchemaType(candidate, value))
    : SAVE_SCHEMA_TYPE_CHECKS[type](value);
}

function validateSaveArray(
  value: unknown[],
  schema: GameSaveJsonSchema,
  path: string,
): SaveSchemaFailure | undefined {
  if (schema.minItems !== undefined && value.length < schema.minItems)
    return { path, message: `must contain at least ${schema.minItems} items` };
  if (schema.maxItems !== undefined && value.length > schema.maxItems)
    return { path, message: `must contain at most ${schema.maxItems} items` };
  if (schema.uniqueItems === true) {
    for (let i = 0; i < value.length; i += 1) {
      for (let p = 0; p < i; p += 1) {
        if (sameSaveJson(value[i], value[p]))
          return { path: `${path}[${i}]`, message: 'must be unique' };
      }
    }
  }
  if (schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const failure = validateSaveSchema(value[i], schema.items, `${path}[${i}]`);
      if (failure !== undefined) return failure;
    }
  }
  return undefined;
}

function validateSaveObject(
  value: Record<string, unknown>,
  schema: GameSaveJsonSchema,
  path: string,
): SaveSchemaFailure | undefined {
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? []) {
    if (!(key in value)) return { path: `${path}.${key}`, message: 'is required' };
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) return { path: `${path}.${key}`, message: 'is not declared' };
    }
  }
  for (const [key, child] of Object.entries(properties)) {
    if (!(key in value)) continue;
    const failure = validateSaveSchema(value[key], child, `${path}.${key}`);
    if (failure !== undefined) return failure;
  }
  return undefined;
}

function validateSaveSchema(
  value: unknown,
  schema: GameSaveJsonSchema,
  path: string,
): SaveSchemaFailure | undefined {
  if (!matchesSaveSchemaType(schema.type, value))
    return { path, message: `expected ${schema.type ?? 'a value'}` };
  if (schema.enum !== undefined && !schema.enum.some((c) => sameSaveJson(c, value)))
    return { path, message: 'expected one of the declared enum values' };
  if (schema.const !== undefined && !sameSaveJson(schema.const, value))
    return { path, message: 'expected the declared constant value' };
  if (
    typeof value === 'string' &&
    schema.minLength !== undefined &&
    value.length < schema.minLength
  )
    return { path, message: `must contain at least ${schema.minLength} characters` };
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      return { path, message: `must be at least ${schema.minimum}` };
    if (schema.maximum !== undefined && value > schema.maximum)
      return { path, message: `must be at most ${schema.maximum}` };
  }
  if (Array.isArray(value)) return validateSaveArray(value, schema, path);
  if (isPlainRecord(value)) return validateSaveObject(value, schema, path);
  return undefined;
}

function parseSaveJsonSchema<T>(value: unknown, schema: GameSaveJsonSchema): Result<T, string> {
  const failure = validateSaveSchema(value, schema, '$');
  return failure === undefined ? ok(value as T) : err(`${failure.path}: ${failure.message}`);
}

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
  readonly schema: GameSaveJsonSchema;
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
  const check = (data: unknown) => parseSaveJsonSchema<Data>(data, schema);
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
