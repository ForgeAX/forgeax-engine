import {
  ARCH_CORE_TAG,
  CUTAWAY_EAST_UPPER_TAG,
  CUTAWAY_ROOF_TAG,
  type CutawayGroupTag,
  type MeshKey,
} from './asset-refs.ts';

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

/** Converts degrees to radians. */
export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Seeded deterministic PRNG (Mulberry32). Never use Math.random() in packs or layout code. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Core Sanctuary Spatial Dimensions (Y-up, right-handed, meters)
// +Z = Entrance (+20 m), -Z = Altar / Clockwork / Rose Window (-20 m)
// -X = West aisle (left from entrance), +X = East aisle (right from entrance)
// ---------------------------------------------------------------------------

export const HALL_LENGTH = 40.0;
export const HALL_WIDTH = 24.0;
export const HALL_HALF_WIDTH = HALL_WIDTH / 2;
export const HALL_VAULT_HEIGHT = 22.0;
export const HALL_MIN_Z = -HALL_LENGTH / 2;
export const HALL_MAX_Z = HALL_LENGTH / 2;

export const FLOOR_Y = 0.0;
export const SHALLOW_WATER_Y = 0.02;
export const COMBAT_WIDTH = 16.0;
export const AISLE_WIDTH = 4.0;

/**
 * Unobstructed central combat floor zone (`|x| <= 7.6, z in [-11.0, +17.8]`).
 * Unit tests guarantee zero freestanding props, candelabra, pews, rubble, or stairs intrude here.
 */
export const COMBAT_ZONE = Object.freeze({
  minX: -7.6,
  maxX: 7.6,
  minZ: -11.0,
  maxZ: 17.8,
  floorY: FLOOR_Y,
});

/** Returns true if a circle centered at (x, z) with `radius` overlaps the central combat zone. */
export function overlapsCombatZone(x: number, z: number, radius = 0): boolean {
  const clampedX = Math.max(COMBAT_ZONE.minX, Math.min(COMBAT_ZONE.maxX, x));
  const clampedZ = Math.max(COMBAT_ZONE.minZ, Math.min(COMBAT_ZONE.maxZ, z));
  const dx = x - clampedX;
  const dz = z - clampedZ;
  if (radius <= 0) {
    return (
      x >= COMBAT_ZONE.minX &&
      x <= COMBAT_ZONE.maxX &&
      z >= COMBAT_ZONE.minZ &&
      z <= COMBAT_ZONE.maxZ
    );
  }
  return dx * dx + dz * dz < radius * radius - 1e-9;
}

// ---------------------------------------------------------------------------
// 6-Bay Symmetrical Gothic Colonnade (Bay 0..5, 5.2 m each)
// ---------------------------------------------------------------------------

export const BAY_COUNT = 6;
export const BAY_SPAN_Z = 5.2;
export const COLONNADE_Z_START = 16.4;
export const COLONNADE_Z_END = Number((COLONNADE_Z_START - BAY_COUNT * BAY_SPAN_Z).toFixed(4)); // -14.8

export const COLUMN_AXIS_X = 8.2;
export const COLUMN_HEIGHT = 12.8;
export const COLUMN_SHAFT_RADIUS = 0.56;
export const COLUMN_COLLIDER_RADIUS = 0.85;
export const OUTER_WALL_X = HALL_HALF_WIDTH; // 12.0

/** 7 column stations along Z defining the 6 standard 5.2 m bays: [16.4, 11.2, 6.0, 0.8, -4.4, -9.6, -14.8]. */
export const COLUMN_STATIONS_Z: readonly number[] = Object.freeze(
  Array.from({ length: BAY_COUNT + 1 }, (_, i) =>
    Number((COLONNADE_Z_START - i * BAY_SPAN_Z).toFixed(4)),
  ),
);

export type HallSide = 'west' | 'east';

