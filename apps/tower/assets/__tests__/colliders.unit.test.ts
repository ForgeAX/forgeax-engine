import { World } from '@forgeax/engine/ecs';
import { RigidBodyTypeValue } from '@forgeax/engine/physics';
import { describe, expect, it } from 'vitest';
import {
  CLOCKTOWER_ARENA_CAMERA_BOUNDS,
  createClocktowerPlayerAdapter,
} from '../player-adapter/clocktower-player-adapter.ts';
import { ALTAR_DAIS, COMBAT_ZONE, ROSE_WINDOW_LAYOUT } from '../shared/hall-layout.ts';
import {
  type StaticColliderDescriptor,
  buildSanctuaryColliderSceneEntities,
  buildSanctuaryStaticColliders,
  packCollisionGroups,
} from '../viewer/colliders.ts';

const colliders = buildSanctuaryStaticColliders();

function getCuboid(id: string) {
  const collider = colliders.find((entry) => entry.id === id);
  if (collider?.shape !== 'cuboid') throw new Error(`Expected cuboid collider ${id}`);
  return collider;
}

/** Conservative XZ footprint, accounting for cuboid pitch, yaw, and roll. */
function footprint(collider: StaticColliderDescriptor) {
  let halfX: number;
  let halfZ: number;
  if (collider.shape === 'cylinder') {
    // The static cylinders are upright, so their radius bounds both horizontal axes.
    expect(collider.quat).toEqual([0, 0, 0, 1]);
    halfX = halfZ = collider.radius;
  } else {
    const [x, y, z, w] = collider.quat;
    const [hx, hy, hz] = collider.halfExtents;
    // X and Z rows of the rotation matrix. Normalize the rounded quaternion first.
    const k = 2 / (x * x + y * y + z * z + w * w);
    halfX = Math.abs(1 - k * (y * y + z * z)) * hx +
      Math.abs(k * (x * y - w * z)) * hy + Math.abs(k * (x * z + w * y)) * hz;
    halfZ = Math.abs(k * (x * z - w * y)) * hx +
      Math.abs(k * (y * z + w * x)) * hy + Math.abs(1 - k * (x * x + y * y)) * hz;
  }
  return {
    minX: collider.pos[0] - halfX,
    maxX: collider.pos[0] + halfX,
    minZ: collider.pos[2] - halfZ,
    maxZ: collider.pos[2] + halfZ,
  };
}

type Footprint = ReturnType<typeof footprint>;

function overlaps(a: Footprint, b: Footprint): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;
}

