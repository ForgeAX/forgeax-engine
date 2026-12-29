import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  type KernelSceneSource,
  type KernelStandardRenderObjectInput,
  ok,
} from '@forgeax/engine-render-kernel';
import { ChildOf, GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { SkeletonAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { EcsSceneBridge, EcsSkinSync } from '../../bridge/ecs-scene-bridge';
import { MeshFilter, MeshRenderer } from '../../components/index';

const JOINTS = 8;

interface Upload {
  readonly key: string | number;
  readonly matrices: Float32Array;
}

/** A chain of joints, three meshes on it (two linear, one dual quaternion) and 200 props. */
function rig() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const ibm = new Float32Array(JOINTS * 16);
  for (let j = 0; j < JOINTS; j++)
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.25 * j, 0, 1], j * 16);
  const skeleton: SkeletonAsset = {
    kind: 'skeleton',
    jointCount: JOINTS,
    inverseBindMatrices: ibm,
  };
  const skeletonHandle = assets.create(skeleton).unwrap();
  const joints: EntityHandle[] = [];
  for (let j = 0; j < JOINTS; j++) {
    const parent = joints[j - 1];
    const transform = {
      component: Transform,
      data: { pos: new Float32Array([0, j === 0 ? 0 : 0.25, 0]) },
    };
    joints.push(
      (parent === undefined
        ? world.spawn(transform)
        : world.spawn(transform, { component: ChildOf, data: { parent } })
      ).unwrap() as EntityHandle,
    );
  }
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const skinned = (dualQuaternion: boolean) =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [] } },
        {
          component: Skin,
          data: {
            skeleton: skeletonHandle,
            joints: Uint32Array.from(joints as unknown as number[]),
            dualQuaternion,
          },
        },
      )
      .unwrap() as EntityHandle;
  const body = skinned(false);
  const outfit = skinned(false);
  const dual = skinned(true);
  const props: EntityHandle[] = [];
  for (let i = 0; i < 200; i++) {
    props.push(
      world
        .spawn({ component: Transform, data: { pos: new Float32Array([i, 0, 0]) } })
        .unwrap() as EntityHandle,
    );
  }
  const uploads: Upload[] = [];
  const source = {
    setSkinPalette(key: string | number, matrices: Float32Array) {
      uploads.push({ key, matrices: matrices.slice() });
      return 1;
    },
  } as unknown as KernelSceneSource;
  const sync = new EcsSkinSync();
  const frame = () => {
    uploads.length = 0;
    propagateTransforms(world);
    const rebound = sync.sync(world, source);
    return { rebound, work: sync.inspect()?.lastSync, uploads: [...uploads] };
  };
  return {
    world,
    assets,
    mesh,
    skeletonHandle,
    joints,
    body,
    outfit,
    dual,
    props,
    sync,
    frame,
    ibm,
  };
}

/** World times inverse bind for every joint, read straight from the World. */
function expectedLinear(world: World, joints: readonly EntityHandle[], ibm: Float32Array) {
  const out = new Float32Array(joints.length * 16);
  joints.forEach((joint, j) => {
    const m = world.get(joint, GlobalTransform).unwrap().world;
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++) {
        let sum = 0;
        for (let k = 0; k < 4; k++)
          sum += (m[k * 4 + r] as number) * (ibm[j * 16 + c * 4 + k] as number);
        out[j * 16 + c * 4 + r] = sum;
      }
  });
  return out;
}

function moveJoint(world: World, joint: EntityHandle, y: number, angle: number) {
  world
    .set(joint, Transform, {
      pos: new Float32Array([0, y, 0]),
      quat: new Float32Array([Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)]),
    })
    .unwrap();
}

