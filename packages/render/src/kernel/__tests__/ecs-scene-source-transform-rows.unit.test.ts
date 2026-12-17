// Changed transforms reach the kernel with the same result whether a row takes the direct
// column path (remembered plain mesh) or the general per-row path.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { Instances } from '../../components/instances';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { EcsSceneSource } from '../ecs-scene-source';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Applies each delta the way the kernel scene store does and keeps every object's matrix. */
function createMatrixModel() {
  const objects = new Map<number, Float32Array>();
  const keys = new Set<string | number>();
  const state = { transformRows: 0 };
  const source = {
    namespace: 'transform-rows',
    hasMesh: (key: string | number) => keys.has(key),
    ensureMesh: (input: { key: string | number }) => {
      keys.add(input.key);
      return ok(1 as never);
    },
    hasMaterial: (key: string | number) => keys.has(key),
    ensureMaterial: (input: { key: string | number }) => {
      keys.add(input.key);
      return ok(1 as never);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      for (const id of input.removedEntityIds ?? []) objects.delete(id);
      for (const object of input.upserts ?? [])
        objects.set(object.entityId, new Float32Array(object.worldMatrix));
      const count = input.dirtyTransformCount ?? 0;
      state.transformRows = count;
      const seen = new Set<number>();
      for (let i = 0; i < count; i++) {
        const id = input.dirtyTransformEntityIds?.[i] as number;
        if (seen.has(id)) throw new Error(`object ${id} moved twice in one delta`);
        seen.add(id);
        if (!objects.has(id)) throw new Error(`object ${id} moved while not live`);
        objects.set(id, (input.dirtyTransformMatrices as Float32Array).slice(i * 16, i * 16 + 16));
      }
      return ok({ hasTransparent: false });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  return { source, objects, state };
}

type Kind = 'plain' | 'two-submesh' | 'instanced';
interface Live {
  readonly entity: EntityHandle;
  kind: Kind;
  x: number;
  hidden: boolean;
}

function createScene() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const mesh = assets.create(box).unwrap();
  const twoSubmeshMesh = assets
    .create({
      ...box,
      submeshes: [
        { indexOffset: 0, indexCount: 18, topology: 'triangle-list' as const, materialSlot: 0 },
        { indexOffset: 18, indexCount: 18, topology: 'triangle-list' as const, materialSlot: 1 },
      ],
      materialSlots: [{ slotName: 'A' }, { slotName: 'B' }],
    })
    .unwrap();
  const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const spawn = (kind: Kind, x: number): EntityHandle => {
    const instances = new Float32Array(32);
    instances.set(IDENTITY, 0);
    instances.set(IDENTITY, 16);
    return world
      .spawn(
        { component: Transform, data: { pos: [x, 0, 0] } },
        {
          component: MeshFilter,
          data: { assetHandle: kind === 'two-submesh' ? twoSubmeshMesh : mesh },
        },
        {
          component: MeshRenderer,
          data: { materials: kind === 'two-submesh' ? [material, material] : [material] },
        },
        { component: Visibility, data: {} },
        ...(kind === 'instanced'
          ? [{ component: Instances, data: { transforms: instances } }]
          : []),
      )
      .unwrap() as EntityHandle;
  };
  /** Changes how many kernel objects a live mesh entity owns. */
  const setSubmeshes = (entity: EntityHandle, count: 1 | 2): void => {
    world.set(entity, MeshFilter, { assetHandle: count === 2 ? twoSubmeshMesh : mesh }).unwrap();
    world
      .set(entity, MeshRenderer, { materials: count === 2 ? [material, material] : [material] })
      .unwrap();
  };
  return { world, spawn, setSubmeshes };
}

/** Deterministic generator so a failure reproduces. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function expectedTranslations(live: readonly Live[]): number[] {
  const xs: number[] = [];
  for (const item of live) {
    if (item.hidden) continue;
    xs.push(item.x);
    if (item.kind !== 'plain') xs.push(item.x);
  }
  return xs.sort((a, b) => a - b);
}

describe('EcsSceneSource changed transform rows', () => {
  it('matches the World after randomized moves, spawns, despawns, hides, submesh changes and slot reuse', () => {
    const { world, spawn, setSubmeshes } = createScene();
    const { source, objects } = createMatrixModel();
    const scene = new EcsSceneSource(source);
    const random = mulberry32(0x5eed);
    const pick = (n: number) => Math.floor(random() * n);
    const kinds: readonly Kind[] = ['plain', 'plain', 'plain', 'two-submesh', 'instanced'];
    const live: Live[] = [];
    let nextX = 1;
    const add = () => {
      const kind = kinds[pick(kinds.length)] as Kind;
      const x = nextX++;
      live.push({ entity: spawn(kind, x), kind, x, hidden: false });
    };
    for (let i = 0; i < 40; i++) add();
    const editVisibility = (frame: number, edit: number) => {
      // Hidden intent sends every row through the general path, so it comes in phases and
      // the direct path runs in between.
      if (frame % 100 === 0) {
        for (const item of live) {
          if (!item.hidden) continue;
          item.hidden = false;
          world.set(item.entity, Visibility, { state: VisibilityStateValue.inherited }).unwrap();
        }
      }
      if (edit === 2 && frame % 100 >= 60 && live.length > 0) {
        const item = live[pick(live.length)] as Live;
        item.hidden = !item.hidden;
        world
          .set(item.entity, Visibility, {
            state: item.hidden ? VisibilityStateValue.hidden : VisibilityStateValue.inherited,
          })
          .unwrap();
      }
    };
    const editSubmeshes = () => {
      if (live.length === 0) return;
      const item = live[pick(live.length)] as Live;
      if (item.kind !== 'instanced') {
        item.kind = item.kind === 'plain' ? 'two-submesh' : 'plain';
        setSubmeshes(item.entity, item.kind === 'plain' ? 1 : 2);
      }
    };
    for (let frame = 0; frame < 400; frame++) {
      const moves = pick(12);
      for (let i = 0; i < moves && live.length > 0; i++) {
        const item = live[pick(live.length)] as Live;
        item.x = nextX++;
        world.set(item.entity, Transform, { pos: [item.x, 0, 0] }).unwrap();
      }
      const edit = pick(8);
      if (edit === 0) add();
      if (edit === 1 && live.length > 1) {
        const [gone] = live.splice(pick(live.length), 1);
        world.despawn((gone as Live).entity);
        // A spawn right after a despawn reuses the freed slot under a new generation.
        if (pick(2) === 0) add();
      }
      editVisibility(frame, edit);
      if (edit === 3) editSubmeshes();
      scene.sync(world).unwrap();
      const actual = [...objects.values()].map((m) => m[12] as number).sort((a, b) => a - b);
      expect(actual, `frame ${frame}`).toEqual(expectedTranslations(live));
    }
    scene.dispose();
  });

  it('publishes a moved plain mesh without the per-row path once it is known', () => {
    const { world, spawn } = createScene();
    const { source, objects, state } = createMatrixModel();
    const scene = new EcsSceneSource(source);
    const entities = Array.from({ length: 100 }, (_, i) => spawn('plain', i + 1));
    scene.sync(world).unwrap();
    const move = (offset: number) => {
      for (const [i, entity] of entities.entries())
        world.set(entity, Transform, { pos: [offset + i, 0, 0] }).unwrap();
      scene.sync(world).unwrap();
    };
    // The first move after an upsert classifies each entity through the general path.
    move(1000);
    const general = vi.spyOn(
      scene as unknown as { visitTransformEntity: () => void },
      'visitTransformEntity',
    );
    move(2000);
    expect(state.transformRows).toBe(100);
    expect(general).not.toHaveBeenCalled();
    const xs = [...objects.values()].map((m) => m[12] as number).sort((a, b) => a - b);
    expect(xs).toEqual(entities.map((_, i) => 2000 + i));
    scene.dispose();
  });
});
