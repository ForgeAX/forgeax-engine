/**
 * Single spatial authority for the 24m x 18m "Nighttime Light Function Courtyard"
 * (暗夜水庭光影庭院). Right-handed Y-up metric coordinates (1 unit = 1 meter).
 *
 * Orientation convention:
 *   -Z = North (central brick wall & 40m FadeDistance ruler terrace)
 *   +Z = South (6-pillar granite corridor & orthogonal pedestal)
 *   -X = West  (Zone A1 sunken pool & Zone B lantern pavilion)
 *   +X = East  (Zone A3 raised wood deck & Zone C medium gallery)
 *   +Y = Up    (main courtyard paving surface sits at Y = 0.0)
 */

export type Vec3 = readonly [number, number, number];

function vector(x: number, y: number, z: number): Vec3 {
  return [x, y, z];
}

export interface Bounds2D {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export type ZoneId = 'zoneA' | 'zoneB' | 'zoneC' | 'zoneD' | 'zoneE';

// ---------------------------------------------------------------------------
// Courtyard Overall Footprint & Zone D Surround
// ---------------------------------------------------------------------------

export const COURTYARD = Object.freeze({
  width: 24,
  depth: 18,
  bounds: { minX: -12, maxX: 12, minZ: -9, maxZ: 9 } satisfies Bounds2D,
  groundY: 0,
  slabThickness: 0.4,
  horizonGroundY: -0.06,
  horizonHalfExtent: 70,
  northTerraceBounds: { minX: -10, maxX: 10, minZ: -44, maxZ: -9 } satisfies Bounds2D,
  perimeterWallHeight: 1.45,
  southBackdropHeight: 3.85,
  perimeterWallThickness: 0.36,
  northGatewayHalfWidth: 5.0,
} as const);

// ---------------------------------------------------------------------------
// Zone A — Hero Stage (Figure 1 Homage: X in [-9, +9], Z in [-3.8, +3.4])
// ---------------------------------------------------------------------------

export const ZONE_A = Object.freeze({
  pool: {
    /** Inner tiled basin bounds (5.6m x 5.2m, center [-4.8, 0, +0.1]). */
    innerBounds: { minX: -7.6, maxX: -2.0, minZ: -2.5, maxZ: 2.7 } satisfies Bounds2D,
    center: vector(-4.8, 0, 0.1),
    innerWidth: 5.6,
    innerDepth: 5.2,
    floorY: -1.2,
    waterY: -0.12,
    copingWidth: 0.35,
    copingTopY: 0.08,
    outerBounds: { minX: -7.95, maxX: -1.65, minZ: -2.85, maxZ: 3.05 } satisfies Bounds2D,
    stairsBounds: { minX: -3.5, maxX: -2.0, minZ: 1.2, maxZ: 2.7 } satisfies Bounds2D,
    pedestalPos: vector(-4.8, -1.2, 0.1),
    pedestalHeight: 1.38, // reaches Y = +0.18m, cleanly piercing water at Y = -0.12m
    tiltedRingPos: vector(-4.8, 0.08, 0.1),
    tiltedRingMajorRadius: 0.76,
    tiltedRingTubeRadius: 0.055,
    tiltedRingTiltRad: vector(0.56, 0.28, -0.22),
  },
  brickWall: {
    /** Central red brick wall (5.2m x 4.4m x 0.5m) centered behind pool/deck gap. */
    position: vector(0, 0, -3.5),
    width: 5.2,
    height: 4.4,
    thickness: 0.5,
    frontFaceZ: -3.25,
    nicheWidth: 3.8,
    nicheHeight: 3.1,
    nicheDepth: 0.14,
  },
  woodDeck: {
    /** Raised slatted beveled timber deck (5.6m x 4.6m, top at Y = +0.25m). */
    position: vector(4.8, 0, 0.2),
    bounds: { minX: 2.0, maxX: 7.6, minZ: -2.1, maxZ: 2.5 } satisfies Bounds2D,
    width: 5.6,
    depth: 4.6,
    topY: 0.25,
    plankCount: 22,
    /** Hero props positioned around deck perimeter so center stays clear for lighting. */
    props: {
      goldTorusPos: vector(6.5, 0.25, -0.8),
      ceramicVasePos: vector(6.8, 0.25, 1.35),
      obsidianSpherePos: vector(3.1, 0.25, -1.1),
    },
  },
} as const);

// ---------------------------------------------------------------------------
// Zone B — West Lantern Pavilion (X in [-11.5, -5.5], Z in [+4.0, +8.5])
// ---------------------------------------------------------------------------

export const ZONE_B = Object.freeze({
  center: vector(-8.5, 0, 6.25),
  bounds: { minX: -11.5, maxX: -5.5, minZ: 4.0, maxZ: 8.5 } satisfies Bounds2D,
  plinthWidth: 5.8,
  plinthDepth: 4.4,
  plinthTopY: 0.16,
  columnSpanX: 4.4,
  columnSpanZ: 3.4,
  columnHeight: 3.04, // top at Y = 3.20m
  roofBaseY: 3.2,
  roofTopY: 3.9,
  lanternPos: vector(-8.5, 2.15, 6.25),
  sculptures: {
    twistedColumnPos: vector(-6.35, 0.16, 4.9),
    marbleArchPos: vector(-10.55, 0.16, 4.95),
    marbleArchYawRad: 0.68,
    gyroPedestalPos: vector(-6.45, 0.16, 7.35),
    gyroPivotPos: vector(-6.45, 1.48, 7.35),
    gyroOuterRadius: 0.56,
    gyroInnerRadius: 0.39,
    gyroCoreRadius: 0.14,
    rockClusterPositions: [
      vector(-10.55, 0.16, 7.45),
      vector(-8.5, 0, 3.62),
    ] as readonly Vec3[],
    shrubClusterPositions: [
      vector(-10.1, 0.16, 7.75),
      vector(-7.15, 0, 3.65),
    ] as readonly Vec3[],
  },
} as const);

// ---------------------------------------------------------------------------
// Zone C — East Gallery & Medium Showcase (X in [+5.5, +11.5], Z in [+4.0, +8.5])
// ---------------------------------------------------------------------------

export const ZONE_C = Object.freeze({
  center: vector(8.5, 0, 6.25),
  bounds: { minX: 5.5, maxX: 11.5, minZ: 4.0, maxZ: 8.5 } satisfies Bounds2D,
  plinthWidth: 6.0,
  plinthDepth: 4.5,
  plinthTopY: 0.16,
  wallHeight: 3.65,
  eastWindowCenter: vector(11.18, 2.15, 6.25),
  eastWindowSize: [2.4, 1.6] as readonly [number, number],
  curvedWallPos: vector(8.4, 0.16, 4.28),
  domeAlcovePos: vector(8.7, 0.16, 8.05),
  props: {
    frostedScreenPos: vector(7.2, 0.16, 5.45),
    frostedScreenYawRad: -0.22,
    tintedScreenPos: vector(7.2, 0.16, 7.05),
    tintedScreenYawRad: 0.22,
    jadeStandPos: vector(8.7, 0.16, 6.25),
    jadeStandHeight: 0.72,
    jadeBlockPos: vector(8.7, 0.88, 6.25),
    jadeBlockSize: vector(0.38, 1.05, 0.78),
    calibBenchPos: vector(10.0, 0.16, 6.25),
    calibSphereRadius: 0.2,
    calibSpheres: [
      { roughness: 0.1, position: vector(10.0, 0.82, 5.05) },
      { roughness: 0.3, position: vector(10.0, 0.92, 5.65) },
      { roughness: 0.5, position: vector(10.0, 1.02, 6.25) },
      { roughness: 0.7, position: vector(10.0, 0.92, 6.85) },
      { roughness: 0.9, position: vector(10.0, 0.82, 7.45) },
    ] as const,
    crystalPedestalPos: vector(8.7, 0.16, 7.95),
    crystalPos: vector(8.7, 1.38, 7.95),
  },
} as const);

// ---------------------------------------------------------------------------
// Zone D — North FadeDistance Ruler Pillar Array (every 5m to Z = -40m)
// ---------------------------------------------------------------------------

export interface RulerPillarPlacement {
  readonly rowIndex: number;
  readonly z: number;
  readonly x: number;
  readonly tall: boolean;
  readonly scaleY: number;
  readonly position: Vec3;
}

const RULER_ROW_ZS = [-10, -15, -20, -25, -30, -35, -40] as const;
const RULER_COL_SPECS = [
  { x: -6.0, tall: true },
  { x: -2.2, tall: false },
  { x: 2.2, tall: false },
  { x: 6.0, tall: true },
] as const;

export const ZONE_D = Object.freeze({
  rulerRowZs: RULER_ROW_ZS,
  rulerPillarTallHeight: 2.4,
  rulerPillarShortHeight: 1.6,
  rulerPillars: RULER_ROW_ZS.flatMap((z, rowIndex) =>
    RULER_COL_SPECS.map((col): RulerPillarPlacement => ({
      rowIndex,
      z,
      x: col.x,
      tall: col.tall,
      // Subtle progressive height rise with distance so distant 5m rows read clearly from Cam 6.
      scaleY: 1 + rowIndex * 0.08,
      position: vector(col.x, 0, z),
    })),
  ),
} as const);

// ---------------------------------------------------------------------------
// Zone E — South 6-Pillar Corridor & Orthogonal Pedestal (X in [-5, +5], Z in [+6.0, +8.8])
// ---------------------------------------------------------------------------

const CORRIDOR_COLUMN_XS = [-4.8, -3.0, -1.2, 0.6, 2.4, 4.2] as const;

export const ZONE_E = Object.freeze({
  bounds: { minX: -5.2, maxX: 5.3, minZ: 5.9, maxZ: 8.85 } satisfies Bounds2D,
  walkwayCenter: vector(0.05, 0, 7.375),
  walkwayWidth: 10.5,
  walkwayDepth: 2.95,
  walkwayTopY: 0.08,
  columnSpacing: 1.8,
  columnZ: 6.35,
  columnHeight: 3.32, // rests on walkway Y=0.08, meets canopy at Y=3.40
  columnPositions: CORRIDOR_COLUMN_XS.map((x): Vec3 => [x, 0.08, 6.35]),
  canopyCenter: vector(-0.3, 3.4, 7.55),
  canopySize: vector(10.4, 0.36, 2.75),
  planterPositions: CORRIDOR_COLUMN_XS.map((x): Vec3 => [x, 0.08, 6.82]),
  orthogonalPedestal: {
    position: vector(4.75, 0.08, 7.65),
    height: 0.78, // top at Y = 0.86m
    copperTrayPos: vector(4.75, 0.86, 7.65),
    hyperbolicPillarPos: vector(4.75, 0.94, 7.65),
    hyperbolicPillarHeight: 1.4,
  },
} as const);

// ---------------------------------------------------------------------------
// 14 Physical Light Fixture Mounts (non-Light-Function architectural lamp shells)
// Note: L_D1 is the global sky/moon DirectionalLight and has no physical shell.
// ---------------------------------------------------------------------------

export type FixtureKind = 'spot' | 'point' | 'rect';

export type FixtureId =
  | 'L_A1'
  | 'L_A2'
  | 'L_A3'
  | 'L_B1'
  | 'L_C1'
  | 'L_C2'
  | 'L_C3'
  | 'L_E1'
  | 'L_E2'
  | 'L_E3'
  | 'L_E4'
  | 'L_E5'
  | 'L_E6'
  | 'L_E7';

export interface FixtureMount {
  readonly id: FixtureId;
  readonly zone: ZoneId;
  readonly kind: FixtureKind;
  readonly position: Vec3;
  readonly target: Vec3;
  readonly label: string;
}

export const FIXTURE_MOUNTS: readonly FixtureMount[] = Object.freeze([
  {
    id: 'L_A1',
    zone: 'zoneA',
    kind: 'spot',
    position: [-4.8, 4.1, 1.15],
    target: [-4.8, -0.12, 0.1],
    label: 'Pool Spot',
  },
  {
    id: 'L_A2',
    zone: 'zoneA',
    kind: 'spot',
    position: [0.0, 5.15, 0.4],
    target: [0.0, 2.55, -3.25],
    label: 'Brick Wall Spot',
  },
  {
    id: 'L_A3',
    zone: 'zoneA',
    kind: 'spot',
    position: [4.8, 4.1, 1.65],
    target: [4.45, 0.25, 0.25],
    label: 'Wood Deck Spot',
  },
  {
    id: 'L_B1',
    zone: 'zoneB',
    kind: 'point',
    position: [-8.5, 2.15, 6.25],
    target: [-8.5, 1.0, 6.25],
    label: 'Pavilion Lantern',
  },
  {
    id: 'L_C1',
    zone: 'zoneC',
    kind: 'rect',
    position: [11.12, 2.15, 6.25],
    target: [8.7, 1.35, 6.25],
    label: 'East Window Rect',
  },
  {
    id: 'L_C2',
    zone: 'zoneC',
    kind: 'spot',
    position: [8.4, 3.2, 6.0],
    target: [8.4, 1.65, 4.28],
    label: 'Gallery Wall Spot',
  },
  {
    id: 'L_C3',
    zone: 'zoneC',
    kind: 'point',
    position: [8.7, 2.45, 7.65],
    target: [8.7, 1.38, 7.95],
    label: 'Alcove Crystal Point',
  },
  ...CORRIDOR_COLUMN_XS.map(
    (x, index): FixtureMount => ({
      id: `L_E${index + 1}` as FixtureId,
      zone: 'zoneE',
      kind: 'spot',
      position: [x, 2.48, 6.56],
      target: [x, 0.08, 7.0],
      label: `Corridor Sconce ${index + 1}`,
    }),
  ),
  {
    id: 'L_E7',
    zone: 'zoneE',
    kind: 'spot',
    position: [4.75, 3.18, 7.3],
    target: [4.75, 1.45, 7.65],
    label: 'Orthogonal Pedestal Spot',
  },
]);

// ---------------------------------------------------------------------------
// 6 Guided Camera Presets (Design Doc Section 6.1)
// ---------------------------------------------------------------------------

export type CameraPresetId = 'cam1' | 'cam2' | 'cam3' | 'cam4' | 'cam5' | 'cam6';

export interface CameraPreset {
  readonly id: CameraPresetId;
  readonly index: 1 | 2 | 3 | 4 | 5 | 6;
  readonly shortcut: '1' | '2' | '3' | '4' | '5' | '6';
  readonly titleZh: string;
  readonly titleEn: string;
  readonly zone: ZoneId;
  readonly position: Vec3;
  readonly target: Vec3;
  readonly fovDeg: number;
}

export const CAMERA_PRESETS: readonly CameraPreset[] = Object.freeze([
  {
    id: 'cam1',
    index: 1,
    shortcut: '1',
    titleZh: '图 1 经典水庭主视角',
    titleEn: 'Hero Courtyard',
    zone: 'zoneA',
    position: [0.75, 6.55, 7.95],
    target: [0.55, 0.65, -0.95],
    fovDeg: 58,
  },
  {
    id: 'cam2',
    index: 2,
    shortcut: '2',
    titleZh: '泳池与砖墙近景',
    titleEn: 'Pool & Brick Detail',
    zone: 'zoneA',
    position: [-4.5, 2.15, 3.9],
    target: [-2.2, 0.7, -2.0],
    fovDeg: 48,
  },
  {
    id: 'cam3',
    index: 3,
    shortcut: '3',
    titleZh: '360° 雕花灯笼亭',
    titleEn: 'West Lantern Pavilion',
    zone: 'zoneB',
    position: [-4.05, 1.95, 5.05],
    target: [-8.5, 1.38, 6.25],
    fovDeg: 56,
  },
  {
    id: 'cam4',
    index: 4,
    shortcut: '4',
    titleZh: '百叶窗与介质展廊',
    titleEn: 'East Medium Gallery',
    zone: 'zoneC',
    position: [3.25, 2.05, 5.45],
    target: [8.85, 1.35, 6.4],
    fovDeg: 54,
  },
  {
    id: 'cam5',
    index: 5,
    shortcut: '5',
    titleZh: '长廊与正交展台',
    titleEn: 'South Corridor',
    zone: 'zoneE',
    position: [-3.35, 2.0, 7.75],
    target: [4.65, 1.25, 7.65],
    fovDeg: 50,
  },
  {
    id: 'cam6',
    index: 6,
    shortcut: '6',
    titleZh: '全景庭院与 40m 标尺柱阵',
    titleEn: 'Overview & 40m Ruler',
    zone: 'zoneD',
    position: [-15.8, 18.2, 19.8],
    target: [0.2, 0.4, -4.5],
    fovDeg: 54,
  },
]);

export const DEFAULT_CAMERA_ID: CameraPresetId = 'cam1';

/**
 * Default fade distance in meters for local courtyard light functions (matches
 * `LightFunction.fadeDistance` default 1000m / UE `ULightComponent::LightFunctionFadeDistance`
 * 100000 cm), keeping local fixtures sharp at any overview distance while `D1` moonlight retains
 * an explicit 32m fade distance for the `cam6` 40m Distance Fade Ruler demonstration.
 */
export const LOCAL_LIGHT_FUNCTION_FADE_DISTANCE = 1000;

export function getCameraPreset(id: CameraPresetId): CameraPreset {
  const found = CAMERA_PRESETS.find((preset) => preset.id === id);
  if (found === undefined) {
    throw new Error(`Unknown camera preset: ${id}`);
  }
  return found;
}
