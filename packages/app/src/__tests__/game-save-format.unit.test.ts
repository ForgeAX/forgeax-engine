import { describe, expect, it } from 'vitest';
import { createGameSaves, defineGameSaveFormat, type GameSaves } from '../game-saves';

interface Progress {
  readonly level: number;
  readonly coins: number;
  readonly name: string;
}

const schema = {
  type: 'object',
  required: ['level', 'coins', 'name'],
  additionalProperties: false,
  properties: {
    level: { type: 'integer', minimum: 1 },
    coins: { type: 'integer', minimum: 0 },
    name: { type: 'string', minLength: 1 },
  },
} as const;

// Version 1 stored { stage }, version 2 { level, coins }, version 3 adds name.
const Progress = defineGameSaveFormat<Progress>({
  version: 3,
  schema,
  migrations: {
    1: (old) => ({ level: (old as { stage: number }).stage + 1, coins: 0 }),
    2: (old) => ({ ...(old as { level: number; coins: number }), name: 'Player' }),
  },
});

/** The real GameSaves over an in-memory slot table. */
function memorySaves(): { saves: GameSaves; slots: Map<string, string> } {
  const slots = new Map<string, string>();
  const saves = createGameSaves({
    read: async (slot) => slots.get(slot) ?? null,
    write: async (slot, bytes) => {
      slots.set(slot, bytes);
    },
  });
  return { saves, slots };
}

describe('game save format', () => {
  it('writes the current version and reads it back', async () => {
    const { saves, slots } = memorySaves();
    const data = { level: 4, coins: 12, name: 'Ada' };
    expect((await Progress.write(saves, 'progress', data)).ok).toBe(true);
    expect(JSON.parse(slots.get('progress') ?? '')).toEqual({ version: 3, data });
    expect(await Progress.read(saves, 'progress')).toEqual({ ok: true, value: data });
  });

  it('reads an empty slot as null', async () => {
    const { saves } = memorySaves();
    expect(await Progress.read(saves, 'progress')).toEqual({ ok: true, value: null });
  });

  it('upgrades every older supported version through the whole chain', async () => {
    const { saves, slots } = memorySaves();
    slots.set('one', JSON.stringify({ version: 1, data: { stage: 2 } }));
    slots.set('two', JSON.stringify({ version: 2, data: { level: 5, coins: 7 } }));
    expect(await Progress.read(saves, 'one')).toEqual({
      ok: true,
      value: { level: 3, coins: 0, name: 'Player' },
    });
    expect(await Progress.read(saves, 'two')).toEqual({
      ok: true,
      value: { level: 5, coins: 7, name: 'Player' },
    });
    // Reading does not rewrite the slot.
    expect(JSON.parse(slots.get('one') ?? '').version).toBe(1);
  });

  it('refuses a save from a newer build or from before the first migration', async () => {
    const { saves, slots } = memorySaves();
    slots.set('newer', JSON.stringify({ version: 4, data: { level: 1, coins: 0, name: 'x' } }));
    const newer = await Progress.read(saves, 'newer');
    expect(newer).toMatchObject({ ok: false, error: { code: 'unsupported-version', version: 4 } });
    const fromTwo = defineGameSaveFormat<Progress>({
      version: 3,
      schema,
      migrations: { 2: (old) => old },
    });
    slots.set('old', JSON.stringify({ version: 1, data: { stage: 2 } }));
    expect(await fromTwo.read(saves, 'old')).toMatchObject({
      ok: false,
      error: { code: 'unsupported-version', version: 1 },
    });
  });

  it('reports where stored data leaves the declared shape', async () => {
    const { saves, slots } = memorySaves();
    slots.set('bad', JSON.stringify({ version: 3, data: { level: 0, coins: 1, name: 'x' } }));
    expect(await Progress.read(saves, 'bad')).toMatchObject({
      ok: false,
      error: { code: 'invalid-save', slot: 'bad', reason: expect.stringContaining('$.level') },
    });
    slots.set(
      'extra',
      JSON.stringify({ version: 3, data: { level: 1, coins: 1, name: 'x', hp: 3 } }),
    );
    expect(await Progress.read(saves, 'extra')).toMatchObject({
      ok: false,
      error: { code: 'invalid-save', reason: expect.stringContaining('$.hp') },
    });
  });

  it('reports a migration that throws or produces the wrong shape', async () => {
    const { saves, slots } = memorySaves();
    slots.set('one', JSON.stringify({ version: 1, data: null }));
    const thrown = await Progress.read(saves, 'one');
    expect(thrown).toMatchObject({ ok: false, error: { code: 'invalid-save', version: 1 } });
    expect((thrown as { error: { cause?: unknown } }).error.cause).toBeInstanceOf(TypeError);
    slots.set('two', JSON.stringify({ version: 2, data: { level: 'five', coins: 7 } }));
    expect(await Progress.read(saves, 'two')).toMatchObject({
      ok: false,
      error: { code: 'invalid-save', version: 2, reason: expect.stringContaining('$.level') },
    });
  });

  it('refuses to write data outside the declared shape and leaves the slot alone', async () => {
    const { saves, slots } = memorySaves();
    const result = await Progress.write(saves, 'progress', {
      level: 1,
      coins: -1,
      name: 'x',
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-save' } });
    expect(slots.has('progress')).toBe(false);
  });

  it('passes storage and slot failures through unchanged', async () => {
    const { saves } = memorySaves();
    expect(await Progress.read(saves, 'Bad Slot')).toMatchObject({
      ok: false,
      error: { code: 'invalid-slot' },
    });
    const broken = createGameSaves({
      read: async () => {
        throw new Error('offline');
      },
      write: async () => {
        throw new Error('offline');
      },
    });
    expect(await Progress.read(broken, 'progress')).toMatchObject({
      ok: false,
      error: { code: 'storage-unavailable' },
    });
    expect(
      await Progress.write(broken, 'progress', { level: 1, coins: 0, name: 'x' }),
    ).toMatchObject({ ok: false, error: { code: 'storage-unavailable' } });
  });

  it('rejects a format whose migrations leave a gap or name an impossible version', () => {
    expect(() =>
      defineGameSaveFormat({ version: 3, schema, migrations: { 1: (old) => old } }),
    ).toThrow(/no migration from version 2/);
    expect(() =>
      defineGameSaveFormat({ version: 2, schema, migrations: { 2: (old) => old } }),
    ).toThrow(RangeError);
    expect(() => defineGameSaveFormat({ version: 0, schema })).toThrow(RangeError);
    expect(defineGameSaveFormat({ version: 1, schema }).version).toBe(1);
  });
});
