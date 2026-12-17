import type {} from '@forgeax/engine/app';
import {
  Time,
  Update,
  defineResource,
  defineSystem,
  type EntityHandle,
  type World,
} from '@forgeax/engine/ecs';
import { createMeshBuilder } from '@forgeax/engine/geometry';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Camera,
  MeshRenderer,
  PlanarReflection,
  ScreenSpaceReflection,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { Name, PropagateTransforms } from '@forgeax/engine/scene';
import {
  RenderQueue,
  ok,
  type AssetHandle,
  type MaterialRootAsset,
  type MeshAsset,
  type SamplerAsset,
} from '@forgeax/engine/types';
import {
  MATERIAL_SLOTS,
  PACKAGE_IDS,
  PLANAR_CAPTURE_CULL_MASK,
  SHADER_MODULES,
  WATER_GUIDS,
  WATER_LAYER_BIT,
} from '../shared/asset-refs.ts';
import {
  createWaterRippleHooks,
  type WaterRippleHooks,
} from '../shared/boss-hooks.ts';
import {
  COLUMN_PLACEMENTS,
  SHALLOW_WATER_LAYOUT,
  SHALLOW_WATER_Y,
  isInsideAltarCutout,
  type Vec2,
} from '../shared/hall-layout.ts';
import { DEFAULT_LOOKDEV_STATE, LOOKDEV_NUMERIC_BOUNDS } from '../shared/lookdev-contract.ts';

// ---------------------------------------------------------------------------
// Canonical Entity & Reflection Config Contracts (consumed by scene-integrator & viewer-hud)
// ---------------------------------------------------------------------------

/** Canonical scene entity name for the 2 cm shallow water sheet (`Y = 0.02 m`). */
export const SHALLOW_WATER_ENTITY_NAME = 'shallow-water-sheet' as const;

/** EngineContextServices key for runtime shallow water & reflection controls. */
export const SHALLOW_WATER_SERVICE_KEY = 'shallowWater' as const;

/** Cross-bundle global lookup symbol for sibling plugins (`viewer-hud`, `scene-integrator`). */
export const SHALLOW_WATER_GLOBAL_SYMBOL = Symbol.for('astral-clocktower/shallow-water');

/** World resource token exposing the active `ShallowWaterController`. */
export const ShallowWaterControlResource = defineResource<ShallowWaterController>(
  'astral-clocktower/shallow-water-control',
);

/** World resource token exposing `WaterRippleHooks` for future player/Boss footstep ripples. */
export const WaterRippleHooksResource = defineResource<WaterRippleHooks>(
  'astral-clocktower/water-ripple-hooks',
);

/** World-space UV tiling reference span (meters). */
export const WATER_TEXTURE_TILE_METERS = 8.0;

/** Baseline ripple amplitude, dielectric IOR & puddle separation authored for `material/shallow-water`. */
export const WATER_RIPPLE_STRENGTH_BASE = DEFAULT_LOOKDEV_STATE.waterRippleStrength;
export const WATER_RIPPLE_SPEED_BASE = DEFAULT_LOOKDEV_STATE.waterRippleSpeed;
export const WATER_SURFACE_IOR_BASE = 1.52;
export const WATER_REFLECTION_BOOST_BASE = DEFAULT_LOOKDEV_STATE.waterReflectionBoost;
export const WATER_PUDDLE_COVERAGE_BASE = DEFAULT_LOOKDEV_STATE.puddleCoverage;
export const WATER_PUDDLE_EDGE_WIDTH_BASE = DEFAULT_LOOKDEV_STATE.puddleEdgeWidth;

/**
 * Outward clearance (2 mm) from the inclusive `SHALLOW_WATER_LAYOUT.altarCutout` rectangle.
 * Guarantees strictly zero mesh vertices inside `isInsideAltarCutout(x, z)` while vertex alpha
 * feathers smoothly to `0.0` across `featherWidthM = 0.35 m` along the dry altar plinth border.
 */
const ALTAR_CUTOUT_CLEARANCE_M = 0.002;

/** Effective outer X extent (keeps every Float32 vertex strictly inside `SHALLOW_WATER_LAYOUT` and `[-11.8, +11.8]`). */
const WATER_SHEET_MIN_X = Math.max(SHALLOW_WATER_LAYOUT.minX, -11.8);
const WATER_SHEET_MAX_X = Math.min(SHALLOW_WATER_LAYOUT.maxX, 11.8);

/**
 * Canonical `PlanarReflection` component config for the display camera (`scene.pack.ts`).
 * - Plane equation `dot(normal, worldPos) + distance = 0` locks strictly onto `Y = 0.02 m`.
 * - `generateMipmaps: false` eliminates 9 per-frame GPU mipgen passes AND ensures the engine's
 *   fullscreen `planar-reflection-composite` pass respects roughness & distance fade instead of
 *   overwriting the rough stone floor's diffuse `LightFunction` projection when SSR is disabled.
 * - Tight `distanceFadeStartM/EndM` (`0.005–0.015 m`) guarantees the opaque stone slab (`Y = 0.00 m`,
 *   `0.02 m` below the plane) gets `dist_fade = 0` at every roughness while the `2 cm` water sheet
 *   (`Y = 0.02 m`, `0.00 m` from plane) keeps full mirror reflection inside standing puddles.
 * - `resolutionScale: 0.5` + `updateIntervalFrames: 2` + `PLANAR_CAPTURE_CULL_MASK` keep mirror
 *   capture well within the 60 FPS GPU budget.
 */