describe('Sanctuary static colliders', () => {
  it('stamps every cuboid and cylinder with explicit ENV_STATIC collision groups', () => {
    const groups = packCollisionGroups(0x0001, 0xffff);
    expect(groups).toBe(0x0001ffff);
    expect(packCollisionGroups(0x18000, 0x10002)).toBe(0x80000002);
    const entities = buildSanctuaryColliderSceneEntities();
    expect(entities).toHaveLength(colliders.length);
    for (const [id, entity] of entities) {
      expect(entity.components, id).toMatchObject({
        RigidBody: { type: RigidBodyTypeValue.static },
        Collider: { collisionGroups: groups },
      });
    }
  });

  it.each([{ side: 'west', sign: -1 }, { side: 'east', sign: 1 }])(
    'keeps the $side nave collider continuous and ahead of the columns',
    ({ side, sign }) => {
      const wall = getCuboid(`collider-nave-boundary-${side}`);
      expect(wall.category).toBe('perimeter-wall');
      expect(wall.pos).toEqual([sign * 8.05, 7, 0]);
      expect(wall.quat).toEqual([0, 0, 0, 1]);
      expect(wall.halfExtents).toEqual([0.4, 7, 19.6]);
      const innerX = Math.abs(wall.pos[0]) - wall.halfExtents[0];
      expect(innerX).toBeCloseTo(7.65, 12);
      expect(innerX).toBeGreaterThan(COMBAT_ZONE.maxX);
      expect(innerX).toBeGreaterThan(ALTAR_DAIS.maxX);
      for (const column of colliders.filter((collider) =>
        collider.category === 'column' && Math.sign(collider.pos[0]) === sign,
      )) {
        if (column.shape !== 'cylinder') throw new Error(`Expected column cylinder ${column.id}`);
        expect(Math.abs(column.pos[0]) - column.radius, column.id).toBeGreaterThanOrEqual(innerX - 1e-12);
      }
    },
  );

  it('places the south wall ahead of the entrance arch and doors', () => {
    const wall = getCuboid('collider-wall-south-entrance');
    expect(wall.pos).toEqual([0, 11, 18.85]);
    expect(wall.halfExtents).toEqual([12.8, 11, 0.5]);
    const innerZ = footprint(wall).minZ;
    expect(innerZ).toBeCloseTo(18.35, 12);
    expect(innerZ).toBeGreaterThan(COMBAT_ZONE.maxZ);
    expect(innerZ).toBeLessThan(18.46);
    expect(innerZ).toBeLessThan(19.19);
  });

  it('places the north wall just ahead of the rose window tracery', () => {
    const wall = getCuboid('collider-wall-north-rose');
    expect(wall.pos).toEqual([0, 11, -19.5]);
    expect(wall.halfExtents).toEqual([12.8, 11, 0.5]);
    const innerZ = footprint(wall).maxZ;
    expect(innerZ).toBeCloseTo(-19, 12);
    expect(innerZ - ROSE_WINDOW_LAYOUT.traceryFrontZ).toBeCloseTo(0.1, 12);
  });

  it('keeps every non-floor static collider out of the combat zone', () => {
    expect(COMBAT_ZONE).toMatchObject({ minX: -7.6, maxX: 7.6, minZ: -11, maxZ: 17.8 });
    for (const collider of colliders) {
      if (collider.category === 'floor') continue;
      expect(overlaps(footprint(collider), COMBAT_ZONE), collider.id).toBe(false);
    }
  });

  it('thickens and raises all five altar balustrades while leaving the central stair clear', () => {
    const stair = ALTAR_DAIS.stair;
    const stairFootprint = { minX: stair.minX, maxX: stair.maxX, minZ: stair.zTop, maxZ: stair.zBottom };
    expect(colliders.filter((collider) => collider.category === 'altar-balustrade')).toHaveLength(5);
    for (const name of ['west', 'east', 'rear', 'cheek-west', 'cheek-east']) {
      const rail = getCuboid(`collider-altar-balustrade-${name}`);
      const thicknessAxis = name === 'west' || name === 'east' ? 0 : 2;
      expect(rail.halfExtents[thicknessAxis]).toBe(0.26);
      expect(rail.halfExtents[1]).toBe(0.65);
      expect(rail.pos[1]).toBe(1.7);
      expect(rail.pos[1] + rail.halfExtents[1]).toBeCloseTo(2.35, 12);
      const bounds = footprint(rail);
      expect(bounds.maxZ, rail.id).toBeLessThan(COMBAT_ZONE.minZ);
      expect(overlaps(bounds, stairFootprint), rail.id).toBe(false);
    }
  });

  it('hands the camera bounds to the player adapter with a 0.40m inset at the nave and south walls', () => {
    const bounds = CLOCKTOWER_ARENA_CAMERA_BOUNDS;
    expect(bounds).toEqual({
      minX: -7.25, maxX: 7.25, minY: 0.45, maxY: 16, minZ: -17.05, maxZ: 17.95,
    });
    expect(Object.isFrozen(bounds)).toBe(true);
    expect(createClocktowerPlayerAdapter({ world: new World() }).arenaCameraBounds).toBe(bounds);
    expect(bounds.minX - footprint(getCuboid('collider-nave-boundary-west')).maxX).toBeCloseTo(0.40, 12);
    expect(footprint(getCuboid('collider-nave-boundary-east')).minX - bounds.maxX).toBeCloseTo(0.40, 12);
    expect(footprint(getCuboid('collider-wall-south-entrance')).minZ - bounds.maxZ).toBeCloseTo(0.40, 12);
  });
});
