import type { SceneAsset, SceneEntity } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { partitionScene, worldCellsOf } from '../streaming/scene-partition';
import { createWorldStreaming } from '../streaming/world-streaming';

const entity = (components: Record<string, unknown>): SceneEntity =>
  ({ components }) as unknown as SceneEntity;
const at = (x: number, z: number, more: Record<string, unknown> = {}) =>
  entity({ Transform: { pos: [x, 0, z] }, ...more });

const authored: SceneAsset = {
  kind: 'scene',
  entities: {
    sun: entity({ DirectionalLight: { intensity: 3 } }),
    sunTarget: entity({ ChildOf: { parent: 'sun' } }),
    houseA: at(10, 10),
    // Child positions are local: this roof sits at world (10, 6, 10) under a scaled parent.
    roofA: entity({ Transform: { pos: [0, 3, 0] }, ChildOf: { parent: 'houseAFrame' } }),
    houseAFrame: entity({
      Transform: { pos: [0, 0, 0], scale: [2, 2, 2] },
      ChildOf: { parent: 'houseA' },
    }),
    // Rotated a quarter turn about Y: its child one meter along local X lands on world -Z.
    mill: entity({
      Transform: { pos: [60, 0, 10], quat: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    }),
    sail: entity({ Transform: { pos: [1, 0, 0] }, ChildOf: { parent: 'mill' } }),
    houseB: at(-5, 70),
    townProxy: at(20, 20, { Tag: { proxy: true } }),
    farProxy: at(900, 900, { Tag: { proxy: true } }),
    lone: at(-300, -300),
  },
};

const isProxy = (_key: string, value: SceneEntity) =>
  (value.components as Record<string, unknown>).Tag !== undefined;

it('keeps subtrees together and bounds them in world space', () => {
  const result = partitionScene(authored, {
    layers: [
      { name: 'proxy', cellSize: 200, select: isProxy },
      { name: 'detail', cellSize: 50, replaces: 'proxy' },
    ],
    extentOf: () => 1,
  });
  expect(result.cells.map((cell) => cell.id)).toEqual([
    'detail_-1_1',
    'detail_-6_-6',
    'detail_0_0',
    'detail_1_0',
    'proxy_0_0',
    'proxy_4_4',
  ]);
  expect(Object.keys(result.persistent?.entities ?? {}).sort()).toEqual(['sun', 'sunTarget']);

  const house = result.cells.find((cell) => cell.id === 'detail_0_0');
  expect(Object.keys(house?.scene.entities ?? {}).sort()).toEqual([
    'houseA',
    'houseAFrame',
    'roofA',
  ]);
  // Entities are the authored objects, not copies with rewritten transforms.
  expect(house?.scene.entities.roofA).toBe(authored.entities.roofA);
  // Roof at y = 6 with a unit extent under scale 2.
  expect(house?.bounds).toEqual({ min: [8, -2, 8], max: [12, 8, 12] });

  const mill = result.cells.find((cell) => cell.id === 'detail_1_0');
  expect(mill?.bounds.min[2]).toBeCloseTo(8, 6);
  expect(mill?.bounds.max[2]).toBeCloseTo(11, 6);
  expect(mill?.bounds.min[0]).toBeCloseTo(59, 6);

  // Detail cells replace the proxy cell under their center; a detail cell with no authored
  // proxy under it streams alone.
  expect(house?.replaces).toBe('proxy_0_0');
  expect(result.cells.find((cell) => cell.id === 'detail_-1_1')?.replaces).toBeUndefined();
  expect(result.cells.find((cell) => cell.id === 'detail_-6_-6')?.replaces).toBeUndefined();
});

it('is deterministic and independent of entity order', () => {
  const options = { layers: [{ name: 'detail', cellSize: 50 }] } as const;
  const reversed: SceneAsset = {
    kind: 'scene',
    entities: Object.fromEntries(Object.entries(authored.entities).reverse()),
  };
  const a = partitionScene(authored, options);
  const b = partitionScene(reversed, options);
  expect(
    b.cells.map((cell) => [cell.id, Object.keys(cell.scene.entities).sort(), cell.bounds]),
  ).toEqual(a.cells.map((cell) => [cell.id, Object.keys(cell.scene.entities).sort(), cell.bounds]));
  const every = [
    ...a.cells.flatMap((cell) => Object.keys(cell.scene.entities)),
    ...Object.keys(a.persistent?.entities ?? {}),
  ].sort();
  expect(every).toEqual(Object.keys(authored.entities).sort());
});

it('produces cells the streaming scheduler accepts', () => {
  const result = partitionScene(authored, {
    layers: [
      { name: 'proxy', cellSize: 200, select: isProxy },
      { name: 'detail', cellSize: 50, replaces: 'proxy' },
    ],
    extentOf: () => 1,
  });
  const ids = result.cells.map((cell) => cell.id);
  const guid = (id: string) =>
    `00000000-0000-7000-8000-${String(ids.indexOf(id) + 1).padStart(12, '0')}`;
  const cells = worldCellsOf(result, guid);
  expect(cells.find((cell) => cell.id === 'detail_0_0')).toMatchObject({
    scene: guid('detail_0_0'),
    layer: 'detail',
    replaces: 'proxy_0_0',
  });
  const levels = { get: () => undefined, request: () => undefined } as never;
  const streaming = createWorldStreaming({
    levels,
    partition: {
      layers: [
        { name: 'detail', activeRadius: 60, preparedRadius: 90 },
        { name: 'proxy', activeRadius: 400, preparedRadius: 500 },
      ],
      cells,
    },
  });
  expect(streaming.ok).toBe(true);
});
