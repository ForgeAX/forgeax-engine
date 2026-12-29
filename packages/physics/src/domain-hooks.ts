import type { World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { registerPhysicsDomainHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { Collider, ColliderShapeValue, RigidBody, RigidBodyTypeValue } from './components.js';
import { PhysicsWorldResource } from './physics-world.js';
import { PHYSICS_STARTUP_OPTIONS } from './plugin-factory.js';
import { type PhysicsOptions, validateSolverIterations } from './solver-options.js';
import { beginStaticPhysicsGroup, type StaticResidentMember } from './static-residency.js';
import { PhysicsSimulation, PhysicsSync } from './system-order.js';

const STATIC_COLLIDER_SHAPES = new Set<unknown>([
  ColliderShapeValue.cuboid,
  ColliderShapeValue.sphere,
  ColliderShapeValue.capsule,
  ColliderShapeValue.trimesh,
]);

function numericField(value: unknown, index: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const item = Number((value as ArrayLike<number>)[index]);
  return Number.isFinite(item) ? item : fallback;
}

function guidText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.toLowerCase();
  if (value instanceof Uint8Array && value.length === 16) {
    const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return undefined;
}

/** Register physics domain hooks for decoupled kernel packages (`app`, `runtime`). */
export function installPhysicsDomainHooks(): void {
  registerPhysicsDomainHooks({
    colliderName: Collider.name,
    rigidBodyName: RigidBody.name,
    components: [Collider, RigidBody],
    staticColliderShapes: STATIC_COLLIDER_SHAPES,
    physicsSimulationSystem: PhysicsSimulation,
    physicsSyncSystem: PhysicsSync,
    staticBodyTypeValue: RigidBodyTypeValue.static,
    defaultColliderShapeValue: ColliderShapeValue.cuboid,
    trimeshColliderShapeValue: ColliderShapeValue.trimesh,
    validateSolverIterations,
    insertStartupOptions(world, options) {
      (world as World).insertResource(PHYSICS_STARTUP_OPTIONS, options as Readonly<PhysicsOptions>);
    },
    getPhysicsWorld(world) {
      const w = world as World;
      return w.hasResource(PhysicsWorldResource) ? w.getResource(PhysicsWorldResource) : undefined;
    },
    disposeOwnedPhysics(world) {
      const w = world as World;
      if (!w.hasResource(PhysicsWorldResource)) return;
      const physics = w.getResource(PhysicsWorldResource);
      w.removeResource(PhysicsWorldResource);
      physics.dispose();
    },
    beginStaticPhysicsGroup(physics, world, members, guard, capacity) {
      return beginStaticPhysicsGroup(
        physics,
        world as World,
        members as readonly StaticResidentMember[],
        guard as never,
        capacity,
      );
    },
    validateWorldPhysicsForDraw(world, pending) {
      const w = world as World;
      if (!w.hasResource(PhysicsWorldResource)) return true;
      const physics = w.getResource(PhysicsWorldResource);
      if (physics.getDerivedRecoveryState?.() === 'rebuild-required') return false;
      if (pending !== undefined) {
        for (const candidate of pending) {
          const pe = candidate.physicsEntity;
          if (typeof pe === 'number' && physics.getDerivedAdmission?.(pe) !== undefined) {
            return false;
          }
        }
      }
      return true;
    },
    readPhysicsPublication(world, entity = 0) {
      const w = world as World;
      if (!w.hasResource(PhysicsWorldResource)) return undefined;
      try {
        const physics = w.getResource(PhysicsWorldResource) as unknown as {
          getDerivedPublication?(
            entity: number,
          ): { revision: number; fixedStep: number } | undefined;
        };
        return physics.getDerivedPublication?.(entity);
      } catch {
        return undefined;
      }
    },
    colliderBox(collider, resolve) {
      const shape = collider.shape ?? ColliderShapeValue.cuboid;
      if (shape === ColliderShapeValue.cuboid) {
        const x = numericField(collider.halfExtents, 0, 0.5);
        const y = numericField(collider.halfExtents, 1, 0.5);
        const z = numericField(collider.halfExtents, 2, 0.5);
        return [-x, -y, -z, x, y, z];
      }
      const radius = Number(collider.radius ?? 0.5);
      if (shape === ColliderShapeValue.sphere) {
        return [-radius, -radius, -radius, radius, radius, radius];
      }
      if (shape === ColliderShapeValue.capsule) {
        const half = Number(collider.halfHeight ?? 0.5) + radius;
        return [-radius, -half, -radius, radius, half, radius];
      }
      const guid = guidText(collider.mesh);
      const mesh =
        guid === undefined
          ? undefined
          : (resolve(guid) as { kind?: string; aabb?: ArrayLike<number> } | undefined);
      return mesh?.kind === 'mesh' ? mesh.aabb : undefined;
    },
    isStaticBody(components) {
      const body = components[RigidBody.name];
      if (body !== undefined && body.type !== RigidBodyTypeValue.static) return false;
      const collider = components[Collider.name];
      if (collider !== undefined) {
        if (collider.isSensor === true) return false;
        if (!STATIC_COLLIDER_SHAPES.has(collider.shape ?? ColliderShapeValue.cuboid)) return false;
      }
      return true;
    },
  });
}

/** Insert physics startup options and register physics domain hooks before backend activation. */
export function physicsStartupPlugin(options?: Readonly<PhysicsOptions>): Plugin {
  return definePlugin(
    {
      id: 'forgeax:physics-startup',
      displayName: 'Physics Startup',
      realm: 'world',
      origin: 'engine',
      summary: 'Installs physics startup options and cross-tier domain hooks.',
    },
    {
      name: 'physics-startup',
      inject: ['world'],
      apply(ctx) {
        installPhysicsDomainHooks();
        if (options !== undefined) {
          ctx.world.insertResource(PHYSICS_STARTUP_OPTIONS, options);
        }
      },
    },
  );
}