export interface BayLayout {
  readonly index: number;
  readonly id: string;
  readonly zFront: number;
  readonly zBack: number;
  readonly zCenter: number;
  readonly vaultCutawayTag: CutawayGroupTag;
  readonly westUpperTag: CutawayGroupTag;
  readonly eastUpperTag: CutawayGroupTag;
}

export const BAY_LAYOUTS: readonly BayLayout[] = Object.freeze(
  Array.from({ length: BAY_COUNT }, (_, index) => {
    const zFront = COLUMN_STATIONS_Z[index]!;
    const zBack = COLUMN_STATIONS_Z[index + 1]!;
    const zCenter = Number(((zFront + zBack) * 0.5).toFixed(4));
    return Object.freeze({
      index,
      id: `bay-${index}`,
      zFront,
      zBack,
      zCenter,
      vaultCutawayTag: CUTAWAY_ROOF_TAG,
      westUpperTag: ARCH_CORE_TAG,
      eastUpperTag: CUTAWAY_EAST_UPPER_TAG,
    });
  }),
);

export interface ColumnPlacement {
  readonly id: string;
  readonly stationIndex: number;
  readonly side: HallSide;
  readonly meshKey: Extract<MeshKey, 'gothicColumn' | 'gothicPilaster'>;
  readonly pos: Vec3;
  readonly yawRad: number;
  readonly height: number;
  readonly colliderRadius: number;
  readonly cutawayTag: CutawayGroupTag;
}

export const COLUMN_PLACEMENTS: readonly ColumnPlacement[] = Object.freeze(
  COLUMN_STATIONS_Z.flatMap((z, stationIndex) => [
    Object.freeze({
      id: `col-west-${stationIndex}`,
      stationIndex,
      side: 'west' as const,
      meshKey: 'gothicColumn' as const,
      pos: [-COLUMN_AXIS_X, FLOOR_Y, z] as const,
      yawRad: 0,
      height: COLUMN_HEIGHT,
      colliderRadius: COLUMN_COLLIDER_RADIUS,
      cutawayTag: ARCH_CORE_TAG,
    }),
    Object.freeze({
      id: `col-east-${stationIndex}`,
      stationIndex,
      side: 'east' as const,
      meshKey: 'gothicColumn' as const,
      pos: [COLUMN_AXIS_X, FLOOR_Y, z] as const,
      yawRad: Math.PI,
      height: COLUMN_HEIGHT,
      colliderRadius: COLUMN_COLLIDER_RADIUS,
      cutawayTag: CUTAWAY_EAST_UPPER_TAG,
    }),
  ]),
);

export const PILASTER_PLACEMENTS: readonly ColumnPlacement[] = Object.freeze(
  COLUMN_STATIONS_Z.flatMap((z, stationIndex) => [
    Object.freeze({
      id: `pilaster-west-${stationIndex}`,
      stationIndex,
      side: 'west' as const,
      meshKey: 'gothicPilaster' as const,
      pos: [-OUTER_WALL_X, FLOOR_Y, z] as const,
      yawRad: Number(degToRad(90).toFixed(6)),
      height: COLUMN_HEIGHT,
      colliderRadius: 0.45,
      cutawayTag: ARCH_CORE_TAG,
    }),
    Object.freeze({
      id: `pilaster-east-${stationIndex}`,
      stationIndex,
      side: 'east' as const,
      meshKey: 'gothicPilaster' as const,
      pos: [OUTER_WALL_X, FLOOR_Y, z] as const,
      yawRad: Number(degToRad(-90).toFixed(6)),
      height: COLUMN_HEIGHT,
      colliderRadius: 0.45,
      cutawayTag: CUTAWAY_EAST_UPPER_TAG,
    }),
  ]),
);

export interface LancetWindowPlacement {
  readonly id: string;
  readonly bayIndex: number;
  readonly side: HallSide;
  readonly pos: Vec3;
  readonly inwardNormal: Vec3;
  readonly sillY: number;
  readonly width: number;
  readonly height: number;
  /** On the moon-facing east wall, only bays 1, 3, and 5 host a lancet LightFunction spot. */
  readonly hasLightFunctionSpot: boolean;
  readonly cutawayTag: CutawayGroupTag;
}

