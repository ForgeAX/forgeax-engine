import {
  buildMeshCollision,
  createBoxGeometry,
  createPlaneGeometry,
} from '@forgeax/engine-geometry';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import {
  Collider,
  ColliderShapeValue,
  installPhysicsDomainHooks,
  RigidBody,
} from '@forgeax/engine-physics';
import { validateWorldAsset } from '@forgeax/engine-scene';
import type { Asset, MeshAsset, SceneAsset, SceneEntity } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../levels/source-preflight';
import { cookWorld, type WorldCookInput } from '../streaming/cook/world-cook';

const PACKAGE = '019ea55c-c729-7e26-819f-0000000000aa';
const guid = (key: string) =>
  AssetGuid.format(AssetGuid.derive(PackageId.parse(PACKAGE).value as PackageId, key));

const BOX = guid('mesh/box');
const WIDE = guid('mesh/wide');
const GROUND = guid('mesh/ground');
const MATERIAL = guid('material/plain');

function library(): Map<string, Asset> {
  const box = createBoxGeometry(2, 2, 2).unwrap();
  const wide = createBoxGeometry(30, 2, 30).unwrap();
  // A 40 m square of 8 x 8 quads in the XY plane, centred on the origin.
  const flat = createPlaneGeometry(40, 40, 8, 8).unwrap();
  return new Map<string, Asset>([
    [BOX, box],
    [WIDE, wide],
    [GROUND, { ...flat, collision: buildMeshCollision(flat).unwrap() }],
    [MATERIAL, { kind: 'material', passes: [] } as unknown as Asset],
  ]);
}

function prop(x: number, z: number, more: Record<string, unknown> = {}): SceneEntity {
  return {
    components: {
      Transform: { pos: [x, 1, z] },
      MeshFilter: { assetHandle: BOX },
      MeshRenderer: { materials: [MATERIAL] },
      ...more,
    },
  };
}

function cook(entities: Record<string, SceneEntity>, more: Partial<WorldCookInput> = {}) {
  const assets = library();
  return cookWorld({
    packageId: PACKAGE,
    scene: { kind: 'scene', entities },
    resolve: (key) => assets.get(key),
    cellSize: 10,
    detail: { activeRadius: 20, preparedRadius: 40, hysteresis: 5 },
    ...more,
  });
}

const scene = (output: { outputs: Readonly<Record<string, Asset>> }, key: string) =>
  output.outputs[key] as SceneAsset;

