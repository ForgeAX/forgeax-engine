// Scope J of the character animation design: the World-side visibility writer feeds
// AnimationLod from the display camera and shadow-casting lights, so tiers follow the view.
import {
  ANIMATION_TIER_HIDDEN,
  ANIMATION_TIER_SHADOW,
  AnimationLod,
  AnimationPlayer,
  animationLodStats,
  animationPlugin,
  bindAnimationTargets,
  bindRig,
} from '@forgeax/engine-animation';
import { animationVisibilityPlugin } from '@forgeax/engine-animation/visibility';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  DirectionalLight,
  renderComponentsPlugin,
} from '@forgeax/engine-render';
import { ChildOf, Name, scenePlugin, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { makeMockShaderRegistry } from '../picking/__tests__/helpers/mock-shader-registry';

const DT = 1 / 60;
const FOV = Math.PI / 3;

async function scene(shadowLight: boolean) {
  const world = new World({
    assets: new AssetRegistry({ shaderRegistry: makeMockShaderRegistry() }),
  });
  await createWorldContext(world, [
    renderComponentsPlugin(),
    scenePlugin(),
    animationPlugin(),
    animationVisibilityPlugin(),
  ]);
  // Looks down -Z from y = 1.
  world
    .spawn(
      { component: Transform, data: { pos: [0, 1, 0] } },
      {
        component: Camera,
        data: {
          fov: FOV,
          aspect: 1,
          near: 0.1,
          far: 500,
          projection: CAMERA_PROJECTION_PERSPECTIVE,
        },
      },
    )
    .unwrap();
  if (shadowLight)
    world
      .spawn({ component: DirectionalLight, data: { direction: [0, -1, 0], castShadow: true } })
      .unwrap();
  return world;
}

/** A 4-joint chain 3 units tall at half scale: reach 1.5, bounding radius 1.875. */
function character(world: World, position: [number, number, number]): EntityHandle {
  const player = world
    .spawn(
      { component: Transform, data: { pos: position, scale: [0.5, 0.5, 0.5] } },
      { component: Name, data: { value: 'Root' } },
      { component: AnimationPlayer, data: {} },
      { component: AnimationLod, data: {} },
    )
    .unwrap() as EntityHandle;
  const joints: EntityHandle[] = [];
  let parent = player;
  for (let index = 0; index < 4; index++) {
    parent = world
      .spawn(
        { component: Transform, data: { pos: [0, index === 0 ? 0 : 1, 0] } },
        { component: Name, data: { value: `J${index}` } },
        { component: ChildOf, data: { parent } },
      )
      .unwrap() as EntityHandle;
    joints.push(parent);
  }
  bindAnimationTargets(world, player, joints).unwrap();
  bindRig(world, player, {}).unwrap();
  return player;
}

function lod(world: World, player: EntityHandle) {
  const value = world.get(player, AnimationLod).unwrap();
  return { fraction: value.screenFraction, shadow: value.shadowVisible, tier: value.tier };
}

describe('animation visibility writer (scope J)', () => {
  it('assigns tiers by projected size and marks characters outside every view', async () => {
    const world = await scene(false);
    const near = character(world, [0, 0, -4]);
    const mid = character(world, [0, 0, -15]);
    const far = character(world, [0, 0, -60]);
    const tiny = character(world, [0, 0, -200]);
    const behind = character(world, [0, 0, 20]);
    for (let i = 0; i < 3; i++) world.update(DT).unwrap();
    const scale = 1 / Math.tan(FOV / 2);
    const expected = (distance: number) => (1.875 / distance) * scale;
    const read = [near, mid, far, tiny].map((player) => lod(world, player));
    // Distances from the camera at y = 1 to each root at y = 0.
    [4, 15, 60, 200].forEach((z, k) => {
      expect(read[k]?.fraction).toBeCloseTo(expected(Math.hypot(1, z)), 4);
    });
    expect(read.map((value) => value.tier)).toEqual([0, 1, 2, 3]);
    expect(lod(world, behind)).toEqual({ fraction: 0, shadow: false, tier: ANIMATION_TIER_HIDDEN });
  });

  it('keeps a character whose shadow falls into view on the shadow tier', async () => {
    for (const light of [true, false]) {
      const world = await scene(light);
      // Above the view's top edge at this depth: only its shadow, cast straight down, is seen.
      const above = character(world, [0, 40, -30]);
      for (let i = 0; i < 3; i++) world.update(DT).unwrap();
      expect(lod(world, above)).toEqual({
        fraction: 0,
        shadow: light,
        tier: light ? ANIMATION_TIER_SHADOW : ANIMATION_TIER_HIDDEN,
      });
    }
  });

  it('evaluates 25 near, mid, far and off-screen characters at their tier rates over 600 frames', async () => {
    const world = await scene(false);
    const rows: [number, number][] = [
      [-4, 1],
      [-15, 2],
      [-60, 4],
      [20, 0],
    ];
    for (const [z] of rows)
      for (let k = 0; k < 25; k++) character(world, [(k - 12) * 0.05 * Math.abs(z), 0, z]);
    for (let i = 0; i < 3; i++) world.update(DT).unwrap();
    const tiers = new Uint32Array(6);
    let evaluated = 0;
    for (let i = 0; i < 600; i++) {
      world.update(DT).unwrap();
      const stats = animationLodStats(world);
      evaluated += stats.evaluated;
      for (let t = 0; t < 6; t++) tiers[t] = (tiers[t] as number) + (stats.tiers[t] as number);
    }
    expect([...tiers]).toEqual([25 * 600, 25 * 600, 25 * 600, 0, 0, 25 * 600]);
    // Every frame for tier 0, every 2nd for tier 1, every 4th for tier 2, never off-screen.
    expect(evaluated).toBe(25 * (600 + 300 + 150));
  });
});
