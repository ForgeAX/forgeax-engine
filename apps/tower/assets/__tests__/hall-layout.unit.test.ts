import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';
import { ANTIALIAS_MSAA } from '@forgeax/engine/render';
import { RenderQueue, type AssetGuid as AssetGuidType } from '@forgeax/engine/types';
import { describe, expect, it } from 'vitest';
import {
  GOD_RAY_BASE_VALUES,
  GOD_RAY_SHAFT_PLACEMENTS,
  buildWindowGodRayCardMesh,
  buildWindowGodRayMaterial,
  buildWindowGodRayTexture,
} from '../lighting/atmosphere.pack.ts';
import { PRIMARY_ROSE_WINDOW_SPOT_CONFIG } from '../lighting/light-function.pack.ts';
import { buildSanctuaryScene } from '../scene.pack.ts';
import { SANCTUARY_SCENE_KEYS } from '../viewer/viewer.pack.ts';
import { SHALLOW_WATER_PLANAR_REFLECTION_CONFIG } from '../water/shallow-water.pack.ts';
import {
  DEFAULT_SANCTUARY_POST_FX_CONFIG,
  GOTHIC_COLOR_LUT_SIZE,
  buildGothicColorLutTexture,
  evaluateGothicColorLut,
  tonemapModeFromValue,
  tonemapValueFromMode,
} from '../lighting/post-process.pack.ts';
import {
  ARCH_CORE_TAG,
  ATMOSPHERE_GUIDS,
  CUTAWAY_EAST_UPPER_TAG,
  CUTAWAY_ROOF_TAG,
  FULL_MOON_MATERIAL_GUID,
  LIGHT_FUNCTION_GUIDS,
  MATERIAL_GUIDS,
  MATERIAL_SLOTS,
  MESH_GUIDS,
  PACKAGE_IDS,
  PLANAR_CAPTURE_CULL_MASK,
  PLANAR_DECOR_LAYER_BIT,
  PLUGIN_GUIDS,
  POST_PROCESS_GUIDS,
  SAMPLER_GUIDS,
  SCENE_GUIDS,
  SHADER_MODULES,
  SKY_GUIDS,
  TEXTURE_GUIDS,
  UI_GUIDS,
  WATER_CAPTURE_CULL_MASK,
  WATER_GUIDS,
  WATER_LAYER_BIT,
  guidText,
} from '../shared/asset-refs.ts';
import {
  DEFAULT_LOOKDEV_STATE,
  FLOOR_BALANCE_PRESETS,
  LOOKDEV_NUMERIC_BOUNDS,
  clampLookdevPatch,
  detectFloorBalancePreset,
  mergeLookdevState,
  parseLookdevJson,
  serializeLookdevJson,
} from '../shared/lookdev-contract.ts';
import {
  BOSS_ENCOUNTER_HOOKS,
  createWaterRippleHooks,
  isInsideArenaCombatBounds,
} from '../shared/boss-hooks.ts';
import {
  CAMERA_BY_ID,
  DEFAULT_CAMERA_ID,
  REFERENCE_CAMERAS,
  findCameraByQuery,
  parseViewerQuery,
} from '../shared/cameras.ts';
import {
  CLOCKWORK_CAPTURE_TIMESTAMPS,
  CLOCKWORK_CENTER,
  CLOCKWORK_DIMENSIONS,
  CLOCKWORK_GEARS,
  CLOCKWORK_MIN_CLEARANCE_M,
  CLOCKWORK_ROSE_WINDOW_Z,
  CLOCKWORK_Z_LAYERS,
  DEMO_CYCLE_SECONDS,
  solveClockworkState,
} from '../shared/clockwork-contract.ts';
import {
  ALL_FLOOR_OBSTACLES,
  ALTAR_DAIS,
  BANNER_PLACEMENTS,
  BAY_COUNT,
  BAY_LAYOUTS,
  BAY_SPAN_Z,
  BOSS_CHAIR_PLACEMENT,
  CANDELABRA_PLACEMENTS,
  CANDLE_LIGHT_GROUPS,
  CLOCKWORK_LAYOUT,
  COLONNADE_Z_END,
  COLONNADE_Z_START,
  COLUMN_AXIS_X,
  COLUMN_PLACEMENTS,
  COLUMN_STATIONS_Z,
  COMBAT_ZONE,
  ENTRANCE_PORTAL,
  FLOOR_Y,
  HALL_LENGTH,
  HALL_VAULT_HEIGHT,
  HALL_WIDTH,
  LANCET_WINDOW_PLACEMENTS,
  MOON_LIGHT_OUTGOING_DIR,
  MOON_LIGHT_TOWARD_DIR,
  MOON_VISUAL_TOWARD_DIR,
  PEW_PLACEMENTS,
  PILASTER_PLACEMENTS,
  ROSE_WINDOW_LAYOUT,
  RUBBLE_PLACEMENTS,
  SHALLOW_WATER_LAYOUT,
  SHALLOW_WATER_Y,
  isInsideAltarCutout,
  isPointInShallowWater,
  mulberry32,
  overlapsCombatZone,
} from '../shared/hall-layout.ts';
import {
  ROSE_DEFAULT_SATURATION,
  ROSE_GLASS_PALETTE,
  ROSE_KALEIDOSCOPE_PALETTE,
  ROSE_PETALS,
  ROSE_PETAL_COUNT,
  ROSE_RADIUS_M,
  ROSE_RINGS_M,
  ROSE_RINGS_NORM,
  ROSE_SHATTERED_GAPS,
  ROSE_SHATTERED_TRANSMITTANCE,
  ROSE_SPOKE_ANGLES_DEG,
  ROSE_STONE_TRANSMITTANCE,
  ROSE_TEST_SATURATION,
  sampleRoseWindowPattern,
} from '../shared/rose-window-pattern.ts';