describe('cookWorld', () => {
  beforeAll(() => {
    installPhysicsDomainHooks();
  });
  it('puts each root and what hangs under it into the cell under its bounds centre', () => {
    const cooked = cook({
      a: prop(5, 5),
      'a-child': {
        components: {
          Transform: { pos: [1, 0, 0] },
          ChildOf: { parent: 'a' },
          MeshFilter: { assetHandle: BOX },
        },
      },
      b: prop(25, 5),
      c: prop(-5, -15),
    }).unwrap();
    expect(cooked.world.cells.map((cell) => cell.id)).toEqual(['0_-1_-2', '0_0_0', '0_2_0']);
    expect(Object.keys(scene(cooked, 'world/cell/0_0_0').entities)).toEqual(['a', 'a-child']);
    expect(Object.keys(scene(cooked, 'world/cell/0_2_0').entities)).toEqual(['b']);
    const cell = cooked.world.cells[1];
    // The root box spans 4..6; the child box sits one meter along x.
    expect(cell?.bounds).toEqual([4, 0, 4, 7, 2, 6]);
    expect(cell).toMatchObject({ scene: guid('world/cell/0_0_0'), layer: 0, entities: 2 });
    expect(cooked.guid).toBe(guid('world'));
    expect(cooked.outputs.world).toBe(cooked.world);
    expect(validateWorldAsset(cooked.world).ok).toBe(true);
  });

  it('places a nested Scene by what it holds, not by the origin of its instance root', () => {
    const FAR = guid('scene/far');
    const assets = library();
    assets.set(FAR, { kind: 'scene', entities: { rock: prop(205, 5) } });
    const cooked = cookWorld({
      packageId: PACKAGE,
      scene: {
        kind: 'scene',
        entities: {
          far: { components: { Transform: {} }, instance: { source: FAR } },
          // Nothing but a place: its origin is its bounds.
          marker: { components: { Transform: { pos: [15, 0, 15] } } },
        },
      },
      resolve: (key) => assets.get(key),
      cellSize: 10,
      detail: { activeRadius: 20, preparedRadius: 40 },
    }).unwrap();
    expect(cooked.world.cells.map((cell) => [cell.id, cell.bounds])).toEqual([
      ['0_1_1', [15, 0, 15, 15, 0, 15]],
      ['0_20_0', [204, 0, 4, 206, 2, 6]],
    ]);
    expect(cooked.world.persistent).toBeUndefined();
  });

  it('gives the same output for the same input, whatever order the entities were written in', () => {
    const entities = { a: prop(5, 5), b: prop(25, 5), c: prop(-5, -15), d: prop(7, 3) };
    const forward = cook(entities).unwrap();
    const backward = cook(Object.fromEntries(Object.entries(entities).reverse())).unwrap();
    expect(JSON.stringify(backward.outputs)).toBe(JSON.stringify(forward.outputs));
    expect(Object.keys(backward.outputs)).toEqual(Object.keys(forward.outputs));
  });

  it('moves wider content to a coarser cell and keeps the widest loaded with the world', () => {
    const wide = (x: number, z: number): SceneEntity => ({
      components: { Transform: { pos: [x, 1, z] }, MeshFilter: { assetHandle: WIDE } },
    });
    const cooked = cook({ wide: wide(50, 50), small: prop(5, 5) }, { maxLevel: 2 }).unwrap();
    // 30 m needs a 40 m cell: level 2, and 50 / 40 is cell 1.
    expect(cooked.world.cells.map((cell) => cell.id)).toEqual(['0_0_0', '2_1_1']);
    expect(cooked.world.persistent).toBeUndefined();

    const capped = cook({ wide: wide(50, 50), small: prop(5, 5) }, { maxLevel: 1 }).unwrap();
    expect(capped.world.cells.map((cell) => cell.id)).toEqual(['0_0_0']);
    expect(capped.world.persistent).toBe(guid('world/persistent'));
    expect(Object.keys(scene(capped, 'world/persistent').entities)).toEqual(['wide']);
  });

  it('keeps roots without a place, and roots the author names, loaded with the world', () => {
    const cooked = cook(
      {
        rules: { components: { GameRules: { round: 1 } } },
        sun: prop(5, 5),
        rock: prop(6, 6),
      },
      { persistent: (key) => key === 'sun' },
    ).unwrap();
    expect(Object.keys(scene(cooked, 'world/persistent').entities)).toEqual(['rules', 'sun']);
    expect(Object.keys(scene(cooked, 'world/cell/0_0_0').entities)).toEqual(['rock']);
  });

  it('separates gameplay objects from static content, cell by cell', () => {
    const cooked = cook({
      wall: prop(5, 5, { Collider: { shape: 0 } }),
      crate: prop(6, 6, { RigidBody: { type: 1 }, Collider: { shape: 0 } }),
      door: prop(7, 7, { WorldObject: {} }),
      lamp: prop(8, 8, { PointLight: { intensity: 5 } }),
      mover: prop(4, 4, { Mobility: { kind: 2 } }),
      trigger: prop(3, 3, { Collider: { shape: 0, isSensor: true } }),
      far: prop(55, 5, { WorldObject: {} }),
    }).unwrap();
    expect(Object.keys(scene(cooked, 'world/cell/0_0_0').entities)).toEqual(['wall']);
    expect(Object.keys(scene(cooked, 'world/objects/0_0_0').entities)).toEqual([
      'crate',
      'door',
      'lamp',
      'mover',
      'trigger',
    ]);
    const [near, far] = cooked.world.cells;
    expect(near).toMatchObject({ id: '0_0_0', objects: guid('world/objects/0_0_0'), entities: 6 });
    const crate = scene(cooked, 'world/objects/0_0_0').entities.crate?.components;
    expect(crate?.WorldObject).toEqual({ id: 'crate' });
    // A cell can hold objects only: its static Scene is empty and still names the cell.
    expect(far).toMatchObject({ id: '0_5_0', objects: guid('world/objects/0_5_0'), entities: 1 });
    expect(scene(cooked, 'world/cell/0_5_0').entities).toEqual({});
    // What the static Scenes hold is what the static Level contract admits.
    const admitted = new Set(
      [...LEVEL_STREAMING_SOURCE_COMPONENTS, Collider, RigidBody].map(
        (component) => component.name,
      ),
    );
    for (const cell of cooked.world.cells)
      for (const entity of Object.values(scene(cooked, `world/cell/${cell.id}`).entities))
        for (const name of Object.keys(entity.components)) expect(admitted.has(name)).toBe(true);
  });

  it('cooks entities that refer to each other into the same cell', () => {
    const entities = {
      lever: prop(5, 5, { WorldObject: {}, Opens: { target: 'gate' } }),
      gate: prop(35, 5, { WorldObject: {} }),
    };
    const apart = cook(entities).unwrap();
    expect(apart.world.cells.map((cell) => cell.id)).toEqual(['0_0_0', '0_3_0']);
    const together = cook(entities, { entityReferences: ['Opens.target'] }).unwrap();
    // One cluster spanning 4..36: it is placed, as objects are, in the level-0 cell under its centre.
    expect(together.world.cells.map((cell) => cell.id)).toEqual(['0_2_0']);
    expect(Object.keys(scene(together, 'world/objects/0_2_0').entities)).toEqual(['gate', 'lever']);
    // Joined roots are one object: both carry the id of the first root, which it keeps as it moves.
    const ids = Object.values(scene(together, 'world/objects/0_2_0').entities).map(
      (entity) => (entity.components as Record<string, { id?: string }>).WorldObject?.id,
    );
    expect(ids).toEqual(['gate', 'gate']);
  });

  it('divides a collider wider than a cell among the cells under its triangles', () => {
    const cooked = cook(
      {
        ground: {
          components: {
            // Laid flat: the quarter turn about x takes the mesh from the XY plane to the ground.
            Transform: { pos: [20, 0, 20], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
            MeshFilter: { assetHandle: GROUND },
            MeshRenderer: { materials: [MATERIAL] },
            Collider: { shape: ColliderShapeValue.trimesh, mesh: GROUND, friction: 0.9 },
          },
        },
      },
      { maxLevel: 0 },
    ).unwrap();
    // The 40 m ground is wider than the widest cell: what draws stays loaded with the world.
    const persistent = scene(cooked, 'world/persistent').entities.ground as SceneEntity;
    expect(Object.keys(persistent.components)).toEqual(['Transform', 'MeshFilter', 'MeshRenderer']);
    // Its collision is in the sixteen 10 m cells it covers.
    expect(cooked.world.cells).toHaveLength(16);
    let triangles = 0;
    for (const cell of cooked.world.cells) {
      const [x, z] = cell.id.split('_').slice(1).map(Number) as [number, number];
      const members = Object.entries(scene(cooked, `world/cell/${cell.id}`).entities);
      expect(members).toHaveLength(1);
      const [key, piece] = members[0] as [string, SceneEntity];
      expect(key).toBe(`ground/collision/${x}_${z}`);
      const components = piece.components as Record<string, Record<string, unknown>>;
      expect(components.Transform).toEqual({ pos: [x * 10, 0, z * 10] });
      expect(components.Collider).toMatchObject({
        shape: ColliderShapeValue.trimesh,
        friction: 0.9,
      });
      const mesh = Object.entries(cooked.outputs).find(
        ([sourceKey]) => guid(sourceKey) === components.Collider?.mesh,
      )?.[1] as MeshAsset;
      expect(mesh.kind).toBe('mesh');
      expect(Object.keys(mesh.attributes)).toEqual(['position']);
      triangles += (mesh.collision?.indices.length ?? 0) / 3;
      // Every vertex of the piece is inside its own cell, measured from the cell's corner.
      for (const value of mesh.collision?.positions ?? []) {
        expect(value).toBeGreaterThanOrEqual(-1e-4);
        expect(value).toBeLessThanOrEqual(10 + 1e-4);
      }
      expect(cell.bounds[0]).toBeGreaterThanOrEqual(x * 10 - 1e-4);
      expect(cell.bounds[3]).toBeLessThanOrEqual((x + 1) * 10 + 1e-4);
    }
    // 8 x 8 quads: every one of the 128 triangles is in exactly one piece.
    expect(triangles).toBe(128);
  });

  it('weighs every asset once and lists what each cell holds', () => {
    const cooked = cook({
      a: prop(5, 5),
      b: prop(25, 5),
      c: prop(26, 6, { MeshFilter: { assetHandle: WIDE } }),
    }).unwrap();
    const assets = library();
    const bytes = (key: string) => {
      const mesh = assets.get(key) as MeshAsset;
      return (
        mesh.vertices.byteLength + (mesh.indices?.byteLength ?? 0) + (mesh.aabb?.byteLength ?? 0)
      );
    };
    expect(cooked.world.assets).toEqual(
      [
        { guid: BOX, bytes: bytes(BOX) },
        { guid: WIDE, bytes: bytes(WIDE) },
        { guid: MATERIAL, bytes: 0 },
      ].sort((p, q) => (p.guid < q.guid ? -1 : 1)),
    );
    const held = (id: string) =>
      cooked.world.cells
        .find((cell) => cell.id === id)
        ?.assets.map((index) => cooked.world.assets[index]?.guid)
        .sort();
    expect(held('0_0_0')).toEqual([BOX, MATERIAL].sort());
    expect(held('2_0_0')).toEqual([WIDE, MATERIAL].sort());
  });

  it('adds a cell per authored proxy and names it in the cells that replace it', () => {
    const cooked = cook(
      { a: prop(5, 5), b: prop(15, 5), far: prop(205, 5) },
      {
        proxies: {
          activeRadius: 150,
          preparedRadius: 220,
          scenes: {
            town: {
              scene: {
                kind: 'scene',
                entities: {
                  hull: {
                    components: {
                      Transform: { pos: [10, 1, 5] },
                      MeshFilter: { assetHandle: WIDE },
                    },
                  },
                },
              },
            },
            // A stand-in beside the ground it covers.
            sign: {
              scene: { kind: 'scene', entities: { post: prop(300, 300) } },
              region: [200, 0, 210, 10],
            },
          },
        },
      },
    ).unwrap();
    expect(cooked.world.layers.map((layer) => layer.name)).toEqual(['detail', 'proxy']);
    expect(cooked.world.cells).toMatchObject([
      { id: '0_0_0', layer: 0, replaces: 4 },
      { id: '0_1_0', layer: 0, replaces: 4 },
      { id: '0_20_0', layer: 0, replaces: 3 },
      { id: 'proxy_sign', layer: 1, bounds: [200, 0, 0, 301, 2, 301] },
      {
        id: 'proxy_town',
        layer: 1,
        scene: guid('world/proxy/town'),
        bounds: [-5, 0, -10, 25, 2, 20],
      },
    ]);
    expect(validateWorldAsset(cooked.world).ok).toBe(true);
  });

  it('refuses a cell over a limit and says which', () => {
    const entities = { a: prop(5, 5), b: prop(6, 6), c: prop(25, 5) };
    expect(cook(entities, { limits: { cellEntities: 1 } })).toMatchObject({
      ok: false,
      error: { code: 'world-cook-limit', detail: { subject: 'cell 0_0_0 entities', value: 2 } },
    });
    expect(cook(entities, { limits: { cellBytes: 16 } })).toMatchObject({
      ok: false,
      error: { code: 'world-cook-limit', detail: { subject: 'cell 0_0_0 bytes' } },
    });
    expect(cook(entities, { limits: { cellEntities: 2, cellBytes: 1 << 20 } }).ok).toBe(true);
  });

  it('refuses an asset it cannot read and an input it cannot use', () => {
    const missing = guid('mesh/missing');
    expect(
      cook({ a: { components: { Transform: {}, MeshFilter: { assetHandle: missing } } } }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'world-cook-unresolved-asset',
        detail: { subject: 'a: MeshFilter.assetHandle', value: missing },
      },
    });
    for (const [subject, more] of [
      ['cellSize', { cellSize: 0 }],
      ['packageId', { packageId: 'not-a-uuid' }],
      ['name', { name: 'World' }],
      ['maxLevel', { maxLevel: -1 }],
      ['detail.preparedRadius', { detail: { activeRadius: 20, preparedRadius: 10 } }],
      ['entityReferences', { entityReferences: ['Opens'] }],
    ] as const)
      expect(cook({ a: prop(5, 5) }, more)).toMatchObject({
        ok: false,
        error: { code: 'world-cook-invalid-input', detail: { subject } },
      });
  });
});