export const LANCET_WINDOW_PLACEMENTS: readonly LancetWindowPlacement[] = Object.freeze(
  BAY_LAYOUTS.flatMap((bay) => {
    const hasLightFunctionSpot = bay.index === 1 || bay.index === 3 || bay.index === 5;
    return [
      Object.freeze({
        id: `lancet-west-${bay.index}`,
        bayIndex: bay.index,
        side: 'west' as const,
        pos: [-OUTER_WALL_X, 7.35, bay.zCenter] as const,
        inwardNormal: [1, 0, 0] as const,
        sillY: 2.6,
        width: 2.1,
        height: 9.5,
        hasLightFunctionSpot: false,
        cutawayTag: ARCH_CORE_TAG,
      }),
      Object.freeze({
        id: `lancet-east-${bay.index}`,
        bayIndex: bay.index,
        side: 'east' as const,
        pos: [OUTER_WALL_X, 7.35, bay.zCenter] as const,
        inwardNormal: [-1, 0, 0] as const,
        sillY: 2.6,
        width: 2.1,
        height: 9.5,
        hasLightFunctionSpot,
        cutawayTag: CUTAWAY_EAST_UPPER_TAG,
      }),
    ];
  }),
);

// ---------------------------------------------------------------------------
// Entrance Portal (+Z end), Revised 07 Altar Dais (-Z end), Boss Chair,
// Clockwork, and Rose Window
// ---------------------------------------------------------------------------

export const ENTRANCE_PORTAL = Object.freeze({
  center: [0, FLOOR_Y, 19.2] satisfies Vec3,
  minZ: 18.4,
  maxZ: 20.0,
  minX: -4.5,
  maxX: 4.5,
  portalHeight: 12.5,
  doorWidthTotal: 4.3,
  doorLeafWidth: 2.15,
  doorHeight: 6.8,
  doorZ: 19.35,
  leftHingePos: [-2.15, FLOOR_Y, 19.35] satisfies Vec3,
  rightHingePos: [2.15, FLOOR_Y, 19.35] satisfies Vec3,
});

/**
 * Revised `07_altar_dais.png` authority:
 * - Low wide dais `14.4 × 6.2 × 1.05 m` (`x in [-7.2, +7.2]`, `z in [-17.6, -11.4]`)
 * - Symmetrical 45-degree front corners
 * - Single wide 5-step central stair (`width 8.6 m`, `stepRise 0.21 m`, `stepRun 0.38 m`)
 * - Continuous Gothic pointed-arch balustrade on left, right, and rear edges
 * - Strictly NO deprecated offset steps or side stairs; deck stays completely dry.
 */
export const ALTAR_DAIS = Object.freeze({
  center: [0, FLOOR_Y, -14.5] satisfies Vec3,
  width: 14.4,
  depth: 6.2,
  height: 1.05,
  minX: -7.2,
  maxX: 7.2,
  minZ: -17.6,
  maxZ: -11.4,
  deckY: 1.05,
  chamferSize: 1.4,
  stair: Object.freeze({
    width: 8.6,
    minX: -4.3,
    maxX: 4.3,
    stepCount: 5,
    stepRise: 0.21,
    stepRun: 0.38,
    totalDepth: 1.9,
    zBottom: -11.4,
    zTop: -13.3,
    hasSideStairs: false as const,
    isOffsetStair: false as const,
  }),
  balustrade: Object.freeze({
    leftX: -7.05,
    rightX: 7.05,
    rearZ: -17.45,
    height: 1.08,
    finialPosts: Object.freeze([
      [-4.45, 1.05, -11.55] satisfies Vec3,
      [4.45, 1.05, -11.55] satisfies Vec3,
      [-7.05, 1.05, -12.8] satisfies Vec3,
      [7.05, 1.05, -12.8] satisfies Vec3,
      [-7.05, 1.05, -17.45] satisfies Vec3,
      [7.05, 1.05, -17.45] satisfies Vec3,
    ]),
  }),
});