describe('EcsSkinSync shared, change-driven palettes', () => {
  it('updates CPU palettes and tracked transforms together across sparse and dense edits', () => {
    const r = rig();
    const writes = new Map<string | number, Float32Array>();
    const parent = r.props[11] as EntityHandle;
    const child = r.world
      .spawn(
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent } },
        { component: MeshFilter, data: { assetHandle: r.mesh } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    const poses = new Map<number, number>();
    const source = {
      namespace: 'ecs',
      supportsScene4Bgl: false,
      ensureMaterial: () => ok(1),
      setSkinPalette(key: string | number, matrices: Float32Array) {
        writes.set(key, matrices.slice());
        return 1;
      },
      syncIncremental({ upserts }: { upserts?: readonly KernelStandardRenderObjectInput[] }) {
        for (const row of upserts ?? []) poses.set(row.entityId, row.worldMatrix[13] ?? NaN);
        return ok({ hasTransparent: false, skinnedObjectCount: 3 });
      },
      getObjectId: () => undefined,
      getObjectByObjectId: () => undefined,
    } as unknown as KernelSceneSource;
    const bridge = new EcsSceneBridge<World>(source, { autoSyncAssets: false });
    const sync = () => {
      writes.clear();
      poses.clear();
      bridge.sync(r.world).unwrap();
      return bridge.skinning.inspect()?.lastSync;
    };
    sync();
    const key = bridge.skinning.skinKeyOf(r.body);
    if (key === undefined) throw new Error('missing CPU palette');
    const rowId = bridge.resolveMemberEntityId(child, 0, 0);
    if (rowId === undefined) throw new Error('missing child row');
    const leaf = r.joints[JOINTS - 1] as EntityHandle;
    for (const index of [JOINTS - 1, 2, 0]) {
      moveJoint(r.world, r.joints[index] as EntityHandle, 0.25, 0.02 * (index + 1));
      moveJoint(r.world, parent, index + 1, 0);
      moveJoint(r.world, r.body, index + 1, 0);
      expect(sync()?.jointReads).toBe(2 * (JOINTS - index));
      expect(poses.get(rowId)).toBe(index + 1);
      expect(writes.get(key)).toEqual(expectedLinear(r.world, r.joints, r.ibm));
      expect(sync()?.jointReads).toBe(0);
      expect(writes.size).toBe(0);
    }
    moveJoint(r.world, leaf, 1, 0);
    expect(sync()?.jointReads).toBe(2);
  });

  it('shares one palette and one upload between meshes with the same binding', () => {
    const r = rig();
    const first = r.frame();
    expect(first.uploads).toHaveLength(2);
    expect(r.sync.skinKeyOf(r.body)).toBe(r.sync.skinKeyOf(r.outfit));
    expect(r.sync.skinKeyOf(r.dual)).not.toBe(r.sync.skinKeyOf(r.body));
    expect(r.sync.inspect()).toMatchObject({ skinned: 3, palettes: 2, dualQuaternion: 1 });
    expect(first.work).toEqual({ jointReads: 2 * JOINTS, paletteBuilds: 2, uploads: 2 });
    expect([...(first.rebound ?? [])].sort()).toEqual([r.body, r.outfit, r.dual].sort());
    const linear = first.uploads.find((u) => u.key === r.sync.skinKeyOf(r.body));
    expect(Array.from(linear?.matrices ?? [])).toEqual(
      Array.from(expectedLinear(r.world, r.joints, r.ibm)),
    );
  });

  it('reads no joints while the character is still, even when other entities move', () => {
    const r = rig();
    r.frame();
    for (let f = 0; f < 3; f++) {
      for (const prop of r.props)
        r.world.set(prop, Transform, { pos: new Float32Array([f, 1, 0]) }).unwrap();
      const still = r.frame();
      expect(still.work).toEqual({ jointReads: 0, paletteBuilds: 0, uploads: 0 });
      expect(still.uploads).toHaveLength(0);
      expect(still.rebound).toBeUndefined();
    }
  });

  it('reads only the joints that moved and uploads each changed palette once', () => {
    const r = rig();
    r.frame();
    const leaf = r.joints[JOINTS - 1] as EntityHandle;
    moveJoint(r.world, leaf, 0.25, 0.4);
    const tip = r.frame();
    expect(tip.work).toEqual({ jointReads: 2, paletteBuilds: 2, uploads: 2 });
    const linear = tip.uploads.find((u) => u.key === r.sync.skinKeyOf(r.body));
    expect(Array.from(linear?.matrices ?? [])).toEqual(
      Array.from(expectedLinear(r.world, r.joints, r.ibm)),
    );

    moveJoint(r.world, r.joints[2] as EntityHandle, 0.25, 0.3);
    const mid = r.frame();
    expect(mid.work).toEqual({ jointReads: 2 * (JOINTS - 2), paletteBuilds: 2, uploads: 2 });
    const after = mid.uploads.find((u) => u.key === r.sync.skinKeyOf(r.body));
    expect(Array.from(after?.matrices ?? [])).toEqual(
      Array.from(expectedLinear(r.world, r.joints, r.ibm)),
    );
  });

  it('keeps a shared palette until its last mesh leaves, then reuses its key', () => {
    const r = rig();
    r.frame();
    const shared = r.sync.skinKeyOf(r.body);
    r.world.despawn(r.body).unwrap();
    const one = r.frame();
    expect(r.sync.inspect()).toMatchObject({ skinned: 2, palettes: 2 });
    expect(r.sync.skinKeyOf(r.outfit)).toBe(shared);
    expect(one.work).toEqual({ jointReads: 0, paletteBuilds: 0, uploads: 0 });

    r.world.despawn(r.outfit).unwrap();
    r.frame();
    expect(r.sync.inspect()).toMatchObject({ skinned: 1, palettes: 1 });

    const reversed = Uint32Array.from([...r.joints].reverse() as unknown as number[]);
    const late = r.world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: r.mesh } },
        { component: MeshRenderer, data: { materials: [] } },
        { component: Skin, data: { skeleton: r.skeletonHandle, joints: reversed } },
      )
      .unwrap() as EntityHandle;
    const reuse = r.frame();
    expect(r.sync.skinKeyOf(late)).toBe(shared);
    expect(reuse.uploads.map((u) => u.key)).toEqual([shared]);
    expect(reuse.work).toEqual({ jointReads: JOINTS, paletteBuilds: 1, uploads: 1 });
  });

  it('rebinds an edited skin and re-upserts a mesh whose skin was removed', () => {
    const r = rig();
    r.frame();
    const shared = r.sync.skinKeyOf(r.body);
    const shorter = Uint32Array.from(r.joints.slice(0, 4) as unknown as number[]);
    r.world.set(r.body, Skin, { joints: shorter }).unwrap();
    const edited = r.frame();
    expect(edited.rebound).toEqual(new Set([r.body]));
    expect(r.sync.skinKeyOf(r.body)).not.toBe(shared);
    expect(r.sync.skinKeyOf(r.outfit)).toBe(shared);
    expect(edited.work).toEqual({ jointReads: 4, paletteBuilds: 1, uploads: 1 });

    r.world.removeComponent(r.outfit, Skin).unwrap();
    const removed = r.frame();
    expect(removed.rebound).toEqual(new Set([r.outfit]));
    expect(r.sync.hasActiveSkin(r.outfit)).toBe(false);
    expect(r.sync.inspect()).toMatchObject({ skinned: 2, palettes: 2 });
  });

  it('rebuilds palettes when the skeleton asset is replaced', () => {
    const r = rig();
    r.frame();
    const ibm = r.ibm.slice();
    for (let j = 0; j < JOINTS; j++) ibm[j * 16 + 12] = 0.5;
    r.assets
      .replace(r.skeletonHandle, { kind: 'skeleton', jointCount: JOINTS, inverseBindMatrices: ibm })
      .unwrap();
    const replaced = r.frame();
    expect(replaced.work).toEqual({ jointReads: 2 * JOINTS, paletteBuilds: 2, uploads: 2 });
    const linear = replaced.uploads.find((u) => u.key === r.sync.skinKeyOf(r.body));
    expect(Array.from(linear?.matrices ?? [])).toEqual(
      Array.from(expectedLinear(r.world, r.joints, ibm)),
    );
  });
});
