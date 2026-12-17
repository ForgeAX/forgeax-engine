import { quat } from '@forgeax/engine/math';
import {
  ColliderShapeValue,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import type { SceneEntity } from '@forgeax/engine/types';
import {
  ALTAR_DAIS,
  BOSS_CHAIR_PLACEMENT,
  CANDELABRA_PLACEMENTS,
  COLUMN_PLACEMENTS,
  FLOOR_Y,
  HALL_HALF_WIDTH,
  HALL_MAX_Z,
  HALL_VAULT_HEIGHT,
  PEW_PLACEMENTS,
  type Vec3,
  degToRad,
} from '../shared/hall-layout.ts';

export type QuatTuple = readonly [number, number, number, number];

export type StaticColliderCategory =
  | 'floor'
  | 'altar-deck'
  | 'altar-ramp'
  | 'altar-balustrade'
  | 'boss-chair'
  | 'column'
  | 'perimeter-wall'
  | 'prop';

export interface CuboidColliderDescriptor {
  readonly id: string;
  readonly label: string;
  readonly category: StaticColliderCategory;
  readonly shape: 'cuboid';
  readonly pos: Vec3;
  readonly quat: QuatTuple;
  readonly halfExtents: Vec3;
  readonly friction: number;
  readonly restitution: number;
}

export interface CylinderColliderDescriptor {
  readonly id: string;
  readonly label: string;
  readonly category: StaticColliderCategory;
  readonly shape: 'cylinder';
  readonly pos: Vec3;
  readonly quat: QuatTuple;
  readonly radius: number;
  readonly halfHeight: number;
  readonly friction: number;
  readonly restitution: number;
}

export type StaticColliderDescriptor = CuboidColliderDescriptor | CylinderColliderDescriptor;

export type SceneEntityEntry = readonly [string, SceneEntity];

export function packCollisionGroups(membership: number, filter: number): number {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

export const ENV_STATIC_COLLISION_GROUPS = packCollisionGroups(0x0001, 0xffff);

const IDENTITY_QUAT: QuatTuple = Object.freeze([0, 0, 0, 1] as const);
const FLOOR_FRICTION = 0.9;
const STONE_FRICTION = 0.85;
const WOOD_FRICTION = 0.78;
const NAVE_BOUNDARY_CENTER_X = 8.05;
const NAVE_BOUNDARY_HALF_THICKNESS = 0.4;
const NAVE_BOUNDARY_INNER_X = round4(NAVE_BOUNDARY_CENTER_X - NAVE_BOUNDARY_HALF_THICKNESS);

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function axisXQuat(rad: number): QuatTuple {
  const half = rad * 0.5;
  return Object.freeze([round4(Math.sin(half)), 0, 0, round4(Math.cos(half))] as const);
}

function eulerQuat(yawRad: number, pitchRad = 0, rollRad = 0): QuatTuple {
  const q = quat.fromEuler(quat.create(), pitchRad, yawRad, rollRad, 'YXZ');
  return Object.freeze([
    round4(q[0] ?? 0),
    round4(q[1] ?? 0),
    round4(q[2] ?? 0),
    round4(q[3] ?? 1),
  ] as const);
}

/**
 * Pure helper returning simplified static physics collider descriptors for the
 * `40 x 24 x 22 m` Astral Clocktower sanctuary (`hall-layout.ts`).
 *
 * Guarantees:
 * - Central combat floor (`|x| <= 7.6, z in [-11.0, +17.8]`) is a single flat slab
 *   (`Y in [-0.5, 0.0]`) with zero bumps or protruding obstacle colliders.
 * - Revised `07_altar_dais` uses a smooth walkable central ramp (`28.9 deg`, well below
 *   45 deg climb limit) + flat dry top deck (`Y = 1.05 m`) + balustrade blockers.
 * - Boss chair, clustered columns, outer aisle props, and perimeter walls use
 *   lightweight primitive cuboids/cylinders with zero trimesh overhead.
 */
export function buildSanctuaryStaticColliders(): readonly StaticColliderDescriptor[] {
  const colliders: StaticColliderDescriptor[] = [];

  // 1. Flat hall combat floor slab (Y in [-0.5, 0.0], zero seams or bumps)
  const floorHalfThickness = 0.25;
  colliders.push(
    Object.freeze({
      id: 'collider-floor-slab',
      label: 'Sanctuary Floor Slab Collider',
      category: 'floor',
      shape: 'cuboid',
      pos: [0, FLOOR_Y - floorHalfThickness, 0] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [HALL_HALF_WIDTH + 0.5, floorHalfThickness, HALL_MAX_Z + 0.5] as const,
      friction: FLOOR_FRICTION,
      restitution: 0,
    }),
  );

  // 2. Revised 07 Altar Dais: flat top deck (Y = 1.05 m) + smooth central staircase ramp
  const deckHalfH = ALTAR_DAIS.deckY * 0.5;
  const stair = ALTAR_DAIS.stair;

  // 2a. Main rear altar deck behind stair top (z in [-17.6, -13.3], x in [-7.2, +7.2])
  const rearDepth = stair.zTop - ALTAR_DAIS.minZ; // 4.3 m
  const rearCenterZ = (ALTAR_DAIS.minZ + stair.zTop) * 0.5; // -15.45 m
  colliders.push(
    Object.freeze({
      id: 'collider-altar-deck-rear',
      label: 'Altar Top Deck Collider',
      category: 'altar-deck',
      shape: 'cuboid',
      pos: [0, round4(deckHalfH), round4(rearCenterZ)] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [round4(ALTAR_DAIS.width * 0.5), round4(deckHalfH), round4(rearDepth * 0.5)] as const,
      friction: FLOOR_FRICTION,
      restitution: 0,
    }),
  );

  // 2b. Left & right altar wings flanking the central stair (recessed cleanly inside chamfer)
  const wingWidth = ALTAR_DAIS.maxX - stair.maxX; // 2.9 m
  const wingHalfW = wingWidth * 0.5; // 1.45 m
  const wingCenterX = stair.maxX + wingHalfW; // 5.75 m
  const wingFrontZ = ALTAR_DAIS.maxZ - ALTAR_DAIS.chamferSize * 0.45; // -12.03 m
  const wingDepth = wingFrontZ - stair.zTop; // 1.27 m
  const wingCenterZ = (wingFrontZ + stair.zTop) * 0.5;
  for (const side of ['west', 'east'] as const) {
    const sign = side === 'west' ? -1 : 1;
    colliders.push(
      Object.freeze({
        id: `collider-altar-deck-${side}-wing`,
        label: `Altar ${side === 'west' ? 'West' : 'East'} Wing Collider`,
        category: 'altar-deck',
        shape: 'cuboid',
        pos: [round4(sign * wingCenterX), round4(deckHalfH), round4(wingCenterZ)] as const,
        quat: IDENTITY_QUAT,
        halfExtents: [round4(wingHalfW), round4(deckHalfH), round4(wingDepth * 0.5)] as const,
        friction: FLOOR_FRICTION,
        restitution: 0,
      }),
    );
  }

  // 2c. Smooth central altar staircase ramp (x in [-4.3, +4.3], climbing from z=-11.4 y=0 to z=-13.3 y=1.05)
  const rampRun = stair.zBottom - stair.zTop; // 1.90 m
  const rampRise = ALTAR_DAIS.deckY; // 1.05 m
  const rampLength = Math.hypot(rampRun, rampRise);
  const rampSlopeRad = Math.atan2(rampRise, rampRun); // ~0.5049 rad (~28.93 deg)
  const rampHalfThick = 0.12;
  const rampTopMidY = FLOOR_Y + rampRise * 0.5;
  const rampTopMidZ = (stair.zBottom + stair.zTop) * 0.5;
  const cosSlope = Math.cos(rampSlopeRad);
  const sinSlope = Math.sin(rampSlopeRad);
  // Outward top normal points toward (+Y cos, +Z sin); offset center inward by rampHalfThick.
  colliders.push(
    Object.freeze({
      id: 'collider-altar-stair-ramp',
      label: 'Altar Central Staircase Smooth Ramp Collider',
      category: 'altar-ramp',
      shape: 'cuboid',
      pos: [
        0,
        round4(rampTopMidY - rampHalfThick * cosSlope),
        round4(rampTopMidZ - rampHalfThick * sinSlope),
      ] as const,
      quat: axisXQuat(rampSlopeRad),
      halfExtents: [round4(stair.width * 0.5), rampHalfThick, round4(rampLength * 0.5)] as const,
      friction: FLOOR_FRICTION,
      restitution: 0,
    }),
  );

  // 3. Altar Gothic balustrade blockers (left, right, rear, and angled front chamfer cheeks)
  const bal = ALTAR_DAIS.balustrade;
  const balHalfH = 0.65;
  const balCenterY = round4(ALTAR_DAIS.deckY + balHalfH);
  const balHalfThick = 0.26;
  const sideBalFrontZ = -12.8;
  const sideBalDepth = sideBalFrontZ - bal.rearZ; // 4.65 m
  const sideBalCenterZ = round4((sideBalFrontZ + bal.rearZ) * 0.5);

  colliders.push(
    Object.freeze({
      id: 'collider-altar-balustrade-west',
      label: 'Altar West Balustrade Collider',
      category: 'altar-balustrade',
      shape: 'cuboid',
      pos: [bal.leftX, balCenterY, sideBalCenterZ] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [balHalfThick, balHalfH, round4(sideBalDepth * 0.5)] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-altar-balustrade-east',
      label: 'Altar East Balustrade Collider',
      category: 'altar-balustrade',
      shape: 'cuboid',
      pos: [bal.rightX, balCenterY, sideBalCenterZ] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [balHalfThick, balHalfH, round4(sideBalDepth * 0.5)] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-altar-balustrade-rear',
      label: 'Altar Rear Balustrade Collider',
      category: 'altar-balustrade',
      shape: 'cuboid',
      pos: [0, balCenterY, bal.rearZ] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [round4(ALTAR_DAIS.width * 0.5), balHalfH, balHalfThick] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
  );

  // Angled cheek balustrades connecting finial posts (-4.45, -11.55) -> (-7.05, -12.8)
  const cheekDx = 7.05 - 4.45; // 2.60 m
  const cheekDz = 12.8 - 11.55; // 1.25 m
  const cheekLen = Math.hypot(cheekDx, cheekDz);
  const cheekYaw = Math.atan2(cheekDz, cheekDx);
  for (const side of ['west', 'east'] as const) {
    const sign = side === 'west' ? -1 : 1;
    colliders.push(
      Object.freeze({
        id: `collider-altar-balustrade-cheek-${side}`,
        label: `Altar Front ${side === 'west' ? 'West' : 'East'} Cheek Balustrade Collider`,
        category: 'altar-balustrade',
        shape: 'cuboid',
        pos: [round4(sign * 5.75), balCenterY, -12.175] as const,
        quat: eulerQuat(sign * cheekYaw),
        halfExtents: [round4(cheekLen * 0.5), balHalfH, balHalfThick] as const,
        friction: STONE_FRICTION,
        restitution: 0,
      }),
    );
  }

  // 4. Boss high-back chair simplified box collider atop the dry altar deck
  const chairExt = BOSS_CHAIR_PLACEMENT.colliderHalfExtents;
  colliders.push(
    Object.freeze({
      id: 'collider-boss-chair',
      label: 'Boss High-Back Chair Collider',
      category: 'boss-chair',
      shape: 'cuboid',
      pos: [
        BOSS_CHAIR_PLACEMENT.pos[0],
        round4(BOSS_CHAIR_PLACEMENT.pos[1] + chairExt[1]),
        BOSS_CHAIR_PLACEMENT.pos[2],
      ] as const,
      quat: eulerQuat(BOSS_CHAIR_PLACEMENT.yawRad),
      halfExtents: [chairExt[0], chairExt[1], chairExt[2]] as const,
      friction: WOOD_FRICTION,
      restitution: 0,
    }),
  );

  // 5. Clustered Gothic column cylinders. Keep their inner edges behind the smooth nave walls.
  for (const col of COLUMN_PLACEMENTS) {
    const halfH = round4(col.height * 0.5);
    colliders.push(
      Object.freeze({
        id: `collider-${col.id}`,
        label: `Column ${col.id} Collider`,
        category: 'column',
        shape: 'cylinder',
        pos: [col.pos[0], round4(col.pos[1] + halfH), col.pos[2]] as const,
        quat: IDENTITY_QUAT,
        radius: Math.min(col.colliderRadius, round4(Math.abs(col.pos[0]) - NAVE_BOUNDARY_INNER_X)),
        halfHeight: halfH,
        friction: STONE_FRICTION,
        restitution: 0,
      }),
    );
  }

  // 6. Outer aisle tall candelabra cylinders & broken pew boxes (strictly outside COMBAT_ZONE)
  for (const cand of CANDELABRA_PLACEMENTS) {
    if (cand.collider !== 'cylinder') continue;
    const halfH = 1.45;
    colliders.push(
      Object.freeze({
        id: `collider-${cand.id}`,
        label: `Candelabra ${cand.id} Collider`,
        category: 'prop',
        shape: 'cylinder',
        pos: [cand.pos[0], round4(cand.pos[1] + halfH), cand.pos[2]] as const,
        quat: IDENTITY_QUAT,
        radius: cand.footprintRadius,
        halfHeight: halfH,
        friction: STONE_FRICTION,
        restitution: 0,
      }),
    );
  }

  for (const pew of PEW_PLACEMENTS) {
    if (pew.collider !== 'box') continue;
    const scaleX = pew.scale[0];
    const scaleY = pew.scale[1];
    const scaleZ = pew.scale[2];
    const halfH = round4(0.55 * scaleY);
    colliders.push(
      Object.freeze({
        id: `collider-${pew.id}`,
        label: `Broken Pew ${pew.id} Collider`,
        category: 'prop',
        shape: 'cuboid',
        pos: [pew.pos[0], round4(pew.pos[1] + halfH), pew.pos[2]] as const,
        quat: eulerQuat(pew.yawRad, pew.pitchRad ?? 0, pew.rollRad ?? 0),
        halfExtents: [round4(0.5 * scaleX), halfH, round4(0.85 * scaleZ)] as const,
        friction: WOOD_FRICTION,
        restitution: 0,
      }),
    );
  }

  // 7. Hall perimeter plus continuous nave boundaries in front of the side-aisle props.
  const wallHalfH = round4(HALL_VAULT_HEIGHT * 0.5);
  const wallHalfThick = 0.4;
  const wallHalfLenZ = round4(HALL_MAX_Z + wallHalfThick * 2);
  const wallHalfLenX = round4(HALL_HALF_WIDTH + wallHalfThick * 2);

  colliders.push(
    Object.freeze({
      id: 'collider-wall-west',
      label: 'West Perimeter Wall Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [round4(-HALL_HALF_WIDTH - wallHalfThick), wallHalfH, 0] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [wallHalfThick, wallHalfH, wallHalfLenZ] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-wall-east',
      label: 'East Perimeter Wall Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [round4(HALL_HALF_WIDTH + wallHalfThick), wallHalfH, 0] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [wallHalfThick, wallHalfH, wallHalfLenZ] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-wall-north-rose',
      label: 'North Rose Window Wall Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [0, wallHalfH, -19.5] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [wallHalfLenX, wallHalfH, 0.5] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-wall-south-entrance',
      label: 'South Entrance Wall Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [0, wallHalfH, 18.85] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [wallHalfLenX, wallHalfH, 0.5] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-nave-boundary-west',
      label: 'West Nave Arena Boundary Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [-NAVE_BOUNDARY_CENTER_X, 7.0, 0.0] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [NAVE_BOUNDARY_HALF_THICKNESS, 7.0, 19.6] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
    Object.freeze({
      id: 'collider-nave-boundary-east',
      label: 'East Nave Arena Boundary Collider',
      category: 'perimeter-wall',
      shape: 'cuboid',
      pos: [NAVE_BOUNDARY_CENTER_X, 7.0, 0.0] as const,
      quat: IDENTITY_QUAT,
      halfExtents: [NAVE_BOUNDARY_HALF_THICKNESS, 7.0, 19.6] as const,
      friction: STONE_FRICTION,
      restitution: 0,
    }),
  );

  return Object.freeze(colliders);
}

/**
 * Converts `StaticColliderDescriptor[]` into ready-to-spread `SceneAsset` entity entries
 * (`[key, SceneEntity]`) for `assets/scene.pack.ts`.
 */
export function buildSanctuaryColliderSceneEntities(
  descriptors: readonly StaticColliderDescriptor[] = buildSanctuaryStaticColliders(),
): readonly SceneEntityEntry[] {
  return descriptors.map((desc): SceneEntityEntry => {
    const collider =
      desc.shape === 'cylinder'
        ? {
            shape: ColliderShapeValue.cylinder,
            radius: desc.radius,
            halfHeight: desc.halfHeight,
            friction: desc.friction,
            restitution: desc.restitution,
          }
        : {
            shape: ColliderShapeValue.cuboid,
            halfExtents: [...desc.halfExtents],
            friction: desc.friction,
            restitution: desc.restitution,
          };

    return [
      desc.id,
      {
        components: {
          Name: { value: desc.label },
          Transform: {
            pos: [...desc.pos],
            scale: [1, 1, 1],
            quat: [...desc.quat],
          },
          RigidBody: { type: RigidBodyTypeValue.static },
          Collider: { ...collider, collisionGroups: ENV_STATIC_COLLISION_GROUPS },
        },
      },
    ];
  });
}

/** Convenience degree export used for sanity assertions on ramp slope. */
export const ALTAR_RAMP_SLOPE_DEG = round4(
  (Math.atan2(ALTAR_DAIS.deckY, ALTAR_DAIS.stair.zBottom - ALTAR_DAIS.stair.zTop) * 180) / Math.PI,
);

export { degToRad };