/** `08_boss_chair` placed strictly on the longitudinal axis atop the altar dais, facing +Z. */
export const BOSS_CHAIR_PLACEMENT = Object.freeze({
  pos: [0, ALTAR_DAIS.deckY, -15.0] satisfies Vec3,
  yawRad: 0,
  height: 3.35,
  colliderHalfExtents: [0.6, 1.65, 0.55] satisfies Vec3,
});

/** `06_rose_window` centered on the -Z sanctuary end wall (`R = 8.0 m`). */
export const ROSE_WINDOW_LAYOUT = Object.freeze({
  center: [0, 12.6, -19.25] satisfies Vec3,
  radius: 8.0,
  diameter: 16.0,
  bottomY: 4.6,
  topY: 20.6,
  traceryDepth: 0.55,
  /** Front-most face of the rose window stone tracery (`-19.10 m`), leaving `>= 0.55 m` clear of clockwork `zMin = -18.55 m`. */
  traceryFrontZ: -19.1,
  traceryBackZ: -19.65,
});

function unitDirection([x, y, z]: Vec3): Vec3 {
  const length = Math.hypot(x, y, z);
  return Object.freeze([x / length, y / length, z / length] as const);
}

/** From the master camera this sightline crosses the rose at 21.2 deg; the primary gap ends at 15 deg. */
export const MOON_VISUAL_TOWARD_DIR = unitDirection([0.135, 0.320, -0.938]);

/** Direction from the hall toward the source of the projected moonlight. */
export const MOON_LIGHT_TOWARD_DIR = unitDirection([0.240, 0.460, -0.855]);

/** Direction the light travels: down and west from the window into the hall. */
export const MOON_LIGHT_OUTGOING_DIR: Vec3 = Object.freeze([
  -MOON_LIGHT_TOWARD_DIR[0],
  -MOON_LIGHT_TOWARD_DIR[1],
  -MOON_LIGHT_TOWARD_DIR[2],
] as const);

/** `05_clockwork` coaxial assembly in front of the rose window (`z in [-18.55, -18.05]`). */
export const CLOCKWORK_LAYOUT = Object.freeze({
  center: [0, 12.6, -18.3] satisfies Vec3,
  zMin: -18.55,
  zMax: -18.05,
  outerRadius: 6.8,
  outerDiameter: 13.6,
  minClearanceFromRoseM: 0.55,
});

// ---------------------------------------------------------------------------
// 2 cm Shallow Water Sheet & Altar Cutout (`Y = 0.02 m`)
// ---------------------------------------------------------------------------

export const SHALLOW_WATER_LAYOUT = Object.freeze({
  surfaceY: SHALLOW_WATER_Y,
  minX: -11.85,
  maxX: 11.85,
  minZ: -19.4,
  maxZ: 19.4,
  featherWidthM: 0.35,
  /** Exact dry-altar cutout rectangle (`z <= -11.35, |x| <= 7.25`) strictly excluding the entire dais & stair. */
  altarCutout: Object.freeze({
    minX: -7.25,
    maxX: 7.25,
    minZ: -19.6,
    maxZ: -11.35,
  }),
});

/** Returns true if `(x, z)` lies inside the dry altar dais cutout rectangle. */
export function isInsideAltarCutout(x: number, z: number): boolean {
  const c = SHALLOW_WATER_LAYOUT.altarCutout;
  return x >= c.minX && x <= c.maxX && z >= c.minZ && z <= c.maxZ;
}

/** Returns true if `(x, z)` is covered by the 2 cm shallow water sheet (inside bounds and outside dry altar cutout). */
export function isPointInShallowWater(x: number, z: number): boolean {
  const w = SHALLOW_WATER_LAYOUT;
  if (x < w.minX || x > w.maxX || z < w.minZ || z > w.maxZ) {
    return false;
  }
  return !isInsideAltarCutout(x, z);
}

