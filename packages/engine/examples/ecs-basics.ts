import {
  createWorldContext,
  defineComponent,
  defineSystem,
  FixedTime,
  FixedUpdate,
  Time,
  Update,
  World,
} from '@forgeax/engine/ecs';
import type { Plugin } from '@forgeax/engine/plugin';
import { resolveVisibility, Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import { Mobility, MobilityKindValue, Transform } from '@forgeax/engine/scene';

const Position = defineComponent('ExamplePosition', { x: 'f32', y: 'f32', z: 'f32' });
const Velocity = defineComponent('ExampleVelocity', { vx: 'f32', vy: 'f32', vz: 'f32' });
const Enemy = defineComponent('ExampleEnemy', {});

export function runEcsBasics() {
  const world = new World({
    time: { fixedDeltaSeconds: 1 / 60, maxDeltaSeconds: 0.1, maxStepsPerUpdate: 4 },
  });

  const entity = world
    .spawn(
      { component: Position, data: { x: 0, y: 0, z: 0 } },
      { component: Velocity, data: { vx: 1, vy: 0, vz: 0 } },
      { component: Enemy, data: {} },
    )
    .unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: Mobility, data: { kind: MobilityKindValue.static } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const integrate = defineSystem({
    name: 'example/integrate',
    queries: [{ write: [Position], read: [Velocity] }],
    fn: (world, [movers], commands) => {
      const dt = world.getResource(Time).delta;
      for (const row of movers!) {
        const p = row.mut(Position);
        const v = row.get(Velocity);
        p.x += v.vx * dt;
        p.y += v.vy * dt;
        p.z += v.vz * dt;
      }
      void commands;
    },
  });

  const fixedTick = defineSystem({
    name: 'example/fixed',
    queries: [],
    fn: (world) => {
      const fixedDt = world.getResource(FixedTime).delta;
      void fixedDt;
    },
  });

  world.addSystem(Update, integrate).unwrap();
  world.addSystem(FixedUpdate, fixedTick).unwrap();
  world.update(1 / 60).unwrap();

  const visQuery = world.query({ read: [Visibility] }).unwrap();
  for (const row of visQuery) {
    void row.get(Visibility).state;
  }
  const effective = resolveVisibility(world).effective(entity);
  void effective;
  return world;
}

export async function runWithCordisPlugin() {
  const world = new World();
  const plugin: Plugin.Object<Record<string, never>> = {
    name: 'example/world-plugin',
    inject: ['world'],
    apply(c) {
      const sys = defineSystem({ name: 'example/noop', queries: [], fn: () => {} });
      c.effect(function* () {
        c.world.addSystem(Update, sys).unwrap();
        yield () => c.world.removeSystem(Update, sys).unwrap();
      });
    },
  };
  const ctx = await createWorldContext(world, [plugin]);
  await ctx.fiber.dispose();
}
