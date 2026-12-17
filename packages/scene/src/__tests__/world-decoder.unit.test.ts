import type { WorldAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { validateWorldAsset, worldAssetContribution } from '../assets/world-decoder';

const guid = (n: number) => `019ea55c-c729-7e26-819f-${n.toString(16).padStart(12, '0')}`;

function world(): WorldAsset {
  return {
    kind: 'world',
    version: 1,
    cellSize: 64,
    layers: [
      { name: 'detail', activeRadius: 100, preparedRadius: 200, hysteresis: 20 },
      { name: 'proxy', activeRadius: 1000, preparedRadius: 1500, hysteresis: 0 },
    ],
    cells: [
      {
        id: '0_0_0',
        scene: guid(1),
        bounds: [0, 0, 0, 64, 10, 64],
        layer: 0,
        replaces: 1,
        assets: [0],
        entities: 3,
      },
      {
        id: 'proxy_town',
        scene: guid(2),
        bounds: [0, 0, 0, 128, 10, 128],
        layer: 1,
        assets: [0, 1],
        entities: 1,
      },
    ],
    assets: [
      { guid: guid(10), bytes: 4096 },
      { guid: guid(11), bytes: 0 },
    ],
    persistent: guid(3),
  };
}

type Edit = (
  draft: {
    -readonly [K in keyof WorldAsset]: WorldAsset[K];
  },
) => void;

describe('validateWorldAsset', () => {
  it('accepts what the cook writes', () => {
    const input = world();
    expect(validateWorldAsset(input)).toEqual({ ok: true, value: input });
  });

  it.each<[string, Edit]>([
    ['$.kind', (w) => Object.assign(w, { kind: 'scene' })],
    ['$.version', (w) => Object.assign(w, { version: 2 })],
    ['$.cellSize', (w) => Object.assign(w, { cellSize: 0 })],
    ['$.layers', (w) => Object.assign(w, { layers: [] })],
    ['$.layers[1].name', (w) => Object.assign(w, { layers: [w.layers[0], w.layers[0]] })],
    [
      '$.layers[0].preparedRadius',
      (w) => Object.assign(w, { layers: [{ ...w.layers[0], preparedRadius: 50 }, w.layers[1]] }),
    ],
    [
      '$.layers[0].hysteresis',
      (w) =>
        Object.assign(w, { layers: [{ ...w.layers[0], hysteresis: Number.NaN }, w.layers[1]] }),
    ],
    ['$.assets[0].guid', (w) => Object.assign(w, { assets: [{ guid: 'rock', bytes: 1 }] })],
    ['$.assets[0].bytes', (w) => Object.assign(w, { assets: [{ guid: guid(10), bytes: -1 }] })],
    ['$.persistent', (w) => Object.assign(w, { persistent: 'none' })],
    ['$.navigation', (w) => Object.assign(w, { navigation: 7 })],
    [
      '$.cells[1].id',
      (w) => Object.assign(w, { cells: [w.cells[0], { ...w.cells[1], id: '0_0_0' }] }),
    ],
    [
      '$.cells[0].scene',
      (w) => Object.assign(w, { cells: [{ ...w.cells[0], scene: 'cell' }, w.cells[1]] }),
    ],
    [
      '$.cells[0].objects',
      (w) => Object.assign(w, { cells: [{ ...w.cells[0], objects: 1 }, w.cells[1]] }),
    ],
    [
      '$.cells[0].bounds',
      (w) =>
        Object.assign(w, { cells: [{ ...w.cells[0], bounds: [1, 0, 0, 0, 1, 1] }, w.cells[1]] }),
    ],
    [
      '$.cells[0].layer',
      (w) => Object.assign(w, { cells: [{ ...w.cells[0], layer: 2 }, w.cells[1]] }),
    ],
    [
      '$.cells[0].replaces',
      (w) => Object.assign(w, { cells: [{ ...w.cells[0], replaces: 0 }, w.cells[1]] }),
    ],
    [
      '$.cells[0].replaces',
      (w) =>
        Object.assign(w, {
          cells: [w.cells[0], w.cells[1], { ...w.cells[0], id: 'c', replaces: 0 }].map((cell, i) =>
            i === 0 ? { ...cell, replaces: 2 } : cell,
          ),
        }),
    ],
    [
      '$.cells[1].assets[1]',
      (w) => Object.assign(w, { cells: [w.cells[0], { ...w.cells[1], assets: [0, 2] }] }),
    ],
    [
      '$.cells[0].entities',
      (w) => Object.assign(w, { cells: [{ ...w.cells[0], entities: 1.5 }, w.cells[1]] }),
    ],
  ])('names %s when it breaks the contract', (path, edit) => {
    const input = world();
    edit(input);
    expect(validateWorldAsset(input)).toMatchObject({ ok: false, error: { path } });
  });

  it('refuses an invalid world at load, where it is decoded', async () => {
    const decoded = await worldAssetContribution.decoder.decode({
      envelope: { guid: guid(9), payload: { ...world(), cellSize: -1 } },
    } as never);
    expect(decoded).toMatchObject({
      ok: false,
      error: { code: 'asset-package-invalid', expected: '$.cellSize: a finite size above 0' },
    });
    const prepare = worldAssetContribution.decoder.prepare as (input: unknown) => unknown;
    expect(prepare(world())).toMatchObject({ ok: true });
    expect(prepare({ ...world(), layers: [] })).toMatchObject({
      ok: false,
      error: { code: 'asset-invalid-value' },
    });
  });
});