// ---------------------------------------------------------------------------
// Candelabra, Grouped Warm Candle Lights, and Secondary Aisle Props
// ---------------------------------------------------------------------------

export interface PropPlacement {
  readonly id: string;
  readonly meshKey: MeshKey;
  readonly side: HallSide | 'center';
  readonly pos: Vec3;
  readonly yawRad: number;
  readonly rollRad?: number;
  readonly pitchRad?: number;
  readonly scale: Vec3;
  readonly footprintRadius: number;
  readonly collider: 'cylinder' | 'box' | 'none';
  readonly cutawayTag: CutawayGroupTag;
}

/** Symmetric candelabra & candle pedestal placements strictly outside the central combat zone. */
export const CANDELABRA_PLACEMENTS: readonly PropPlacement[] = Object.freeze([
  // 6 symmetric pairs of tall 9-branch candelabra along colonnade bays (x = +/-8.85, inner edge 8.40 > 7.6)
  ...BAY_LAYOUTS.flatMap((bay) => [
    Object.freeze({
      id: `candelabra-west-bay-${bay.index}`,
      meshKey: 'candelabraTall' as const,
      side: 'west' as const,
      pos: [-8.85, FLOOR_Y, bay.zCenter] as const,
      yawRad: Number(degToRad(90).toFixed(6)),
      scale: [1, 1, 1] as const,
      footprintRadius: 0.45,
      collider: 'cylinder' as const,
      cutawayTag: ARCH_CORE_TAG,
    }),
    Object.freeze({
      id: `candelabra-east-bay-${bay.index}`,
      meshKey: 'candelabraTall' as const,
      side: 'east' as const,
      pos: [8.85, FLOOR_Y, bay.zCenter] as const,
      yawRad: Number(degToRad(-90).toFixed(6)),
      scale: [1, 1, 1] as const,
      footprintRadius: 0.45,
      collider: 'cylinder' as const,
      cutawayTag: ARCH_CORE_TAG,
    }),
  ]),

  // 2 symmetric pairs of mid 5-branch candelabra flanking the dry altar dais (z < -11.4)
  Object.freeze({
    id: 'candelabra-altar-front-west',
    meshKey: 'candelabraMid' as const,
    side: 'west' as const,
    pos: [-5.8, ALTAR_DAIS.deckY, -12.3] as const,
    yawRad: Number(degToRad(35).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.35,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candelabra-altar-front-east',
    meshKey: 'candelabraMid' as const,
    side: 'east' as const,
    pos: [5.8, ALTAR_DAIS.deckY, -12.3] as const,
    yawRad: Number(degToRad(-35).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.35,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candelabra-altar-rear-west',
    meshKey: 'candelabraMid' as const,
    side: 'west' as const,
    pos: [-5.4, ALTAR_DAIS.deckY, -16.2] as const,
    yawRad: Number(degToRad(15).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.35,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candelabra-altar-rear-east',
    meshKey: 'candelabraMid' as const,
    side: 'east' as const,
    pos: [5.4, ALTAR_DAIS.deckY, -16.2] as const,
    yawRad: Number(degToRad(-15).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.35,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),

  // 1 symmetric pair of tall candelabra flanking the entrance portal (z = 18.4, outside combat z <= 17.8)
  Object.freeze({
    id: 'candelabra-entrance-west',
    meshKey: 'candelabraTall' as const,
    side: 'west' as const,
    pos: [-4.9, FLOOR_Y, 18.4] as const,
    yawRad: Number(degToRad(180).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.45,
    collider: 'cylinder' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candelabra-entrance-east',
    meshKey: 'candelabraTall' as const,
    side: 'east' as const,
    pos: [4.9, FLOOR_Y, 18.4] as const,
    yawRad: Number(degToRad(180).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.45,
    collider: 'cylinder' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),

  // 2 symmetric pairs of low Gothic stone candle pedestals in the outer aisles
  Object.freeze({
    id: 'candle-pedestal-west-front',
    meshKey: 'candlePedestal' as const,
    side: 'west' as const,
    pos: [-9.6, FLOOR_Y, 6.0] as const,
    yawRad: Number(degToRad(90).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.42,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candle-pedestal-east-front',
    meshKey: 'candlePedestal' as const,
    side: 'east' as const,
    pos: [9.6, FLOOR_Y, 6.0] as const,
    yawRad: Number(degToRad(-90).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.42,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candle-pedestal-west-rear',
    meshKey: 'candlePedestal' as const,
    side: 'west' as const,
    pos: [-9.6, FLOOR_Y, -4.4] as const,
    yawRad: Number(degToRad(90).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.42,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'candle-pedestal-east-rear',
    meshKey: 'candlePedestal' as const,
    side: 'east' as const,
    pos: [9.6, FLOOR_Y, -4.4] as const,
    yawRad: Number(degToRad(-90).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.42,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
]);

export interface CandleLightGroupSpec {
  readonly id: string;
  readonly side: HallSide;
  readonly pos: Vec3;
  readonly colorLinear: Vec3;
  readonly intensity: number;
  readonly rangeM: number;
  readonly castShadow: false;
  readonly flickerSeed: number;
  readonly flickerAmplitude: number;
  readonly flickerFreqHz: number;
}

/**
 * 10 grouped warm non-shadow candle PointLights (5 symmetric pairs).
 * Provides warm amber floor/water reflection pillars contrasting against the cold-grey overcast skylight.
 */
export const CANDLE_LIGHT_GROUPS: readonly CandleLightGroupSpec[] = Object.freeze([
  Object.freeze({
    id: 'candle-light-entrance-west',
    side: 'west' as const,
    pos: [-4.9, 2.35, 18.2] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 14.0,
    rangeM: 8.5,
    castShadow: false as const,
    flickerSeed: 101,
    flickerAmplitude: 0.09,
    flickerFreqHz: 2.3,
  }),
  Object.freeze({
    id: 'candle-light-entrance-east',
    side: 'east' as const,
    pos: [4.9, 2.35, 18.2] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 14.0,
    rangeM: 8.5,
    castShadow: false as const,
    flickerSeed: 102,
    flickerAmplitude: 0.09,
    flickerFreqHz: 2.5,
  }),
  Object.freeze({
    id: 'candle-light-front-west',
    side: 'west' as const,
    pos: [-8.75, 2.55, 11.2] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.0,
    rangeM: 9.0,
    castShadow: false as const,
    flickerSeed: 201,
    flickerAmplitude: 0.11,
    flickerFreqHz: 2.7,
  }),
  Object.freeze({
    id: 'candle-light-front-east',
    side: 'east' as const,
    pos: [8.75, 2.55, 11.2] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.0,
    rangeM: 9.0,
    castShadow: false as const,
    flickerSeed: 202,
    flickerAmplitude: 0.11,
    flickerFreqHz: 2.9,
  }),
  Object.freeze({
    id: 'candle-light-mid-west',
    side: 'west' as const,
    pos: [-8.75, 2.55, 3.4] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.5,
    rangeM: 9.0,
    castShadow: false as const,
    flickerSeed: 301,
    flickerAmplitude: 0.1,
    flickerFreqHz: 2.4,
  }),
  Object.freeze({
    id: 'candle-light-mid-east',
    side: 'east' as const,
    pos: [8.75, 2.55, 3.4] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.5,
    rangeM: 9.0,
    castShadow: false as const,
    flickerSeed: 302,
    flickerAmplitude: 0.1,
    flickerFreqHz: 2.6,
  }),
  Object.freeze({
    id: 'candle-light-rear-west',
    side: 'west' as const,
    pos: [-8.75, 2.55, -7.0] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.5,
    rangeM: 9.2,
    castShadow: false as const,
    flickerSeed: 401,
    flickerAmplitude: 0.1,
    flickerFreqHz: 2.8,
  }),
  Object.freeze({
    id: 'candle-light-rear-east',
    side: 'east' as const,
    pos: [8.75, 2.55, -7.0] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 16.5,
    rangeM: 9.2,
    castShadow: false as const,
    flickerSeed: 402,
    flickerAmplitude: 0.1,
    flickerFreqHz: 2.2,
  }),
  Object.freeze({
    id: 'candle-light-altar-west',
    side: 'west' as const,
    pos: [-5.6, 2.95, -13.6] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 18.0,
    rangeM: 9.8,
    castShadow: false as const,
    flickerSeed: 501,
    flickerAmplitude: 0.08,
    flickerFreqHz: 2.1,
  }),
  Object.freeze({
    id: 'candle-light-altar-east',
    side: 'east' as const,
    pos: [5.6, 2.95, -13.6] as const,
    colorLinear: [1.0, 0.62, 0.28] as const,
    intensity: 18.0,
    rangeM: 9.8,
    castShadow: false as const,
    flickerSeed: 502,
    flickerAmplitude: 0.08,
    flickerFreqHz: 2.35,
  }),
]);

/** Symmetric tattered crimson banners hanging from the upper colonnade bays. */
export const BANNER_PLACEMENTS: readonly PropPlacement[] = Object.freeze(
  BAY_LAYOUTS.flatMap((bay) => [
    Object.freeze({
      id: `banner-west-${bay.index}`,
      meshKey: 'bannerTattered' as const,
      side: 'west' as const,
      pos: [-8.55, 9.4, bay.zCenter] as const,
      yawRad: Number(degToRad(90).toFixed(6)),
      scale: [1, 1, 1] as const,
      footprintRadius: 0.3,
      collider: 'none' as const,
      cutawayTag: ARCH_CORE_TAG,
    }),
    Object.freeze({
      id: `banner-east-${bay.index}`,
      meshKey: 'bannerTattered' as const,
      side: 'east' as const,
      pos: [8.55, 9.4, bay.zCenter] as const,
      yawRad: Number(degToRad(-90).toFixed(6)),
      scale: [1, 1, 1] as const,
      footprintRadius: 0.3,
      collider: 'none' as const,
      cutawayTag: CUTAWAY_EAST_UPPER_TAG,
    }),
  ]),
);

/** Broken Gothic wooden pews recessed in the side aisles (`|x| = 10.35`, strictly outside combat zone). */
export const PEW_PLACEMENTS: readonly PropPlacement[] = Object.freeze([
  Object.freeze({
    id: 'pew-west-bay-1',
    meshKey: 'pewBroken' as const,
    side: 'west' as const,
    pos: [-10.35, FLOOR_Y, 8.6] as const,
    yawRad: Number(degToRad(12).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.9,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'pew-east-bay-1',
    meshKey: 'pewBroken' as const,
    side: 'east' as const,
    pos: [10.35, FLOOR_Y, 8.6] as const,
    yawRad: Number(degToRad(-14).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.9,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'pew-west-bay-2',
    meshKey: 'pewBroken' as const,
    side: 'west' as const,
    pos: [-10.4, FLOOR_Y, 3.2] as const,
    yawRad: Number(degToRad(-8).toFixed(6)),
    rollRad: Number(degToRad(4).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.9,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'pew-east-bay-2',
    meshKey: 'pewBroken' as const,
    side: 'east' as const,
    pos: [10.4, FLOOR_Y, 3.2] as const,
    yawRad: Number(degToRad(11).toFixed(6)),
    rollRad: Number(degToRad(-3).toFixed(6)),
    scale: [1, 1, 1] as const,
    footprintRadius: 0.9,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'pew-west-bay-4',
    meshKey: 'pewBroken' as const,
    side: 'west' as const,
    pos: [-10.35, FLOOR_Y, -6.9] as const,
    yawRad: Number(degToRad(18).toFixed(6)),
    scale: [0.95, 0.95, 0.95] as const,
    footprintRadius: 0.88,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'pew-east-bay-4',
    meshKey: 'pewBroken' as const,
    side: 'east' as const,
    pos: [10.35, FLOOR_Y, -6.9] as const,
    yawRad: Number(degToRad(-16).toFixed(6)),
    scale: [0.95, 0.95, 0.95] as const,
    footprintRadius: 0.88,
    collider: 'box' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
]);

/** Weathered stone rubble piles tucked along outer aisle walls and column plinths (strictly outside combat zone). */
export const RUBBLE_PLACEMENTS: readonly PropPlacement[] = Object.freeze([
  Object.freeze({
    id: 'rubble-west-0',
    meshKey: 'floorRubblePile' as const,
    side: 'west' as const,
    pos: [-10.95, FLOOR_Y, 14.2] as const,
    yawRad: Number(degToRad(24).toFixed(6)),
    scale: [1.0, 0.9, 1.0] as const,
    footprintRadius: 0.65,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-east-0',
    meshKey: 'floorRubblePile' as const,
    side: 'east' as const,
    pos: [10.95, FLOOR_Y, 14.2] as const,
    yawRad: Number(degToRad(-31).toFixed(6)),
    scale: [1.0, 0.9, 1.0] as const,
    footprintRadius: 0.65,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-west-1',
    meshKey: 'floorRubblePile' as const,
    side: 'west' as const,
    pos: [-9.85, FLOOR_Y, 0.9] as const,
    yawRad: Number(degToRad(112).toFixed(6)),
    scale: [0.85, 0.8, 0.85] as const,
    footprintRadius: 0.55,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-east-1',
    meshKey: 'floorRubblePile' as const,
    side: 'east' as const,
    pos: [9.85, FLOOR_Y, 0.9] as const,
    yawRad: Number(degToRad(-95).toFixed(6)),
    scale: [0.85, 0.8, 0.85] as const,
    footprintRadius: 0.55,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-west-2',
    meshKey: 'floorRubblePile' as const,
    side: 'west' as const,
    pos: [-10.85, FLOOR_Y, -9.8] as const,
    yawRad: Number(degToRad(62).toFixed(6)),
    scale: [1.05, 0.95, 1.05] as const,
    footprintRadius: 0.65,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-east-2',
    meshKey: 'floorRubblePile' as const,
    side: 'east' as const,
    pos: [10.85, FLOOR_Y, -9.8] as const,
    yawRad: Number(degToRad(-58).toFixed(6)),
    scale: [1.05, 0.95, 1.05] as const,
    footprintRadius: 0.65,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-west-3',
    meshKey: 'floorRubblePile' as const,
    side: 'west' as const,
    pos: [-10.5, FLOOR_Y, -16.8] as const,
    yawRad: Number(degToRad(145).toFixed(6)),
    scale: [1.1, 1.0, 1.1] as const,
    footprintRadius: 0.7,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
  Object.freeze({
    id: 'rubble-east-3',
    meshKey: 'floorRubblePile' as const,
    side: 'east' as const,
    pos: [10.5, FLOOR_Y, -16.8] as const,
    yawRad: Number(degToRad(-140).toFixed(6)),
    scale: [1.1, 1.0, 1.1] as const,
    footprintRadius: 0.7,
    collider: 'none' as const,
    cutawayTag: ARCH_CORE_TAG,
  }),
]);

/** Combined table of all secondary props and candelabra checked against central combat zone clearance. */
export const ALL_FLOOR_OBSTACLES: readonly PropPlacement[] = Object.freeze([
  ...CANDELABRA_PLACEMENTS,
  ...BANNER_PLACEMENTS,
  ...PEW_PLACEMENTS,
  ...RUBBLE_PLACEMENTS,
]);
