// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
// Tier S synthetic rigs and analytic clips for rig-stage tests. Every expected value
// in the tests derives from these closed-form definitions.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle } from '@forgeax/engine-ecs';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { ChildOf, Name, scenePlugin, Transform } from '@forgeax/engine-scene';
import type {
  AnimationClip,
  AnimationTargetIdValue,
  AnimationTransformChannel,
  AssetHandle,
} from '@forgeax/engine-types';
import { AnimationPlayer } from '../../animation-player';
import { bindAnimationTargets } from '../../animation-target';
import { animationPlugin } from '../../plugin';
import { deriveAnimationTargetId } from '../../target-id';

export type Quat = [number, number, number, number];

export function axisAngle(axis: [number, number, number], degrees: number): Quat {
  const half = (degrees * Math.PI) / 360;
  const length = Math.hypot(...axis);
  const s = Math.sin(half) / length;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

export function multiply(a: readonly number[], b: readonly number[]): Quat {
  const [ax, ay, az, aw] = a as Quat;
  const [bx, by, bz, bw] = b as Quat;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function conjugate(q: readonly number[]): Quat {
  return [-(q[0] as number), -(q[1] as number), -(q[2] as number), q[3] as number];
}

/** Angle in degrees between two rotations. */
export function angleBetween(a: readonly number[], b: readonly number[]): number {
  // atan2 of the relative rotation keeps precision for small angles.
  const r = multiply(conjugate(a), b);
  return (2 * Math.atan2(Math.hypot(r[0], r[1], r[2]), Math.abs(r[3])) * 180) / Math.PI;
}

/** Codes along an error's cause chain. */
export function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (let e = error as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as never)
    if (typeof e.code === 'string') codes.push(e.code);
  return codes;
}

export function rotate(q: readonly number[], v: readonly number[]): [number, number, number] {
  const r = multiply(multiply(q, [v[0]!, v[1]!, v[2]!, 0]), conjugate(q));
  return [r[0], r[1], r[2]];
}

export function jointId(index: number): AnimationTargetIdValue {
  return deriveAnimationTargetId(['Root', ...Array.from({ length: index + 1 }, (_, i) => `J${i}`)]);
}

export interface ChainRig {
  readonly world: World;
  readonly player: EntityHandle;
  readonly joints: readonly EntityHandle[];
}

/** A player with an n-joint chain; joint i is one unit along +Y from its parent. */
export async function spawnChain(
  joints: number,
  rest: (index: number) => Quat = () => [0, 0, 0, 1],
): Promise<ChainRig> {
  const world = new World({ assets: new AssetRegistry() });
  await createWorldContext(world, [scenePlugin()]);
  await createWorldContext(world, [animationPlugin()]);
  const player = world
    .spawn(
      { component: Transform, data: {} },
      { component: Name, data: { value: 'Root' } },
      { component: AnimationPlayer, data: {} },
    )
    .unwrap() as EntityHandle;
  const entities: EntityHandle[] = [];
  let parent = player;
  for (let index = 0; index < joints; index++) {
    const joint = world
      .spawn(
        { component: Transform, data: { pos: [0, index === 0 ? 0 : 1, 0], quat: rest(index) } },
        { component: Name, data: { value: `J${index}` } },
        { component: ChildOf, data: { parent } },
      )
      .unwrap() as EntityHandle;
    entities.push(joint);
    parent = joint;
  }
  bindAnimationTargets(world, player, entities).unwrap();
  return { world, player, joints: entities };
}

export function rotationChannel(
  joint: number,
  times: readonly number[],
  values: readonly Quat[],
): AnimationTransformChannel {
  return {
    targetId: jointId(joint),
    property: 'rotation',
    sampler: {
      input: new Float32Array(times),
      output: new Float32Array(values.flat()),
      interpolation: 'LINEAR',
    },
  };
}

export function translationChannel(
  joint: number,
  times: readonly number[],
  values: readonly [number, number, number][],
): AnimationTransformChannel {
  return {
    targetId: jointId(joint),
    property: 'translation',
    sampler: {
      input: new Float32Array(times),
      output: new Float32Array(values.flat()),
      interpolation: 'LINEAR',
    },
  };
}

export function createClip(
  world: World,
  channels: readonly AnimationTransformChannel[],
  duration = 1,
): AssetHandle<'animation-clip'> {
  const clip: AnimationClip = { kind: 'animation-clip', duration, channels: [...channels] };
  return runtimeAssetRegistry(world.assets).create(clip).unwrap() as AssetHandle<'animation-clip'>;
}

export function readLocal(
  world: World,
  entity: EntityHandle,
): {
  pos: number[];
  quat: number[];
  scale: number[];
} {
  const transform = world.get(entity, Transform).unwrap();
  return {
    pos: Array.from(transform.pos),
    quat: Array.from(transform.quat),
    scale: Array.from(transform.scale),
  };
}

/** Model-space rotation of a chain joint, composed from local Transforms. */
export function modelRotation(world: World, joints: readonly EntityHandle[], index: number): Quat {
  let q: Quat = [0, 0, 0, 1];
  for (let i = 0; i <= index; i++) q = multiply(q, readLocal(world, joints[i]!).quat);
  return q;
}