export const SHALLOW_WATER_PLANAR_REFLECTION_CONFIG = Object.freeze({
  normal: Object.freeze([0, 1, 0] as const),
  distance: -SHALLOW_WATER_Y,
  clipBias: 0.002,
  distortion: 1.35,
  resolutionScale: 0.5,
  generateMipmaps: false,
  updateIntervalFrames: 3,
  captureExtraFovDegrees: 6,
  distanceFadeStartM: 0.005,
  distanceFadeEndM: 0.015,
  angleFadeStartDegrees: 22,
  angleFadeEndDegrees: 35,
  captureCullMask: PLANAR_CAPTURE_CULL_MASK,
});

export type ShallowWaterPlanarReflectionConfig = typeof SHALLOW_WATER_PLANAR_REFLECTION_CONFIG;

/** Returns a fresh mutable component payload suitable for `world.spawn` or `world.addComponent(cam, PlanarReflection)`. */
export function createShallowWaterPlanarReflectionData(
  overrides: Partial<{ readonly distortion: number }> = {},
) {
  const distortion = clampDistortion(
    overrides.distortion ?? SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distortion,
  );
  return {
    normal: new Float32Array(SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.normal),
    distance: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distance,
    clipBias: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.clipBias,
    distortion,
    resolutionScale: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.resolutionScale,
    generateMipmaps: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.generateMipmaps,
    updateIntervalFrames: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.updateIntervalFrames,
    captureExtraFovDegrees: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.captureExtraFovDegrees,
    distanceFadeStartM: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distanceFadeStartM,
    distanceFadeEndM: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distanceFadeEndM,
    angleFadeStartDegrees: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.angleFadeStartDegrees,
    angleFadeEndDegrees: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.angleFadeEndDegrees,
    captureCullMask: SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.captureCullMask,
  };
}

/**
 * Canonical `ScreenSpaceReflection` component config for the display camera (`scene.pack.ts`).
 * Supplements non-coplanar wet sanctuary surfaces (column plinths, altar border stone, floor slabs).
 */
export const SANCTUARY_SSR_CONFIG = Object.freeze({
  maxDistance: 12,
  thickness: 0.12,
  maxRoughness: 0.55,
});

export type SanctuarySsrConfig = typeof SANCTUARY_SSR_CONFIG;

/** Returns a fresh component payload for `ScreenSpaceReflection` on the display camera. */
export function createSanctuarySsrData() {
  return {
    maxDistance: SANCTUARY_SSR_CONFIG.maxDistance,
    thickness: SANCTUARY_SSR_CONFIG.thickness,
    maxRoughness: SANCTUARY_SSR_CONFIG.maxRoughness,
  };
}

// ---------------------------------------------------------------------------
// Procedural 2 cm Shallow Water Mesh Builder (Exact Dry Altar Cutout + Feathering)
// ---------------------------------------------------------------------------

