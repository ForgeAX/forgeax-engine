import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { type PhysicsOptions, PhysicsWorld2DResource } from '@forgeax/engine-physics';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  createRapier2DPhysicsWorld,
  type RapierPhysicsWorld2D,
  registerPhysicsSystems2D,
} from '../../rapier-physics-world-2d.js';
import { loadRapier2D } from '../../wasm-loader.js';

export interface TestWorld2D {
  readonly world: World;
  readonly physics: RapierPhysicsWorld2D;
  /** One fixed step through the registered systems. */
  step(count?: number): void;
  position(entity: EntityHandle): readonly [number, number];
  dispose(): void;
}

/** A World on the real Rapier 2D WASM with the backend's own systems. */
export async function createTestWorld2D(options: PhysicsOptions = {}): Promise<TestWorld2D> {
  const rapier = await loadRapier2D();
  if ('code' in rapier) throw rapier;
  const world = new World();
  const physics = createRapier2DPhysicsWorld(rapier, options);
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  world.insertResource(PhysicsWorld2DResource, physics);
  const release = registerPhysicsSystems2D(world);
  return {
    world,
    physics,
    step(count = 1) {
      for (let i = 0; i < count; i++) world.update(1 / 60).unwrap();
    },
    position(entity) {
      const pos = (world.get(entity, Transform).unwrap() as { pos: ArrayLike<number> }).pos;
      return [pos[0] as number, pos[1] as number];
    },
    dispose() {
      release();
      physics.dispose();
    },
  };
}