const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function dist3D(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

describe('sanctuary hall spatial constants and longitudinal symmetry', () => {
  it('freezes exact 40 x 24 x 22 m dimensions, 6 bays, revised 07 altar dais, and Boss chair', () => {
    expect(HALL_LENGTH).toBe(40.0);
    expect(HALL_WIDTH).toBe(24.0);
    expect(HALL_VAULT_HEIGHT).toBe(22.0);
    expect(FLOOR_Y).toBe(0.0);
    expect(SHALLOW_WATER_Y).toBe(0.02);

    expect(BAY_COUNT).toBe(6);
    expect(BAY_SPAN_Z).toBe(5.2);
    expect(COLONNADE_Z_START).toBe(16.4);
    expect(COLONNADE_Z_END).toBe(-14.8);
    expect(COLUMN_STATIONS_Z).toHaveLength(7);
    expect(BAY_LAYOUTS).toHaveLength(6);

    // Revised 07_altar_dais geometry invariants (strictly no deprecated offset or side stairs)
    expect(ALTAR_DAIS.width).toBe(14.4);
    expect(ALTAR_DAIS.depth).toBe(6.2);
    expect(ALTAR_DAIS.height).toBe(1.05);
    expect(ALTAR_DAIS.minZ).toBe(-17.6);
    expect(ALTAR_DAIS.maxZ).toBe(-11.4);
    expect(ALTAR_DAIS.stair.width).toBe(8.6);
    expect(ALTAR_DAIS.stair.stepCount).toBe(5);
    expect(ALTAR_DAIS.stair.stepCount * ALTAR_DAIS.stair.stepRise).toBeCloseTo(
      ALTAR_DAIS.height,
      6,
    );
    expect(ALTAR_DAIS.stair.hasSideStairs).toBe(false);
    expect(ALTAR_DAIS.stair.isOffsetStair).toBe(false);

    // Boss chair strictly on center axis atop altar dais facing +Z
    expect(BOSS_CHAIR_PLACEMENT.pos).toEqual([0, 1.05, -15.0]);
    expect(BOSS_CHAIR_PLACEMENT.yawRad).toBe(0);

    // Rose window & clockwork centers
    expect(ROSE_WINDOW_LAYOUT.center).toEqual([0, 12.6, -19.25]);
    expect(ROSE_WINDOW_LAYOUT.radius).toBe(8.0);
    expect(CLOCKWORK_LAYOUT.center).toEqual([0, 12.6, -18.3]);
  });

  it('maintains strict +/-X longitudinal symmetry across architecture, candle lights, and focal landmarks', () => {
    // Focal landmarks lie exactly on X = 0
    expect(ENTRANCE_PORTAL.center[0]).toBe(0);
    expect(ENTRANCE_PORTAL.leftHingePos[0]).toBe(-ENTRANCE_PORTAL.rightHingePos[0]);
    expect(ALTAR_DAIS.center[0]).toBe(0);
    expect(ALTAR_DAIS.minX).toBe(-ALTAR_DAIS.maxX);
    expect(ALTAR_DAIS.stair.minX).toBe(-ALTAR_DAIS.stair.maxX);
    expect(BOSS_CHAIR_PLACEMENT.pos[0]).toBe(0);
    expect(CLOCKWORK_LAYOUT.center[0]).toBe(0);
    expect(ROSE_WINDOW_LAYOUT.center[0]).toBe(0);

    // Columns, pilasters, lancet windows, candelabra, candle lights, banners pair symmetrically across X = 0
    const checkSymmetricPairs = (
      items: readonly { readonly side: string; readonly pos: readonly [number, number, number] }[],
    ) => {
      const west = items.filter((i) => i.side === 'west');
      const east = items.filter((i) => i.side === 'east');
      expect(west.length).toBeGreaterThan(0);
      expect(west.length).toBe(east.length);
      for (let i = 0; i < west.length; i++) {
        expect(west[i]!.pos[0]).toBeCloseTo(-east[i]!.pos[0], 5);
        expect(west[i]!.pos[1]).toBeCloseTo(east[i]!.pos[1], 5);
        expect(west[i]!.pos[2]).toBeCloseTo(east[i]!.pos[2], 5);
      }
    };

    checkSymmetricPairs(COLUMN_PLACEMENTS);
    checkSymmetricPairs(PILASTER_PLACEMENTS);
    checkSymmetricPairs(LANCET_WINDOW_PLACEMENTS);
    checkSymmetricPairs(CANDELABRA_PLACEMENTS);
    checkSymmetricPairs(CANDLE_LIGHT_GROUPS);
    checkSymmetricPairs(BANNER_PLACEMENTS);
    checkSymmetricPairs(PEW_PLACEMENTS);
    checkSymmetricPairs(RUBBLE_PLACEMENTS);

    // 8–10 grouped warm non-shadow candle point lights
    expect(CANDLE_LIGHT_GROUPS.length).toBeGreaterThanOrEqual(8);
    expect(CANDLE_LIGHT_GROUPS.length).toBeLessThanOrEqual(10);
    for (const light of CANDLE_LIGHT_GROUPS) {
      expect(light.castShadow).toBe(false);
    }

    // Deterministic PRNG sanity check
    const r1 = mulberry32(4242);
    const r2 = mulberry32(4242);
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
  });

  it('enables lancet light functions only in east bays 1, 3, and 5', () => {
    for (const side of ['east', 'west'] as const) {
      const lancets = LANCET_WINDOW_PLACEMENTS.filter((w) => w.side === side);
      expect(lancets.map((w) => w.bayIndex)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(lancets.map((w) => w.hasLightFunctionSpot)).toEqual(
        side === 'east'
          ? [false, true, false, true, false, true]
          : [false, false, false, false, false, false],
      );
    }
  });

  it('locks both unit moon directions to the upper-right sky and sends light down and west', () => {
    for (const [toward, raw] of [
      [MOON_VISUAL_TOWARD_DIR, [0.135, 0.320, -0.938]],
      [MOON_LIGHT_TOWARD_DIR, [0.240, 0.460, -0.855]],
    ] as const) {
      expect(Math.hypot(...toward)).toBeCloseTo(1, 12);
      const length = Math.hypot(...raw);
      toward.forEach((value, axis) => expect(value).toBeCloseTo(raw[axis]! / length, 12));
      expect(toward[0]).toBeGreaterThan(0);
      expect(toward[1]).toBeGreaterThan(0);
      expect(toward[2]).toBeLessThan(0);
    }

    expect(Math.hypot(...MOON_LIGHT_OUTGOING_DIR)).toBeCloseTo(1, 12);
    expect(MOON_LIGHT_OUTGOING_DIR).toEqual(MOON_LIGHT_TOWARD_DIR.map((v) => -v));
  });

  it('guarantees zero obstacles inside central combat zone |x| <= 7.6, z in [-11.0, +17.8]', () => {
    expect(COMBAT_ZONE).toEqual({
      minX: -7.6,
      maxX: 7.6,
      minZ: -11.0,
      maxZ: 17.8,
      floorY: 0.0,
    });

    // Every candelabra, banner, broken pew, and floor rubble pile stays strictly outside combat zone
    expect(ALL_FLOOR_OBSTACLES.length).toBeGreaterThan(30);
    for (const item of ALL_FLOOR_OBSTACLES) {
      expect(MESH_GUIDS[item.meshKey]).toBeDefined();
      expect(
        overlapsCombatZone(item.pos[0], item.pos[2], item.footprintRadius),
        `obstacle ${item.id} at (${item.pos[0]}, ${item.pos[2]}) r=${item.footprintRadius} intrudes into combat zone`,
      ).toBe(false);
    }

    // Colonnade column axes stay outside |x| > 7.6
    for (const col of COLUMN_PLACEMENTS) {
      expect(Math.abs(col.pos[0])).toBe(COLUMN_AXIS_X);
      expect(Math.abs(col.pos[0])).toBeGreaterThan(COMBAT_ZONE.maxX);
    }

    // Altar dais and entrance portal stay strictly outside combat Z span
    expect(ALTAR_DAIS.maxZ).toBeLessThan(COMBAT_ZONE.minZ);
    expect(ENTRANCE_PORTAL.minZ).toBeGreaterThan(COMBAT_ZONE.maxZ);

    // Boss encounter combat bounds match COMBAT_ZONE
    expect(BOSS_ENCOUNTER_HOOKS.arenaCombatBounds).toEqual(COMBAT_ZONE);
    expect(isInsideArenaCombatBounds(0, 0)).toBe(true);
    expect(isInsideArenaCombatBounds(0, -15.0)).toBe(false);
    expect(isInsideArenaCombatBounds(9.5, 0)).toBe(false);
  });
});

describe('clockwork-to-rose-window clearance and deterministic kinematics', () => {
  it('locks the slender bronze frame, twin scale rims, inner ring, and hub radii in meters', () => {
    expect(CLOCKWORK_DIMENSIONS).toMatchObject({
      outerFrameRadius: 6.8,
      outerFrameInnerRadius: 6.62,
      scaleRingOuterRadius: 6.56,
      scaleRingInnerRadius: 5.96,
      innerRingTubeWidth: 0.11,
      centralHubRadius: 0.48,
    });
  });

  it('enforces >= 0.55 m Z clearance from the rose window and zero axial self-overlap', () => {
    expect(CLOCKWORK_MIN_CLEARANCE_M).toBe(0.55);
    expect(CLOCKWORK_ROSE_WINDOW_Z).toBe(-19.25);
    expect(ROSE_WINDOW_LAYOUT.traceryFrontZ).toBe(-19.10);
    const layers = [
      CLOCKWORK_Z_LAYERS.frame,
      CLOCKWORK_Z_LAYERS.gears,
      CLOCKWORK_Z_LAYERS.innerRing,
      CLOCKWORK_Z_LAYERS.hourHand,
      CLOCKWORK_Z_LAYERS.minuteHand,
    ];

    for (const layer of layers) {
      expect(layer.zMin).toBeGreaterThanOrEqual(CLOCKWORK_LAYOUT.zMin);
      expect(layer.zMax).toBeLessThanOrEqual(CLOCKWORK_LAYOUT.zMax);
      // Clear of rose window glass plane (-19.25) AND stone tracery front (-19.10) by >= 0.55 m
      expect(layer.zMin - CLOCKWORK_ROSE_WINDOW_Z).toBeGreaterThanOrEqual(
        CLOCKWORK_MIN_CLEARANCE_M,
      );
      expect(layer.zMin).toBeGreaterThanOrEqual(
        ROSE_WINDOW_LAYOUT.traceryFrontZ + CLOCKWORK_MIN_CLEARANCE_M,
      );
    }

    // Strictly monotonically ordered from rear (frame) to front (minuteHand) with positive gaps
    for (let i = 0; i < layers.length - 1; i++) {
      expect(layers[i + 1]!.zMin).toBeGreaterThan(layers[i]!.zMax);
    }
  });

  it('defines 4 interlocking gears (36T/24T/16T/20T) with exact pitch tangency and deterministic solveClockworkState', () => {
    expect(CLOCKWORK_GEARS).toHaveLength(4);
    expect(CLOCKWORK_GEARS.map((g) => g.teeth)).toEqual([36, 24, 16, 20]);

    for (const gear of CLOCKWORK_GEARS) {
      expect(MESH_GUIDS[gear.meshKey]).toBeDefined();
      // Keep every gear strictly inside the numeral scale ring inner radius
      const radialOuter = Math.hypot(gear.localOffsetXY[0], gear.localOffsetXY[1]) + gear.outerRadiusM;
      expect(radialOuter).toBeLessThan(CLOCKWORK_DIMENSIONS.scaleRingInnerRadius);

      if (gear.meshesWithIndex !== null) {
        const mate = CLOCKWORK_GEARS[gear.meshesWithIndex]!;
        const centerDist = Math.hypot(
          gear.localOffsetXY[0] - mate.localOffsetXY[0],
          gear.localOffsetXY[1] - mate.localOffsetXY[1],
        );
        expect(centerDist).toBeCloseTo(gear.pitchRadiusM + mate.pitchRadiusM, 3);
        expect(gear.directionSign).toBe(-mate.directionSign);
      }
    }

    expect(DEMO_CYCLE_SECONDS).toBe(120);
    expect(CLOCKWORK_CAPTURE_TIMESTAMPS).toEqual([0, 35, 75]);

    const s0 = solveClockworkState(0);
    const s35 = solveClockworkState(35);
    const s75 = solveClockworkState(75);
    const s120 = solveClockworkState(120);

    // Determinism
    expect(solveClockworkState(35)).toEqual(s35);
    // Minute hand completes exactly 1 clockwise revolution (-2*pi) over 120s
    expect(s120.minuteAngleRad - s0.minuteAngleRad).toBeCloseTo(-2 * Math.PI, 6);
    // Hour hand completes 1/12 revolution over 120s
    expect(s120.hourAngleRad - s0.hourAngleRad).toBeCloseTo(-2 * Math.PI / 12, 6);
    // All 3 canonical timestamps yield clearly distinct minute-hand & gear poses
    expect(Math.abs(s35.minuteAngleRad - s0.minuteAngleRad)).toBeGreaterThan(1.5);
    expect(Math.abs(s75.minuteAngleRad - s35.minuteAngleRad)).toBeGreaterThan(1.5);
    // Gear angular velocity ratio check (36T vs 24T = -1.5x)
    const d0 = s35.gearAnglesRad[0] - s0.gearAnglesRad[0];
    const d1 = s35.gearAnglesRad[1] - s0.gearAnglesRad[1];
    expect(d1 / d0).toBeCloseTo(-36 / 24, 6);
    expect(CLOCKWORK_CENTER).toEqual([0, 12.6, -18.3]);
  });
});

describe('12-petal rose window pattern SSOT', () => {
  function sampleAtPolar(radius: number, angleDeg: number, saturation?: number) {
    const rad = (angleDeg * Math.PI) / 180;
    return sampleRoseWindowPattern(radius * Math.cos(rad), radius * Math.sin(rad), saturation);
  }

  it('keeps only the hub, slender spokes, and outer rim opaque', () => {
    expect(ROSE_RINGS_NORM).toMatchObject({
      hubOuter: 0.145,
      innerRingOuter: 0.42,
      midRingOuter: 0.76,
      hasMidStoneRing: false,
      outerRingOuter: 0.93,
      stoneRimOuter: 1.0,
      spokeHalfWidth: 0.008,
      ringHalfWidth: 0.0085,
      leadHalfWidth: 0.0032,
    });
    expect(ROSE_RINGS_M.innerRingOuter).toBe(3.36);
    expect(ROSE_RINGS_M.midRingOuter).toBe(6.08);

    // Between spokes the old ring boundaries are intact glass; inside a gap they stay open.
    expect(sampleAtPolar(ROSE_RINGS_NORM.hubOuter, 130).region).toBe('stone');
    for (const radius of [ROSE_RINGS_NORM.innerRingOuter, ROSE_RINGS_NORM.midRingOuter]) {
      expect(sampleAtPolar(radius, 130).region).toBe('glass');
      expect(sampleAtPolar(radius, 345).region).toBe('shattered');
    }
    for (const angle of ROSE_SPOKE_ANGLES_DEG) {
      expect(sampleAtPolar(0.65, angle).region).toBe('stone');
      expect(sampleAtPolar(0.65, angle + 1.5).region).not.toBe('stone');
    }
  });

  it('locks the cool glass, accent glass, and unfiltered moonlight colors in linear RGB', () => {
    expect(ROSE_KALEIDOSCOPE_PALETTE).toEqual({
      iceBlue: [0.46, 0.70, 0.96],
      cobalt: [0.08, 0.20, 0.62],
      indigoViolet: [0.22, 0.13, 0.52],
      smokedTeal: [0.10, 0.34, 0.32],
      crimson: [0.50, 0.055, 0.09],
      antiqueGold: [0.76, 0.48, 0.16],
      shatteredMoonlight: [0.88, 0.94, 1.0],
    });
    expect(ROSE_SHATTERED_TRANSMITTANCE).toEqual(ROSE_KALEIDOSCOPE_PALETTE.shatteredMoonlight);
  });

  it('defines 12 contiguous 30-degree petals, shattered cold-white gaps, and saturation scaling', () => {
    expect(ROSE_PETAL_COUNT).toBe(12);
    expect(ROSE_PETALS).toHaveLength(ROSE_PETAL_COUNT);
    expect(ROSE_SPOKE_ANGLES_DEG).toHaveLength(ROSE_PETAL_COUNT);
    expect(ROSE_DEFAULT_SATURATION).toBe(0.72);
    expect(ROSE_TEST_SATURATION).toBe(1.0);
    expect(ROSE_SHATTERED_GAPS.map((g) => [g.startAngleDeg, g.endAngleDeg])).toEqual([
      [320, 15],
      [230, 255],
    ]);

    for (let i = 0; i < ROSE_PETAL_COUNT; i++) {
      const p = ROSE_PETALS[i]!;
      expect(p.startAngleDeg).toBe(i * 30);
      expect(p.endAngleDeg).toBe((i + 1) * 30);
      expect(ROSE_GLASS_PALETTE[p.innerColor]).toBeDefined();
      expect(ROSE_GLASS_PALETTE[p.midColor]).toBeDefined();
      expect(ROSE_GLASS_PALETTE[p.outerColor]).toBeDefined();
    }

    // Outer stone rim blocks light completely
    expect(sampleAtPolar(0.97, 130).region).toBe('stone');
    expect(sampleAtPolar(0.97, 130).linearRgb).toEqual(ROSE_STONE_TRANSMITTANCE);

    // Radial stone spoke at 90 deg (top) blocks light
    expect(sampleRoseWindowPattern(0, 0.55).region).toBe('stone');

    // Check both sides of the wrapped primary gap and the lower secondary gap.
    for (const angle of [345, 5, 245]) {
      const gapSample = sampleAtPolar(0.65, angle);
      expect(gapSample.region).toBe('shattered');
      expect(gapSample.linearRgb).toEqual(ROSE_SHATTERED_TRANSMITTANCE);
    }

    // Mid-petal lead came at 135 deg (120 + 15 deg) attenuates transmittance
    expect(sampleAtPolar(0.65, 135).region).toBe('lead');

    // Intact stained glass petal on left side (130 deg, radius 0.65) shifts chroma with saturation
    const coldSample = sampleAtPolar(0.65, 130, ROSE_DEFAULT_SATURATION);
    const fullSample = sampleAtPolar(0.65, 130, ROSE_TEST_SATURATION);
    expect(coldSample.region).toBe('glass');
    expect(fullSample.region).toBe('glass');
    const spreadCold = Math.max(...coldSample.linearRgb) - Math.min(...coldSample.linearRgb);
    const spreadFull = Math.max(...fullSample.linearRgb) - Math.min(...fullSample.linearRgb);
    expect(spreadFull).toBeGreaterThan(spreadCold);
  });
});

describe('2 cm shallow water exclusion of dry altar dais and ripple hooks', () => {
  it('strictly excludes the entire altar dais & stair footprint from shallow water', () => {
    expect(SHALLOW_WATER_LAYOUT.surfaceY).toBe(0.02);
    expect(SHALLOW_WATER_LAYOUT.altarCutout.maxZ).toBe(-11.35);
    expect(SHALLOW_WATER_LAYOUT.altarCutout.minX).toBe(-7.25);
    expect(SHALLOW_WATER_LAYOUT.altarCutout.maxX).toBe(7.25);

    // Sample dense grid across the entire altar dais + central stair footprint
    for (let x = ALTAR_DAIS.minX; x <= ALTAR_DAIS.maxX; x += 0.6) {
      for (let z = ALTAR_DAIS.minZ; z <= ALTAR_DAIS.maxZ; z += 0.5) {
        expect(isInsideAltarCutout(x, z)).toBe(true);
        expect(isPointInShallowWater(x, z)).toBe(false);
      }
    }

    // Central combat zone IS covered by 2 cm shallow water
    expect(isPointInShallowWater(0, 0)).toBe(true);
    expect(isPointInShallowWater(-6.5, 10.0)).toBe(true);
    expect(isPointInShallowWater(6.5, -10.5)).toBe(true);

    // WaterRippleHooks accepts steps in shallow water and rejects steps on the dry altar dais
    const ripples = createWaterRippleHooks({ maxSlots: 4, lifetimeSec: 2.0 });
    ripples.setSimTime(1.0);
    expect(ripples.triggerStepRipple([0, -15.0])).toBe(false);
    expect(ripples.triggerStepRipple([0, -11.4])).toBe(false);
    expect(ripples.triggerStepRipple([0, 2.0], 0.7, 0.4)).toBe(true);
    expect(ripples.drainActiveRipples(1.5)).toHaveLength(1);
    expect(ripples.drainActiveRipples(4.0)).toHaveLength(0);
  });
});

describe('8 canonical verification cameras and URL query parsing', () => {
  it('defines exact 8 cameras with unique hotkeys 1-8, exact cutaway flags, and query parsing', () => {
    expect(REFERENCE_CAMERAS).toHaveLength(8);
    expect(DEFAULT_CAMERA_ID).toBe('master');

    const ids = new Set<string>();
    const hotkeys = new Set<number>();
    for (const cam of REFERENCE_CAMERAS) {
      expect(ids.has(cam.id)).toBe(false);
      ids.add(cam.id);
      expect(hotkeys.has(cam.hotkey)).toBe(false);
      hotkeys.add(cam.hotkey);
      expect(CAMERA_BY_ID[cam.id]).toBe(cam);
      expect(dist3D(cam.pos, cam.target)).toBeGreaterThan(5);
      expect(cam.fovDeg).toBeGreaterThanOrEqual(25);
      expect(cam.fovDeg).toBeLessThanOrEqual(75);
    }

    expect([...hotkeys].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // Cutaway state per view (single-scene consistency)
    expect(CAMERA_BY_ID.master.cutaway).toEqual({ hideRoof: false, hideEastUpper: false });
    expect(CAMERA_BY_ID.overhead.cutaway).toEqual({ hideRoof: true, hideEastUpper: false });
    expect(CAMERA_BY_ID.player.cutaway).toEqual({ hideRoof: false, hideEastUpper: false });
    expect(CAMERA_BY_ID.cutaway.cutaway).toEqual({ hideRoof: true, hideEastUpper: true });
    expect(CAMERA_BY_ID['glass-closeup'].cutaway).toEqual({
      hideRoof: false,
      hideEastUpper: false,
    });
    expect(CAMERA_BY_ID['rgb-projection'].cutaway).toEqual({
      hideRoof: false,
      hideEastUpper: false,
    });
    expect(CAMERA_BY_ID['clockwork-shadow'].cutaway).toEqual({
      hideRoof: false,
      hideEastUpper: false,
    });
    expect(CAMERA_BY_ID['water-reflection'].cutaway).toEqual({
      hideRoof: false,
      hideEastUpper: false,
    });

    // Query lookups
    expect(findCameraByQuery('1')?.id).toBe('master');
    expect(findCameraByQuery('water')?.id).toBe('water-reflection');
    expect(findCameraByQuery('clockwork-shadow')?.hotkey).toBe(7);

    // Default startup query produces pure 01_master with HUD hidden
    const defaults = parseViewerQuery('');
    expect(defaults).toMatchObject({
      view: 'master',
      lf: true,
      lfPip: false,
      lfSat: 0.72,
      clock: 'play',
      clockTime: undefined,
      water: true,
      planar: true,
      fog: true,
      hud: false,
      cutawayRoof: undefined,
      cutawayEastUpper: undefined,
    });

    // Explicit clockTime without clock=play auto-pauses for deterministic capture
    const captureQ = parseViewerQuery(
      '?view=clockwork-shadow&clockTime=35&lfPip=on&lfSat=1.0&planar=off&hud=on',
    );
    expect(captureQ.view).toBe('clockwork-shadow');
    expect(captureQ.clockTime).toBe(35);
    expect(captureQ.clock).toBe('pause');
    expect(captureQ.lfPip).toBe(true);
    expect(captureQ.lfSat).toBe(1.0);
    expect(captureQ.planar).toBe(false);
    expect(captureQ.hud).toBe(true);
  });
});

describe('frozen asset GUID contracts, layer masks, and forge.json alignment', () => {
  it('resolves the V2 glass mesh, material, shader, generator, and five texture channels', () => {
    expect(MATERIAL_SLOTS.roseKaleidoscopeGlass).toBe('rose-kaleidoscope-glass');
    expect(SHADER_MODULES.roseKaleidoscope).toBe('clocktower::rose_kaleidoscope');
    expect(MESH_GUIDS.roseWindowGlassKaleidoscope).toEqual(
      AssetGuid.derive(PACKAGE_IDS.meshFocal, 'mesh/rose-window-glass-kaleidoscope'),
    );
    expect(MATERIAL_GUIDS.roseKaleidoscopeGlass).toEqual(
      AssetGuid.derive(PACKAGE_IDS.materials, 'material/rose-kaleidoscope-glass'),
    );
    const channel = (name: string) =>
      AssetGuid.derive(PACKAGE_IDS.materials, `gpu-texture/rose-kaleidoscope/${name}`);
    expect(TEXTURE_GUIDS.roseKaleidoscope).toEqual({
      generator: AssetGuid.derive(PACKAGE_IDS.materials, 'generator/rose-kaleidoscope'),
      albedo: channel('albedo'),
      normal: channel('normal'),
      metallicRoughness: channel('metallic-roughness'),
      occlusion: channel('occlusion'),
      emissive: channel('emissive'),
    });
  });

  it('produces valid, globally unique GUIDs across all contract tables with zero collisions', () => {
    const allEntries: [string, AssetGuidType][] = [
      ...Object.entries(MESH_GUIDS).map(([k, v]) => [`mesh.${k}`, v] as [string, AssetGuidType]),
      ...Object.entries(MATERIAL_GUIDS).map(
        ([k, v]) => [`material.${k}`, v] as [string, AssetGuidType],
      ),
      ...Object.entries(LIGHT_FUNCTION_GUIDS).map(
        ([k, v]) => [`lf.${k}`, v] as [string, AssetGuidType],
      ),
      ...Object.entries(SAMPLER_GUIDS).map(
        ([k, v]) => [`sampler.${k}`, v] as [string, AssetGuidType],
      ),
      ...Object.entries(TEXTURE_GUIDS).flatMap(([mat, set]) =>
        Object.entries(set).map(
          ([ch, v]) => [`texture.${mat}.${ch}`, v] as [string, AssetGuidType],
        ),
      ),
      ['sky.overcastEquirect', SKY_GUIDS.overcastEquirect],
      ['sky.overcastTexture', SKY_GUIDS.overcastTexture],
      ['sky.fullMoonMaterial', FULL_MOON_MATERIAL_GUID],
      ['atmosphere.godRayMaterial', ATMOSPHERE_GUIDS.godRayMaterial],
      ['postProcess.gothicColorLut', POST_PROCESS_GUIDS.gothicColorLut],
      ['water.material', WATER_GUIDS.material],
      ['water.rippleGenerator', WATER_GUIDS.rippleGenerator],
      ['water.rippleNormal', WATER_GUIDS.rippleNormal],
      ['water.rippleRoughnessMask', WATER_GUIDS.rippleRoughnessMask],
      ...Object.entries(UI_GUIDS).map(([k, v]) => [`ui.${k}`, v] as [string, AssetGuidType]),
      ...Object.entries(SCENE_GUIDS).map(([k, v]) => [`scene.${k}`, v] as [string, AssetGuidType]),
      ...Object.entries(PLUGIN_GUIDS).map(
        ([k, v]) => [`plugin.${k}`, v] as [string, AssetGuidType],
      ),
    ];

    expect(Object.keys(PACKAGE_IDS)).toHaveLength(13);
    expect(Object.keys(MATERIAL_SLOTS)).toHaveLength(19);
    expect(Object.keys(SHADER_MODULES)).toHaveLength(12);
    expect(new Set(Object.values(MATERIAL_SLOTS)).size).toBe(19);
    expect(new Set(Object.values(SHADER_MODULES)).size).toBe(12);

    const seen = new Map(
      Object.entries(PACKAGE_IDS).map(([key, id]) => [PackageId.format(id), `package.${key}`]),
    );
    expect(seen.size).toBe(13);
    for (const [label, guid] of allEntries) {
      const text = guidText(guid);
      expect(AssetGuid.parse(text).ok, `invalid GUID for ${label}: ${text}`).toBe(true);
      const duplicate = seen.get(text);
      expect(duplicate, `duplicate GUID ${text} shared by ${label} and ${duplicate}`).toBeUndefined();
      seen.set(text, label);
    }

    // Intentional aliases remain identical
    expect(guidText(SKY_GUIDS.overcastSampler)).toBe(guidText(SAMPLER_GUIDS.skybox));
    expect(guidText(ATMOSPHERE_GUIDS.godRayMesh)).toBe(guidText(MESH_GUIDS.windowGodRayCard));
    expect(guidText(WATER_GUIDS.sheetMesh)).toBe(guidText(MESH_GUIDS.shallowWaterSheet));
    expect(guidText(WATER_GUIDS.sampler)).toBe(guidText(SAMPLER_GUIDS.waterRepeat));

    // Water layer mask & cutaway tags
    expect(WATER_LAYER_BIT).toBe(1 << 8);
    expect((WATER_CAPTURE_CULL_MASK & WATER_LAYER_BIT) >>> 0).toBe(0);
    expect((WATER_CAPTURE_CULL_MASK | WATER_LAYER_BIT) >>> 0).toBe(0xffffffff);
    expect(ARCH_CORE_TAG).toBe('arch-core');
    expect(CUTAWAY_ROOF_TAG).toBe('cutaway-roof');
    expect(CUTAWAY_EAST_UPPER_TAG).toBe('cutaway-east-upper');
  });

  it('binds forge.json schemaVersion 3.0.0 roots directly to PLUGIN_GUIDS', async () => {
    const manifest = JSON.parse(await readFile(resolve(DEMO_ROOT, 'forge.json'), 'utf8')) as {
      id: string;
      schemaVersion: string;
      assetRoots: readonly string[];
      assetLibraries: readonly string[];
      roots: { engine: string; frontend: string; build: string };
    };

    expect(manifest.id).toBe('astral-clocktower-demo');
    expect(manifest.schemaVersion).toBe('3.0.0');
    expect(manifest.assetRoots).toEqual(['assets']);
    expect(manifest.assetLibraries).toContain('@forgeax/engine/content');
    expect(manifest.roots.engine).toBe(guidText(PLUGIN_GUIDS.engine));
    expect(manifest.roots.frontend).toBe(guidText(PLUGIN_GUIDS.frontend));
    expect(manifest.roots.build).toBe(guidText(PLUGIN_GUIDS.build));
  });
});

describe('Lookdev contract, floor separation presets, and 3D ColorLUT post-processing pack', () => {
  it('separates dry rough-stone illumination from mirror puddles across 3 canonical presets', () => {
    expect(DEFAULT_LOOKDEV_STATE.floorPreset).toBe('mixed-puddles');
    expect(detectFloorBalancePreset(DEFAULT_LOOKDEV_STATE)).toBe('mixed-puddles');

    const dry = mergeLookdevState(DEFAULT_LOOKDEV_STATE, FLOOR_BALANCE_PRESETS['dry-illumination'].patch);
    expect(dry.floorPreset).toBe('dry-illumination');
    expect(dry.floorRoughness).toBe(1.0);
    expect(dry.puddleCoverage).toBe(0.0);
    expect(dry.waterVisible).toBe(false);
    expect(dry.planarEnabled).toBe(false);

    const wet = mergeLookdevState(DEFAULT_LOOKDEV_STATE, FLOOR_BALANCE_PRESETS['wet-mirror'].patch);
    expect(wet.floorPreset).toBe('wet-mirror');
    expect(wet.puddleCoverage).toBeGreaterThan(0.85);
    expect(wet.waterReflectionBoost).toBeGreaterThan(1.0);

    const custom = mergeLookdevState(DEFAULT_LOOKDEV_STATE, { puddleCoverage: 0.68 });
    expect(custom.floorPreset).toBe('custom');
  });

  it('clamps numeric Lookdev patches cleanly and round-trips JSON export/import', () => {
    const clamped = clampLookdevPatch({
      roseSpotIntensity: 99999,
      puddleCoverage: -5,
      bloomThreshold: 0.1,
      temperature: 12000,
    });
    expect(clamped.roseSpotIntensity).toBe(LOOKDEV_NUMERIC_BOUNDS.roseSpotIntensity[1]);
    expect(clamped.puddleCoverage).toBe(LOOKDEV_NUMERIC_BOUNDS.puddleCoverage[0]);
    expect(clamped.bloomThreshold).toBe(LOOKDEV_NUMERIC_BOUNDS.bloomThreshold[0]);
    expect(clamped.temperature).toBe(LOOKDEV_NUMERIC_BOUNDS.temperature[1]);

    const tuned = mergeLookdevState(DEFAULT_LOOKDEV_STATE, {
      tonemap: 'agx',
      exposure: 1.15,
      puddleCoverage: 0.35,
      dofEnabled: true,
    });
    const json = serializeLookdevJson(tuned);
    const parsed = parseLookdevJson(json);
    expect(parsed).toBeDefined();
    expect(mergeLookdevState(DEFAULT_LOOKDEV_STATE, parsed)).toEqual(tuned);
  });

  it('builds a deterministic 32x32x32 rgba8unorm 3D ColorLUT and high-threshold Bloom post-FX config', () => {
    const lut = buildGothicColorLutTexture(GOTHIC_COLOR_LUT_SIZE);
    expect(lut.kind).toBe('texture');
    expect(lut.format).toBe('rgba8unorm');
    expect(lut.shape).toEqual({
      viewDimension: '3d',
      extent: { width: 32, height: 32, depth: 32 },
    });
    expect(lut.data).toBeInstanceOf(Uint8Array);
    expect(lut.data?.byteLength).toBe(32 * 32 * 32 * 4);

    // Cold shadow split-tone keeps shadows cool (b > r) while protecting warm candle highs (r > b).
    const [sr, , sb] = evaluateGothicColorLut(0.18, 0.18, 0.18);
    expect(sb).toBeGreaterThan(sr);
    const [wr, , wb] = evaluateGothicColorLut(0.92, 0.65, 0.25);
    expect(wr).toBeGreaterThan(wb);

    // High-threshold Bloom eliminates negative-threshold shadow washout.
    expect(DEFAULT_SANCTUARY_POST_FX_CONFIG.camera.bloomThreshold).toBeGreaterThanOrEqual(1.0);
    expect(DEFAULT_SANCTUARY_POST_FX_CONFIG.camera.colorLut).toBe(
      guidText(POST_PROCESS_GUIDS.gothicColorLut),
    );
    for (const mode of ['aces', 'agx', 'ue-filmic', 'neutral'] as const) {
      expect(tonemapModeFromValue(tonemapValueFromMode(mode))).toBe(mode);
    }
  });

  it('enforces 60 FPS scene invariants: 9 lights, zero dust motes, unlit god-rays, Planar=ON with floor LF, MSAA, explicit AO=false, and static batching', () => {
    expect(DEFAULT_LOOKDEV_STATE.candleIntensityScale).toBe(2.0);
    expect(DEFAULT_LOOKDEV_STATE.vaultBounceIntensity).toBe(24.0);
    expect(DEFAULT_LOOKDEV_STATE.ssrEnabled).toBe(false);
    expect(DEFAULT_LOOKDEV_STATE.planarEnabled).toBe(true);
    expect(DEFAULT_LOOKDEV_STATE.aoEnabled).toBe(false);
    expect(DEFAULT_LOOKDEV_STATE.chromaticAberration).toBe(0.0);
    // Keep runtime 3D LUT strength at 0 on locked `ed-demo` to prevent per-frame 3D texture
    // destroy/recreate and the frame-2048 `kernel-temp-texture-out-of-scope` crash.
    expect(DEFAULT_LOOKDEV_STATE.colorLutStrength).toBe(0.0);
    expect(DEFAULT_SANCTUARY_POST_FX_CONFIG.camera.colorLutStrength).toBe(0.0);

    // Distance-faded, mipmap-free PlanarReflection preserves ground RGB LightFunction at Y=0.00 m
    // while reflecting cleanly on the Y=0.02 m shallow water sheet without 9 mipgen passes.
    expect(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.generateMipmaps).toBe(false);
    expect(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distanceFadeEndM).toBeLessThan(SHALLOW_WATER_Y);
    expect(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.resolutionScale).toBe(0.5);
    expect(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.updateIntervalFrames).toBeGreaterThanOrEqual(2);
    expect(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.captureCullMask).toBe(PLANAR_CAPTURE_CULL_MASK);

    const scene = buildSanctuaryScene();
    const entities = Object.entries(scene.entities);

    // Static architecture + decor + god-rays batched down from 207 to <= 25 mesh entities.
    const meshEntities = entities.filter(([, ent]) => 'MeshFilter' in ent.components);
    expect(meshEntities.length).toBeLessThanOrEqual(25);

    // Explicit bindings let the engine re-publish live-tunable materials. Other static
    // architecture and decor use the mesh defaults to avoid unnecessary copies.
    const explicitMatEntities = meshEntities.filter(([, ent]) => {
      const mr = ent.components.MeshRenderer as { materials?: unknown[] } | undefined;
      return Array.isArray(mr?.materials) && mr.materials.length > 0;
    });
    expect(explicitMatEntities.map(([key]) => key).sort()).toEqual([
      'clock-frame',
      'clock-hour-hand',
      'clock-inner-ring',
      'clock-minute-hand',
      'full-moon-disc',
      'gear-aux-20',
      'gear-drive-36',
      'gear-mid-24',
      'gear-small-16',
      'god-ray-batched-shafts',
      'hall-floor-slab',
      'rose-window-glass-kaleidoscope',
      'shallow-water-sheet',
    ]);

    // Consolidated 60 FPS lighting budget: 4 spotlights + 1 hall bounce + 4 candle point lights = 9 lights.
    const spotLights = entities.filter(([, ent]) => 'SpotLight' in ent.components);
    const pointLights = entities.filter(([, ent]) => 'PointLight' in ent.components);
    expect(spotLights.length).toBe(4);
    expect(pointLights.length).toBe(5);
    expect(scene.entities['sanctuary-dust-motes']).toBeUndefined();
    expect(scene.entities['rose-clockwork-front-fill']).toBeUndefined();
    expect(scene.entities['south-portal-moon-fill']).toBeUndefined();

    const cwBronze = guidText(MATERIAL_GUIDS.clockworkBronze);
    const cwIron = guidText(MATERIAL_GUIDS.clockworkIron);
    expect(scene.entities['clock-frame']?.components.MeshRenderer).toMatchObject({ materials: [cwBronze] });
    for (const key of ['clock-inner-ring', 'clock-hour-hand', 'clock-minute-hand', ...CLOCKWORK_GEARS.map((gear) => gear.id)]) {
      expect(scene.entities[key]?.components.MeshRenderer).toMatchObject({ materials: [cwBronze, cwIron] });
    }

    expect(scene.entities['god-ray-batched-shafts']?.components.MeshRenderer).toMatchObject({
      materials: [guidText(ATMOSPHERE_GUIDS.godRayMaterial)],
      renderLayers: PLANAR_DECOR_LAYER_BIT,
    });

    const vaultLight = scene.entities['nave-vault-moon-bounce-center']?.components.PointLight as
      | { intensity?: number }
      | undefined;
    expect(vaultLight?.intensity).toBe(DEFAULT_LOOKDEV_STATE.vaultBounceIntensity);

    const skylight = scene.entities.skylight?.components.Skylight as
      | { intensity?: number }
      | undefined;
    expect(skylight?.intensity).toBe(DEFAULT_LOOKDEV_STATE.skylightIntensity);
    expect(DEFAULT_LOOKDEV_STATE.skylightIntensity).toBeGreaterThanOrEqual(0.45);

    // Camera keeps MSAA (full RGB LightFunction), PlanarReflection ON, SSR removed, and explicit
    // AmbientOcclusion.enabled === false (suppresses standard-profile fallback SSAO passes).
    const camEnt = scene.entities[SANCTUARY_SCENE_KEYS.camera];
    expect(camEnt).toBeDefined();
    expect((camEnt?.components.Camera as { antialias?: number } | undefined)?.antialias).toBe(
      ANTIALIAS_MSAA,
    );
    expect('PlanarReflection' in (camEnt?.components ?? {})).toBe(true);
    expect('ScreenSpaceReflection' in (camEnt?.components ?? {})).toBe(false);
    expect(
      (camEnt?.components.AmbientOcclusion as { enabled?: boolean } | undefined)?.enabled,
    ).toBe(false);
  });
});

describe('rose window illumination and lean unlit shattered-gap beams', () => {
  it('authors the M1 lookdev defaults and slider bounds', () => {
    expect(DEFAULT_LOOKDEV_STATE).toMatchObject({
      roseGlassEmissive: 1.65,
      clockworkRoughness: 0.64,
      clockworkMetallic: 0.38,
      clockworkFillIntensity: 28.0,
    });
    expect(LOOKDEV_NUMERIC_BOUNDS.roseGlassEmissive).toEqual([0.2, 3.0]);
    expect(LOOKDEV_NUMERIC_BOUNDS.clockworkFillIntensity).toEqual([0, 80]);
  });

  it.each([
    ['shattered-east', 'gap-right-primary', [1.20, 0.02, 1.27], 22.30],
    ['shattered-southwest', 'gap-lower-right-secondary', [-6.56, 0.02, -6.90], 13.58],
  ] as const)('aligns %s with the projected gap and floor', (id, gapId, floorHit, length) => {
    const shaft = GOD_RAY_SHAFT_PLACEMENTS.find((placement) => placement.id === id)!;
    expect(shaft.pos[2]).toBe(-17.95);
    expect(shaft.pos[2]).toBeGreaterThan(CLOCKWORK_LAYOUT.zMax);
    expect(shaft.target[1]).toBe(SHALLOW_WATER_Y);
    expect(dist3D(shaft.target, floorHit)).toBeLessThan(0.05);
    expect(Math.abs(shaft.lengthM - length)).toBeLessThan(0.05);

    const gap = ROSE_SHATTERED_GAPS.find((sector) => sector.id === gapId)!;
    const span = (gap.endAngleDeg - gap.startAngleDeg + 360) % 360;
    const angle = (gap.startAngleDeg + span / 2) * Math.PI / 180;
    const radius = ROSE_RADIUS_M * (gap.minRadiusNorm + gap.maxRadiusNorm) / 2;
    const [cx, cy, cz] = ROSE_WINDOW_LAYOUT.center;
    const windowPoint = [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle), cz] as const;
    const [sx, sy, sz] = PRIMARY_ROSE_WINDOW_SPOT_CONFIG.pos;
    for (const point of [shaft.pos, shaft.target]) {
      const t = (point[2] - sz) / (cz - sz);
      expect(point[0]).toBeCloseTo(sx + t * (windowPoint[0] - sx), 8);
      expect(point[1]).toBeCloseTo(sy + t * (windowPoint[1] - sy), 8);
    }
  });

  it('uses only two lean 4-triangle crossed-quad shattered shafts on an unlit additive material', () => {
    const shaft = buildWindowGodRayCardMesh();
    expect(shaft.attributes.position).toBeInstanceOf(Float32Array);
    expect(shaft.attributes.position).toHaveLength(8 * 3);
    expect(GOD_RAY_SHAFT_PLACEMENTS).toHaveLength(2);

    const tex = buildWindowGodRayTexture();
    expect(tex.shape.extent).toEqual({ width: 64, height: 64 });

    const mat = buildWindowGodRayMaterial();
    expect(mat.passes?.[0]).toMatchObject({
      program: { module: 'forgeax_material::unlit' },
      renderState: {
        queue: RenderQueue.Transparent,
        cullMode: 'none',
        depthWriteEnabled: false,
      },
    });
    expect(GOD_RAY_BASE_VALUES.main.baseColor).toEqual([0.52, 0.65, 0.86, 0.19]);
  });
});