export interface ShallowWaterMeshStats {
  readonly surfaceY: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly cutoutMinX: number;
  readonly cutoutMaxX: number;
  readonly cutoutMaxZ: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly verticesInsideAltarCutout: number;
  readonly zeroAlphaBorderVertexCount: number;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function clampRange(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function clampDistortion(value: number): number {
  return clampRange(value, 0, 5, SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distortion);
}

function pushSubdividedSpan(out: number[], a: number, b: number, maxStep: number): void {
  const len = b - a;
  if (len <= 1e-6) return;
  const steps = Math.max(1, Math.ceil(len / maxStep));
  for (let i = 1; i <= steps; i += 1) {
    out.push(Number((a + (len * i) / steps).toFixed(6)));
  }
}

/**
 * Generates sorted, T-junction-free rectilinear grid stops along X and Z that align
 * strictly to outer hall walls, feather bands (`0.35 m`), and the dry altar cutout border.
 */
function buildWaterGridStops(): { readonly xs: readonly number[]; readonly zs: readonly number[] } {
  const w = SHALLOW_WATER_LAYOUT;
  const f = w.featherWidthM;
  const cutMinX = Number((w.altarCutout.minX - ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));
  const cutMaxX = Number((w.altarCutout.maxX + ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));
  const cutMaxZ = Number((w.altarCutout.maxZ + ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));

  const xs: number[] = [WATER_SHEET_MIN_X];
  // West wall feather band -> west aisle -> west altar plinth feather band -> cutout edge
  pushSubdividedSpan(xs, WATER_SHEET_MIN_X, WATER_SHEET_MIN_X + f, 0.18);
  pushSubdividedSpan(xs, WATER_SHEET_MIN_X + f, cutMinX - f, 0.55);
  pushSubdividedSpan(xs, cutMinX - f, cutMinX, 0.18);
  // Central span across combat arena (only meshed for z >= cutMaxZ)
  pushSubdividedSpan(xs, cutMinX, cutMaxX, 0.725);
  // East altar plinth feather band -> east aisle -> east wall feather band
  pushSubdividedSpan(xs, cutMaxX, cutMaxX + f, 0.18);
  pushSubdividedSpan(xs, cutMaxX + f, WATER_SHEET_MAX_X - f, 0.55);
  pushSubdividedSpan(xs, WATER_SHEET_MAX_X - f, WATER_SHEET_MAX_X, 0.18);

  const zs: number[] = [w.minZ];
  // Rear wall feather band -> rear aisle span alongside altar -> cutout front edge
  pushSubdividedSpan(zs, w.minZ, w.minZ + f, 0.18);
  pushSubdividedSpan(zs, w.minZ + f, cutMaxZ, 0.75);
  // Altar stair front feather band -> central combat floor -> entrance wall feather band
  pushSubdividedSpan(zs, cutMaxZ, cutMaxZ + f, 0.18);
  pushSubdividedSpan(zs, cutMaxZ + f, w.maxZ - f, 0.72);
  pushSubdividedSpan(zs, w.maxZ - f, w.maxZ, 0.18);

  return { xs, zs };
}

/**
 * Evaluates smooth vertex edge feather `[0, 1]` at `(x, z)`:
 * - Feathers cleanly to `0.0` along the dry altar plinth border (`featherWidthM = 0.35 m`).
 * - Feathers cleanly to `0.0` along the outer hall perimeter walls and entrance threshold.
 * - Softens gently where standing water meets the octagonal Gothic column plinth bases.
 */
function computeWaterVertexAlpha(x: number, z: number): number {
  const w = SHALLOW_WATER_LAYOUT;
  const f = w.featherWidthM;
  const cutMinX = w.altarCutout.minX - ALTAR_CUTOUT_CLEARANCE_M;
  const cutMaxX = w.altarCutout.maxX + ALTAR_CUTOUT_CLEARANCE_M;
  const cutMinZ = w.altarCutout.minZ;
  const cutMaxZ = w.altarCutout.maxZ + ALTAR_CUTOUT_CLEARANCE_M;

  // Euclidean distance from the dry altar cutout rectangle.
  const dxAltar = Math.max(cutMinX - x, 0, x - cutMaxX);
  const dzAltar = Math.max(cutMinZ - z, 0, z - cutMaxZ);
  const distAltar = Math.hypot(dxAltar, dzAltar);
  const altarFade = smoothstep(0.0, f, distAltar);

  // Distance from outer hall walls & entrance threshold.
  const distWall = Math.min(
    x - WATER_SHEET_MIN_X,
    WATER_SHEET_MAX_X - x,
    z - w.minZ,
    w.maxZ - z,
  );
  const wallFade = smoothstep(0.0, f, distWall);

  // Subtle wet-edge meniscus softening around the 14 clustered Gothic column plinths.
  let columnFade = 1.0;
  for (const col of COLUMN_PLACEMENTS) {
    const d = Math.hypot(x - col.pos[0], z - col.pos[2]);
    if (d < 1.18) {
      const fCol = 0.18 + 0.82 * smoothstep(0.66, 1.18, d);
      if (fCol < columnFade) columnFade = fCol;
    }
  }

  return Math.max(0, Math.min(1, altarFade * wallFade * columnFade));
}

/**
 * Builds the procedural 2 cm shallow water sheet (`Y = 0.02 m`) with an exact geometric cutout
 * excluding the raised dry altar dais (`z <= -11.35, |x| <= 7.25`) and smooth wet-to-dry feathering.
 *
 * Note: Stores the feather mask in all 4 RGBA vertex color channels (`[alpha, alpha, alpha, alpha]`)
 * because the `single-layer-medium` 4-BGL kernel forwards `vertexColor.rgb` (`v_col`) into
 * `SingleLayerMediumSurfaceInput.vertexColor`.
 */
export function buildShallowWaterSheetMesh(): {
  readonly mesh: MeshAsset;
  readonly stats: ShallowWaterMeshStats;
} {
  const w = SHALLOW_WATER_LAYOUT;
  const cutMinX = Number((w.altarCutout.minX - ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));
  const cutMaxX = Number((w.altarCutout.maxX + ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));
  const cutMaxZ = Number((w.altarCutout.maxZ + ALTAR_CUTOUT_CLEARANCE_M).toFixed(6));

  const { xs, zs } = buildWaterGridStops();
  const cols = xs.length;
  const rows = zs.length;

  const activeCells: Array<[number, number]> = [];
  const usedVertex = new Uint8Array(cols * rows);

  for (let iz = 0; iz < rows - 1; iz += 1) {
    const z0 = zs[iz]!;
    const z1 = zs[iz + 1]!;
    const zMid = (z0 + z1) * 0.5;
    for (let ix = 0; ix < cols - 1; ix += 1) {
      const x0 = xs[ix]!;
      const x1 = xs[ix + 1]!;
      const xMid = (x0 + x1) * 0.5;

      // Cell lies inside the dry altar cutout rectangle -> omit completely.
      if (xMid > cutMinX && xMid < cutMaxX && zMid < cutMaxZ) {
        continue;
      }

      activeCells.push([ix, iz]);
      usedVertex[iz * cols + ix] = 1;
      usedVertex[iz * cols + (ix + 1)] = 1;
      usedVertex[(iz + 1) * cols + ix] = 1;
      usedVertex[(iz + 1) * cols + (ix + 1)] = 1;
    }
  }

  const gridToCompact = new Int32Array(cols * rows).fill(-1);
  let vertexCount = 0;
  for (let idx = 0; idx < usedVertex.length; idx += 1) {
    if (usedVertex[idx] === 1) {
      gridToCompact[idx] = vertexCount;
      vertexCount += 1;
    }
  }

  const position = new Float32Array(vertexCount * 3);
  const normal = new Float32Array(vertexCount * 3);
  const uv = new Float32Array(vertexCount * 2);
  const color = new Float32Array(vertexCount * 4);

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  let verticesInsideAltarCutout = 0;
  let zeroAlphaBorderVertexCount = 0;

  for (let iz = 0; iz < rows; iz += 1) {
    const z = zs[iz]!;
    for (let ix = 0; ix < cols; ix += 1) {
      const compactIdx = gridToCompact[iz * cols + ix]!;
      if (compactIdx < 0) continue;

      const x = xs[ix]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      if (isInsideAltarCutout(x, z)) {
        verticesInsideAltarCutout += 1;
      }

      const alpha = computeWaterVertexAlpha(x, z);
      if (alpha <= 1e-6) {
        zeroAlphaBorderVertexCount += 1;
      }

      const p3 = compactIdx * 3;
      position[p3] = x;
      position[p3 + 1] = w.surfaceY;
      position[p3 + 2] = z;

      normal[p3] = 0;
      normal[p3 + 1] = 1;
      normal[p3 + 2] = 0;

      const p2 = compactIdx * 2;
      uv[p2] = (x - w.minX) / WATER_TEXTURE_TILE_METERS;
      uv[p2 + 1] = (z - w.minZ) / WATER_TEXTURE_TILE_METERS;

      const p4 = compactIdx * 4;
      // Pack feather mask in RGB as well as A so both single-layer-medium (`v_col`) and
      // Standard alpha paths read the exact smooth wet-to-dry border transition.
      color[p4] = alpha;
      color[p4 + 1] = alpha;
      color[p4 + 2] = alpha;
      color[p4 + 3] = alpha;
    }
  }

  const indices = new Uint32Array(activeCells.length * 6);
  let cursor = 0;
  for (const [ix, iz] of activeCells) {
    const i00 = gridToCompact[iz * cols + ix]!;
    const i10 = gridToCompact[iz * cols + (ix + 1)]!;
    const i01 = gridToCompact[(iz + 1) * cols + ix]!;
    const i11 = gridToCompact[(iz + 1) * cols + (ix + 1)]!;

    // Right-handed Y-up CCW winding viewed from +Y: (i00 -> i01 -> i11) and (i00 -> i11 -> i10).
    indices[cursor] = i00;
    indices[cursor + 1] = i01;
    indices[cursor + 2] = i11;
    indices[cursor + 3] = i00;
    indices[cursor + 4] = i11;
    indices[cursor + 5] = i10;
    cursor += 6;
  }

  const mesh = createMeshBuilder({
    attributes: { position, normal, uv, color },
    indices,
    materialSlots: [
      {
        slotName: MATERIAL_SLOTS.shallowWater,
        defaultMaterial: WATER_GUIDS.material,
      },
    ],
    attributeStorage: 'interleaved',
  })
    .build()
    .unwrap();

  return {
    mesh,
    stats: Object.freeze({
      surfaceY: w.surfaceY,
      minX,
      maxX,
      minZ,
      maxZ,
      cutoutMinX: cutMinX,
      cutoutMaxX: cutMaxX,
      cutoutMaxZ: cutMaxZ,
      vertexCount,
      triangleCount: activeCells.length * 2,
      verticesInsideAltarCutout,
      zeroAlphaBorderVertexCount,
    }),
  };
}

// ---------------------------------------------------------------------------
// Single-Layer-Medium v2 Shallow Water Material (`material/shallow-water`)
// ---------------------------------------------------------------------------

/**
 * Authors `material/shallow-water` (`WATER_GUIDS.material`) using ForgeAX's native
 * `single-layer-medium` v2 optical surface model (`clocktower::water_ripple`):
 * - `EcsMediumFrameSync` directly binds the camera's live mipped `PlanarReflection` capture
 *   (`ecs.planar-reflection.capture`, 960x540 `rgba16float` + full mip chain) and
 *   `PlanarReflectionUniform` (`distortion`, `receiverFade`, `viewProjection`) to `@group(1)`.
 * - Samples the live opaque `t_scene_backdrop` + `t_opaque_depth` so dark flagstones,
 *   mortar joints, RGB LightFunction stained-glass projections, and dynamic 3D clockwork shadows
 *   at `Y = 0.00 m` transmit cleanly through the 2 cm water while grazing Schlick Fresnel
 *   unattenuatedly reflects the 22 m rose window, clockwork, columns, and golden candle streaks.
 */
export function buildShallowWaterMaterial(): MaterialRootAsset {
  return {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    surface: {
      model: 'single-layer-medium',
      abiVersion: 2,
      module: SHADER_MODULES.waterRipple,
    },
    passes: [
      {
        name: 'color',
        program: { module: 'forgeax::single-layer-medium' },
        renderState: {
          tags: { LightMode: 'Forward' },
          // Bucket 2 (`>= 3002`) runs AFTER `standard-transmission-copy-1` so `t_scene_backdrop`
          // binds the live 1280x720 HDR opaque scene backdrop instead of the 1x1 fallback.
          queue: RenderQueue.Transparent + 2,
        },
      },
    ],
    parameters: [
      { name: 'rippleStrength', type: 'f32', default: WATER_RIPPLE_STRENGTH_BASE },
      { name: 'rippleSpeed', type: 'f32', default: WATER_RIPPLE_SPEED_BASE },
      { name: 'waterIor', type: 'f32', default: WATER_SURFACE_IOR_BASE },
      { name: 'reflectionBoost', type: 'f32', default: WATER_REFLECTION_BOOST_BASE },
      { name: 'puddleCoverage', type: 'f32', default: WATER_PUDDLE_COVERAGE_BASE },
      { name: 'puddleEdgeWidth', type: 'f32', default: WATER_PUDDLE_EDGE_WIDTH_BASE },
    ],
    values: {
      rippleStrength: WATER_RIPPLE_STRENGTH_BASE,
      rippleSpeed: WATER_RIPPLE_SPEED_BASE,
      waterIor: WATER_SURFACE_IOR_BASE,
      reflectionBoost: WATER_REFLECTION_BOOST_BASE,
      puddleCoverage: WATER_PUDDLE_COVERAGE_BASE,
      puddleEdgeWidth: WATER_PUDDLE_EDGE_WIDTH_BASE,
    },
  };
}

// ---------------------------------------------------------------------------
// Runtime Plugin (`PLUGIN_GUIDS.shallowWater`)
// ---------------------------------------------------------------------------

export interface ShallowWaterPluginConfig {
  /** Initial visibility of the 2 cm shallow water sheet. Default: adopts scene state (`true`). */
  readonly waterVisible?: boolean;
  /** Initial state of `PlanarReflection` on the display camera. Default: adopts scene state (`true`). */
  readonly planarEnabled?: boolean;
  /** Initial `PlanarReflection.distortion` radius in meters (`[0, 5]`). Default: `1.35`. */
  readonly distortion?: number;
  /** Whether subtle breeze ripple animation is active. Default: `true`. */
  readonly rippleAnimated?: boolean;
  /** Initial organic puddle coverage fraction (`[0, 1]`). Default: `0.45`. */
  readonly puddleCoverage?: number;
  /** Initial puddle edge feather smoothness (`[0.04, 0.30]`). Default: `0.12`. */
  readonly puddleEdgeWidth?: number;
  /** Initial puddle mirror reflection boost (`[0, 1.6]`). Default: `1.0`. */
  readonly reflectionBoost?: number;
  /** Initial base ripple amplitude (`[0, 2.5]`). Default: `1.0`. */
  readonly rippleStrength?: number;
  /** Initial base ripple speed (`[0, 2.5]`). Default: `1.0`. */
  readonly rippleSpeed?: number;
}

export interface ShallowWaterStateSnapshot {
  readonly waterVisible: boolean;
  readonly planarEnabled: boolean;
  readonly distortion: number;
  readonly rippleAnimated: boolean;
  readonly puddleCoverage: number;
  readonly puddleEdgeWidth: number;
  readonly reflectionBoost: number;
  readonly rippleStrength: number;
  readonly rippleSpeed: number;
  readonly activeStepRippleCount: number;
  readonly waterEntityBound: boolean;
  readonly cameraEntityBound: boolean;
}

export interface ShallowWaterController {
  isWaterVisible(): boolean;
  setWaterVisible(visible: boolean): void;
  toggleWaterVisible(): boolean;
  isPlanarReflectionEnabled(): boolean;
  setPlanarReflectionEnabled(enabled: boolean): void;
  togglePlanarReflection(): boolean;
  getDistortion(): number;
  setDistortion(distortion: number): void;
  isRippleAnimated(): boolean;
  setRippleAnimated(animated: boolean): void;
  getPuddleCoverage(): number;
  setPuddleCoverage(coverage: number): void;
  getPuddleEdgeWidth(): number;
  setPuddleEdgeWidth(edgeWidth: number): void;
  getReflectionBoost(): number;
  setReflectionBoost(boost: number): void;
  getRippleStrength(): number;
  setRippleStrength(strength: number): void;
  getRippleSpeed(): number;
  setRippleSpeed(speed: number): void;
  getRippleHooks(): WaterRippleHooks;
  triggerStepRipple(worldXZ: Vec2, radiusM?: number, strength?: number): boolean;
  getState(): ShallowWaterStateSnapshot;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    shallowWater: ShallowWaterController;
  }
}

let activeShallowWaterController: ShallowWaterController | undefined;

/** Sibling lookup hook for `viewer-hud` and `scene-integrator` across isolated plugin bundles. */
export function getActiveShallowWaterController(): ShallowWaterController | undefined {
  return (
    activeShallowWaterController ??
    ((globalThis as Record<symbol, unknown>)[SHALLOW_WATER_GLOBAL_SYMBOL] as
      | ShallowWaterController
      | undefined)
  );
}

function setEntityVisibility(world: World, entity: EntityHandle, visible: boolean): void {
  const state = visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden;
  if (world.hasComponent(entity, Visibility)) {
    world.set(entity, Visibility, { state }).unwrap();
  } else {
    world.addComponent(entity, { component: Visibility, data: { state } }).unwrap();
  }
}

function isPositiveMaterialHandle(value: unknown): value is AssetHandle<'material'> {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export const shallowWaterPlugin: Plugin.Object<ShallowWaterPluginConfig> = {
  name: 'astral-clocktower/shallow-water',
  inject: ['world', 'assets'],
  provide: [SHALLOW_WATER_SERVICE_KEY],
  apply(ctx, config) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (!assets) {
      throw new Error('astral-clocktower/shallow-water requires the App-owned AssetRegistry');
    }

    ctx.effect(function* () {
      let waterVisible = config?.waterVisible ?? true;
      let planarEnabled = config?.planarEnabled ?? true;
      let distortion = clampDistortion(
        config?.distortion ?? SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.distortion,
      );
      let rippleAnimated = config?.rippleAnimated ?? true;
      let puddleCoverage = clampRange(
        config?.puddleCoverage ?? WATER_PUDDLE_COVERAGE_BASE,
        LOOKDEV_NUMERIC_BOUNDS.puddleCoverage[0],
        LOOKDEV_NUMERIC_BOUNDS.puddleCoverage[1],
        WATER_PUDDLE_COVERAGE_BASE,
      );
      let puddleEdgeWidth = clampRange(
        config?.puddleEdgeWidth ?? WATER_PUDDLE_EDGE_WIDTH_BASE,
        LOOKDEV_NUMERIC_BOUNDS.puddleEdgeWidth[0],
        LOOKDEV_NUMERIC_BOUNDS.puddleEdgeWidth[1],
        WATER_PUDDLE_EDGE_WIDTH_BASE,
      );
      let reflectionBoost = clampRange(
        config?.reflectionBoost ?? WATER_REFLECTION_BOOST_BASE,
        LOOKDEV_NUMERIC_BOUNDS.waterReflectionBoost[0],
        LOOKDEV_NUMERIC_BOUNDS.waterReflectionBoost[1],
        WATER_REFLECTION_BOOST_BASE,
      );
      let rippleStrengthBase = clampRange(
        config?.rippleStrength ?? WATER_RIPPLE_STRENGTH_BASE,
        LOOKDEV_NUMERIC_BOUNDS.waterRippleStrength[0],
        LOOKDEV_NUMERIC_BOUNDS.waterRippleStrength[1],
        WATER_RIPPLE_STRENGTH_BASE,
      );
      let rippleSpeedBase = clampRange(
        config?.rippleSpeed ?? WATER_RIPPLE_SPEED_BASE,
        LOOKDEV_NUMERIC_BOUNDS.waterRippleSpeed[0],
        LOOKDEV_NUMERIC_BOUNDS.waterRippleSpeed[1],
        WATER_RIPPLE_SPEED_BASE,
      );

      const rippleHooks = createWaterRippleHooks({
        maxSlots: 16,
        lifetimeSec: 2.4,
        defaultRadiusM: 0.65,
        defaultStrength: 0.35,
      });

      let waterEntity: EntityHandle | undefined;
      let cameraEntity: EntityHandle | undefined;
      let waterMaterialHandle: AssetHandle<'material'> | undefined;
      let materialLoadRequested = false;

      let dirtyWaterVisibility = config?.waterVisible !== undefined;
      let dirtyPlanarState = config?.planarEnabled !== undefined || config?.distortion !== undefined;
      let dirtyMaterialState =
        config?.puddleCoverage !== undefined ||
        config?.puddleEdgeWidth !== undefined ||
        config?.reflectionBoost !== undefined ||
        config?.rippleStrength !== undefined ||
        config?.rippleSpeed !== undefined;
      let lastRippleEnergy = 0;
      let lastMaterialUpdateSec = -1;
      let activeStepRippleCount = 0;

      const isWaterEntityLive = (entity: EntityHandle | undefined): entity is EntityHandle =>
        entity !== undefined && world.hasComponent(entity, MeshRenderer);

      const isCameraEntityLive = (entity: EntityHandle | undefined): entity is EntityHandle =>
        entity !== undefined && world.hasComponent(entity, Camera);

      const applyWaterVisibility = (): void => {
        if (!isWaterEntityLive(waterEntity)) return;
        setEntityVisibility(world, waterEntity, waterVisible);
        dirtyWaterVisibility = false;
      };

      const applyPlanarReflectionState = (): void => {
        if (!isCameraEntityLive(cameraEntity)) return;
        const hasPlanar = world.hasComponent(cameraEntity, PlanarReflection);
        if (planarEnabled) {
          if (hasPlanar) {
            world.set(cameraEntity, PlanarReflection, { distortion }).unwrap();
          } else {
            world
              .addComponent(cameraEntity, {
                component: PlanarReflection,
                data: createShallowWaterPlanarReflectionData({ distortion }),
              })
              .unwrap();
          }
        } else if (hasPlanar) {
          world.removeComponent(cameraEntity, PlanarReflection).unwrap();
        }
        dirtyPlanarState = false;
      };

      const ensureMaterialHandle = (): void => {
        if (waterMaterialHandle !== undefined || materialLoadRequested) return;
        materialLoadRequested = true;
        void assets.load(WATER_GUIDS.material, 'material').then((res) => {
          if (res.ok) {
            waterMaterialHandle = res.value;
            dirtyMaterialState = true;
          } else {
            materialLoadRequested = false;
          }
        });
      };

      const pushMaterialRippleParams = (rippleEnergy: number): void => {
        if (waterMaterialHandle === undefined) return;
        const rippleStrength = Number(
          (rippleStrengthBase * (1.0 + rippleEnergy * 0.65)).toFixed(4),
        );
        const rippleSpeed = rippleAnimated ? Number(rippleSpeedBase.toFixed(4)) : 0.0;
        assets.update(waterMaterialHandle, {
          values: {
            rippleStrength,
            rippleSpeed,
            reflectionBoost: Number(reflectionBoost.toFixed(4)),
            puddleCoverage: Number(puddleCoverage.toFixed(4)),
            puddleEdgeWidth: Number(puddleEdgeWidth.toFixed(4)),
          },
        });
        lastRippleEnergy = rippleEnergy;
        dirtyMaterialState = false;
      };

      const controller: ShallowWaterController = {
        isWaterVisible: () => waterVisible,
        setWaterVisible(visible: boolean): void {
          const next = Boolean(visible);
          if (next === waterVisible && !dirtyWaterVisibility) return;
          waterVisible = next;
          dirtyWaterVisibility = true;
          applyWaterVisibility();
        },
        toggleWaterVisible(): boolean {
          controller.setWaterVisible(!waterVisible);
          return waterVisible;
        },
        isPlanarReflectionEnabled: () => planarEnabled,
        setPlanarReflectionEnabled(enabled: boolean): void {
          const next = Boolean(enabled);
          if (next === planarEnabled && !dirtyPlanarState) return;
          planarEnabled = next;
          dirtyPlanarState = true;
          applyPlanarReflectionState();
        },
        togglePlanarReflection(): boolean {
          controller.setPlanarReflectionEnabled(!planarEnabled);
          return planarEnabled;
        },
        getDistortion: () => distortion,
        setDistortion(nextDistortion: number): void {
          const clamped = clampDistortion(nextDistortion);
          if (Math.abs(clamped - distortion) <= 1e-6 && !dirtyPlanarState) return;
          distortion = clamped;
          dirtyPlanarState = true;
          applyPlanarReflectionState();
        },
        isRippleAnimated: () => rippleAnimated,
        setRippleAnimated(animated: boolean): void {
          const next = Boolean(animated);
          if (next === rippleAnimated) return;
          rippleAnimated = next;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getPuddleCoverage: () => puddleCoverage,
        setPuddleCoverage(nextCoverage: number): void {
          const clamped = clampRange(
            nextCoverage,
            LOOKDEV_NUMERIC_BOUNDS.puddleCoverage[0],
            LOOKDEV_NUMERIC_BOUNDS.puddleCoverage[1],
            puddleCoverage,
          );
          if (Math.abs(clamped - puddleCoverage) <= 1e-5 && !dirtyMaterialState) return;
          puddleCoverage = clamped;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getPuddleEdgeWidth: () => puddleEdgeWidth,
        setPuddleEdgeWidth(nextWidth: number): void {
          const clamped = clampRange(
            nextWidth,
            LOOKDEV_NUMERIC_BOUNDS.puddleEdgeWidth[0],
            LOOKDEV_NUMERIC_BOUNDS.puddleEdgeWidth[1],
            puddleEdgeWidth,
          );
          if (Math.abs(clamped - puddleEdgeWidth) <= 1e-5 && !dirtyMaterialState) return;
          puddleEdgeWidth = clamped;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getReflectionBoost: () => reflectionBoost,
        setReflectionBoost(nextBoost: number): void {
          const clamped = clampRange(
            nextBoost,
            LOOKDEV_NUMERIC_BOUNDS.waterReflectionBoost[0],
            LOOKDEV_NUMERIC_BOUNDS.waterReflectionBoost[1],
            reflectionBoost,
          );
          if (Math.abs(clamped - reflectionBoost) <= 1e-5 && !dirtyMaterialState) return;
          reflectionBoost = clamped;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getRippleStrength: () => rippleStrengthBase,
        setRippleStrength(nextStrength: number): void {
          const clamped = clampRange(
            nextStrength,
            LOOKDEV_NUMERIC_BOUNDS.waterRippleStrength[0],
            LOOKDEV_NUMERIC_BOUNDS.waterRippleStrength[1],
            rippleStrengthBase,
          );
          if (Math.abs(clamped - rippleStrengthBase) <= 1e-5 && !dirtyMaterialState) return;
          rippleStrengthBase = clamped;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getRippleSpeed: () => rippleSpeedBase,
        setRippleSpeed(nextSpeed: number): void {
          const clamped = clampRange(
            nextSpeed,
            LOOKDEV_NUMERIC_BOUNDS.waterRippleSpeed[0],
            LOOKDEV_NUMERIC_BOUNDS.waterRippleSpeed[1],
            rippleSpeedBase,
          );
          if (Math.abs(clamped - rippleSpeedBase) <= 1e-5 && !dirtyMaterialState) return;
          rippleSpeedBase = clamped;
          dirtyMaterialState = true;
          pushMaterialRippleParams(lastRippleEnergy);
        },
        getRippleHooks: () => rippleHooks,
        triggerStepRipple(worldXZ: Vec2, radiusM?: number, strength?: number): boolean {
          const accepted = rippleHooks.triggerStepRipple(worldXZ, radiusM, strength);
          if (accepted) {
            dirtyMaterialState = true;
          }
          return accepted;
        },
        getState: (): ShallowWaterStateSnapshot => ({
          waterVisible,
          planarEnabled,
          distortion,
          rippleAnimated,
          puddleCoverage,
          puddleEdgeWidth,
          reflectionBoost,
          rippleStrength: rippleStrengthBase,
          rippleSpeed: rippleSpeedBase,
          activeStepRippleCount,
          waterEntityBound: isWaterEntityLive(waterEntity),
          cameraEntityBound: isCameraEntityLive(cameraEntity),
        }),
      };

      activeShallowWaterController = controller;
      (globalThis as Record<symbol, unknown>)[SHALLOW_WATER_GLOBAL_SYMBOL] = controller;
      yield () => {
        if (activeShallowWaterController === controller) {
          activeShallowWaterController = undefined;
        }
        if ((globalThis as Record<symbol, unknown>)[SHALLOW_WATER_GLOBAL_SYMBOL] === controller) {
          delete (globalThis as Record<symbol, unknown>)[SHALLOW_WATER_GLOBAL_SYMBOL];
        }
      };

      world.insertResource(ShallowWaterControlResource, controller);
      world.insertResource(WaterRippleHooksResource, rippleHooks);
      yield () => {
        if (world.hasResource(ShallowWaterControlResource)) {
          world.removeResource(ShallowWaterControlResource);
        }
        if (world.hasResource(WaterRippleHooksResource)) {
          world.removeResource(WaterRippleHooksResource);
        }
      };

      yield ctx.provide(SHALLOW_WATER_SERVICE_KEY, controller);

      const updateRippleMaterial = (): void => {
        // 3. Advance deterministic simulation time and evaluate queued footstep ripples.
        const elapsed = world.hasResource(Time) ? world.getResource(Time).elapsed : 0;
        rippleHooks.setSimTime(elapsed);
        const activeRipples = rippleHooks.drainActiveRipples(elapsed);
        activeStepRippleCount = activeRipples.length;

        let rippleEnergy = 0;
        for (const evt of activeRipples) {
          const age = Math.max(0, elapsed - evt.createdAtSec);
          const decay = Math.exp(-age * 1.45);
          rippleEnergy += evt.strength * decay;
        }
        rippleEnergy = Math.min(1.0, rippleEnergy);

        if (waterMaterialHandle === undefined && (dirtyMaterialState || rippleEnergy > 0.005)) {
          ensureMaterialHandle();
        }

        const energyDelta = Math.abs(rippleEnergy - lastRippleEnergy);
        const needsEnergySync =
          (energyDelta > 0.015 &&
            (elapsed - lastMaterialUpdateSec >= 0.05 || elapsed < lastMaterialUpdateSec)) ||
          (rippleEnergy === 0 && lastRippleEnergy > 0);

        if (waterMaterialHandle !== undefined && (dirtyMaterialState || needsEnergySync)) {
          lastMaterialUpdateSec = elapsed;
          pushMaterialRippleParams(rippleEnergy);
        }
      };

      const updateSystem = defineSystem({
        name: 'astral-clocktower/shallow-water-update',
        before: [PropagateTransforms],
        queries: [
          { read: [MeshRenderer], optional: [Name] },
          { read: [Camera], optional: [PlanarReflection, ScreenSpaceReflection] },
        ],
        fn: (_world, [renderers, cameras]) => {
          // 1. Lazily bind the shallow water sheet entity (resilient to scene instantiation order).
          if (!isWaterEntityLive(waterEntity)) {
            waterEntity = undefined;
            renderers.forEach((row) => {
              if (waterEntity !== undefined) return;
              const mr = row.get(MeshRenderer);
              const nameComp = row.get(Name);
              const isWaterLayer = (mr.renderLayers & WATER_LAYER_BIT) !== 0;
              const isNamedWater = nameComp?.value === SHALLOW_WATER_ENTITY_NAME;
              if (isWaterLayer || isNamedWater) {
                waterEntity = row.entity;
                const slot0 = mr.materials[0];
                if (isPositiveMaterialHandle(slot0)) {
                  waterMaterialHandle = slot0;
                }
                if (!dirtyWaterVisibility && world.hasComponent(row.entity, Visibility)) {
                  const vis = world.get(row.entity, Visibility);
                  if (vis.ok) {
                    waterVisible = vis.value.state !== VisibilityStateValue.hidden;
                  }
                }
              }
            });
          }

          // 2. Lazily bind the primary display camera owning PlanarReflection.
          if (!isCameraEntityLive(cameraEntity)) {
            cameraEntity = undefined;
            let fallbackCam: EntityHandle | undefined;
            cameras.forEach((row) => {
              if (cameraEntity !== undefined) return;
              if (row.has(PlanarReflection)) {
                cameraEntity = row.entity;
              } else if (fallbackCam === undefined) {
                fallbackCam = row.entity;
              }
            });
            if (cameraEntity === undefined && fallbackCam !== undefined) {
              cameraEntity = fallbackCam;
            }
            if (cameraEntity !== undefined && !dirtyPlanarState) {
              planarEnabled = world.hasComponent(cameraEntity, PlanarReflection);
              if (planarEnabled) {
                const pr = world.get(cameraEntity, PlanarReflection);
                if (pr.ok) {
                  distortion = clampDistortion(pr.value.distortion);
                }
              }
            }
          }

          if (dirtyWaterVisibility) {
            applyWaterVisibility();
          }
          if (dirtyPlanarState) {
            applyPlanarReflectionState();
          }

          updateRippleMaterial();
        },
      });

      world.addSystem(Update, updateSystem).unwrap();
      yield () => {
        world.removeSystem(Update, updateSystem).unwrap();
      };
    }, 'astral-clocktower/shallow-water');
  },
};

// ---------------------------------------------------------------------------
// Pack Export (`PACKAGE_IDS.shallowWater`)
// ---------------------------------------------------------------------------

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.shallowWater,
  name: 'Astral Clocktower / 2 cm Shallow Water & Planar Reflection',
  build: () => {
    const { mesh: shallowWaterSheet } = buildShallowWaterSheetMesh();

    const waterRepeatSampler: SamplerAsset = {
      kind: 'sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 16,
    };

    return ok({
      'sampler/water-repeat': waterRepeatSampler,
      'mesh/shallow-water-sheet': shallowWaterSheet,
      'material/shallow-water': buildShallowWaterMaterial(),
      'plugin/shallow-water': {
        kind: 'plugin',
        module: { specifier: './shallow-water.pack.ts', export: 'shallowWaterPlugin' },
        config: {
          rippleAnimated: true,
        },
      },
    });
  },
});
