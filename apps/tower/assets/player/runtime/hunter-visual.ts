import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { World, EntityHandle } from '@forgeax/engine/ecs';
import {
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { AnimationTargetId, deriveAnimationTargetId } from '@forgeax/engine/animation';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import { Skin } from '@forgeax/engine/geometry/skinning';
import type { AssetHandle } from '@forgeax/engine/types';
import {
  HUNTER_BIND,
  HUNTER_PARENT,
  HUNTER_INDEX,
  HUNTER_PATHS,
  HUNTER_WEAPON_PATH,
} from '../contracts/hunter-bind.ts';
import {
  HUNTER_MESH_KEYS,
  HUNTER_SKELETON_GUID,
  hunterMeshGuid,
} from '../contracts/package-guids.ts';
import type { HunterPose, HunterTransform } from '../rig/hunter-pose.ts';

export type HunterVisualState = 'unloaded' | 'loading' | 'ready' | 'failed';
export class HunterVisual {
  readonly joints: EntityHandle[] = [];
  readonly meshes: EntityHandle[] = [];
  state: HunterVisualState = 'unloaded';
  error: string | null = null;
  private owned: AssetHandle[] = [];
  private disposed = false;
  private visible = false;
  private last: (HunterTransform | undefined)[] = [];

  constructor(privateWorld: World, privateAssets?: AssetRegistry) {
    this.world = privateWorld;
    this.assets = privateAssets;
    for (const [i, [name, , pos]] of HUNTER_BIND.entries()) {
      const parent = HUNTER_PARENT[i],
        p = parent < 0 ? [0, 0, 0] : HUNTER_BIND[parent][2];
      this.joints.push(
        this.world
          .spawn(
            { component: Name, data: { value: 'souls-player/hunter/joint/' + name } },
            {
              component: AnimationTargetId,
              data: { value: deriveAnimationTargetId(HUNTER_PATHS[i]) },
            },
            { component: Transform, data: { pos: [pos[0] - p[0], pos[1] - p[1], pos[2] - p[2]] } },
            ...(parent < 0 ? [] : [{ component: ChildOf, data: { parent: this.joints[parent] } }]),
          )
          .unwrap(),
      );
    }
    for (const key of HUNTER_MESH_KEYS) {
      this.meshes.push(
        this.world
          .spawn(
            { component: Name, data: { value: 'souls-player/hunter/' + key } },
            { component: Transform, data: {} },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.hidden } },
            ...(key === 'greatsword'
              ? [
                  {
                    component: AnimationTargetId,
                    data: { value: deriveAnimationTargetId(HUNTER_WEAPON_PATH) },
                  },
                  { component: ChildOf, data: { parent: this.joints[HUNTER_INDEX['hand.R']] } },
                ]
              : []),
          )
          .unwrap(),
      );
    }
  }
  private readonly world: World;
  private readonly assets?: AssetRegistry;

  setVisible(on: boolean): void {
    if (this.disposed) return;
    if (on && this.state === 'unloaded' && this.assets) void this.load();
    if (on === this.visible) return;
    this.visible = on;
    this.applyVisibility();
  }
  private applyVisibility(): void {
    const state =
      this.visible && this.state === 'ready'
        ? VisibilityStateValue.visible
        : VisibilityStateValue.hidden;
    for (const e of this.meshes) this.world.set(e, Visibility, { state }).unwrap();
  }
  private async load(): Promise<void> {
    const assets = this.assets!;
    this.state = 'loading';
    const requests = [
      assets.load(HUNTER_SKELETON_GUID, 'skeleton'),
      ...HUNTER_MESH_KEYS.map((k) => assets.load(hunterMeshGuid(k), 'mesh')),
    ];
    const acquired: AssetHandle[] = [];
    try {
      const results = await Promise.allSettled(requests);
      for (const r of results)
        if (r.status === 'fulfilled' && r.value.ok) acquired.push(r.value.value);
      if (this.disposed) return;
      for (const r of results) {
        if (r.status === 'rejected') throw r.reason;
        if (!r.value.ok) throw r.value.error;
      }
      const skeleton = acquired[0] as AssetHandle<'skeleton'>;
      for (const [i, key] of HUNTER_MESH_KEYS.entries()) {
        const e = this.meshes[i];
        if (key !== 'greatsword')
          this.world
            .addComponent(e, { component: Skin, data: { skeleton, joints: this.joints } })
            .unwrap();
        this.world
          .addComponent(e, {
            component: MeshFilter,
            data: { assetHandle: acquired[i + 1] as AssetHandle<'mesh'> },
          })
          .unwrap();
        // The Pack publishes a separate skinned/rigid PBR program for shared material colors.
        this.world.addComponent(e, { component: MeshRenderer, data: { materials: [] } }).unwrap();
      }
      this.owned = acquired.splice(0);
      this.state = 'ready';
      this.applyVisibility();
    } catch (err) {
      if (!this.disposed) {
        this.state = 'failed';
        this.error = String(err);
        console.error('Ashen Hunter visual:', err);
      }
    } finally {
      for (const h of acquired) assets.release(h).unwrap();
    }
  }
  write(p: HunterPose): void {
    // A changed parent is propagated by ChildOf. At a steady grip, fingers, hilt and
    // many rigid children therefore need no ECS write or renderer invalidation.
    for (let i = 0; i <= this.joints.length; i++) {
      const sword = i === this.joints.length,
        t = sword ? p.swordInHand : p.local[i],
        old = this.last[i];
      if (
        old &&
        Math.abs(old.pos[0] - t.pos[0]) +
          Math.abs(old.pos[1] - t.pos[1]) +
          Math.abs(old.pos[2] - t.pos[2]) <
          1e-7 &&
        Math.abs(
          old.rot[0] * t.rot[0] +
            old.rot[1] * t.rot[1] +
            old.rot[2] * t.rot[2] +
            old.rot[3] * t.rot[3],
        ) >
          1 - 1e-11
      )
        continue;
      this.world
        .set(sword ? this.meshes[4] : this.joints[i], Transform, {
          pos: [...t.pos],
          quat: [...t.rot],
        })
        .unwrap();
      this.last[i] = t;
    }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Despawn dependants before their joints; asset-handle components release their own refs.
    for (const e of [...this.meshes, ...this.joints.slice().reverse()])
      if (this.world.hasComponent(e, Transform)) this.world.despawn(e).unwrap();
    for (const h of this.owned) this.assets?.release(h).unwrap();
    this.owned.length = 0;
  }
}
