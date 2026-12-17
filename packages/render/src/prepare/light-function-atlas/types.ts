// @forgeax/engine-render — Light Function Atlas preparation and frame-plan types.

import type { LightFunctionAtlasFormat, LightFunctionUvMode } from '@forgeax/engine-types';
import type {
  LightFunctionAtlasSettingsData,
  LightFunctionAtlasSlotResolution,
  LightFunctionAtlasStatsData,
} from '../../components/light-function';

/** Closed light-type codes packed into `LightFunctionAtlasLightInfo.params.y[0..7]`. */
export const LightFunctionAtlasLightType = Object.freeze({
  POINT: 0,
  SPOT: 1,
  RECT: 2,
  DIRECTIONAL: 3,
} as const);

export type LightFunctionAtlasLightTypeCode =
  (typeof LightFunctionAtlasLightType)[keyof typeof LightFunctionAtlasLightType];

export type LightFunctionLightKind = 'point' | 'spot' | 'rect-area' | 'directional';

/** Extracted immutable LightFunction snapshot attached to a direct-light snapshot. */
export interface LightFunctionSnapshot {
  /** Registered `AssetHandle<'material'>` pointing to a `lightFunction`-domain MaterialAsset. */
  readonly materialHandle: number;
  /** Deduplication identity for Atlas slot sharing (defaults to `materialHandle` for MIC sharing). */
  readonly materialInstanceId: number;
  /** True when the material binds an entity-local VideoAsset or external video texture. */
  readonly usesEntityVideo?: boolean | undefined;
  /** Optional asset GUID for telemetry and debug HUD labels. */
  readonly materialGuid?: string | undefined;
  /** Cooked ShaderRegistry keys per Atlas format (`rgba8unorm` / `r8unorm` / `rgba16float`). */
  readonly bakeShaderKeys?: Readonly<Partial<Record<LightFunctionAtlasFormat, string>>> | undefined;
  /** Sanitized projection scale in meters `[x, y, z]`. */
  readonly scale: readonly [number, number, number];
  /** Radial camera fade distance in meters (`<= 0` disables fade). */
  readonly fadeDistance: number;
  /** Fallback brightness in `[0, 1]`. */
  readonly disabledBrightness: number;
  /** UV addressing mode (`repeat` or `clamp`). */
  readonly uvMode: LightFunctionUvMode;
  /** World-space anchor in meters (DirectionalLight origin). */
  readonly anchor: readonly [number, number, number];
  /** Roll angle in degrees. */
  readonly rollDeg: number;
  /** RectAreaLight perspective projection cone half-angle in degrees (`0..89`; `0` = ortho). */
  readonly rectConeAngleDeg: number;
}

/** One light candidate submitted to the stateless Light Function Atlas allocator. */
export interface LightFunctionAtlasCandidate {
  /** Stable entity/key identifying this light (used for `localLfIndexByEntity` & fallback lookups). */
  readonly entityKey: number;
  /** Source World entity when the renderer supplies a separate light identifier. */
  readonly sourceEntity?: number | undefined;
  readonly kind: LightFunctionLightKind;
  /** True only for the sun/primary directional light carried in `View.lightFunctionAtlas.x`. */
  readonly isPrimaryDirectional?: boolean | undefined;
  /** World-space light position (for Point/Spot/Rect); omitted for Directional. */
  readonly position?: ArrayLike<number> | undefined;
  /** Normalized outgoing light direction (for Directional/Spot). */
  readonly direction?: ArrayLike<number> | undefined;
  /** Normalized local +X axis (for Rect/Point pose). */
  readonly axisX?: ArrayLike<number> | undefined;
  /** Normalized local +Y axis (for Rect/Point pose). */
  readonly axisY?: ArrayLike<number> | undefined;
  /** Cosine of Spot outer cone half-angle (for Spot). */
  readonly cosOuter?: number | undefined;
  /** Attached LightFunction component snapshot. */
  readonly lightFunction: LightFunctionSnapshot;
}

/** One unique Atlas slot scheduled for raster baking in `light-function-atlas-bake`. */
export interface LightFunctionAtlasBakeSlot {
  /** 0-based slot index in `[0 .. edgeSize*edgeSize - 1]`. */
  readonly slotIndex: number;
  /** Slot grid X coordinate in `[0 .. edgeSize - 1]`. */
  readonly gridX: number;
  /** Slot grid Y coordinate in `[0 .. edgeSize - 1]`. */
  readonly gridY: number;
  /** Pixel X origin in the physical Atlas (`gridX * slotResolution`). */
  readonly originX: number;
  /** Pixel Y origin in the physical Atlas (`gridY * slotResolution`). */
  readonly originY: number;
  /** Slot side length in pixels (`64 | 128 | 256`). */
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  /** Material handle to bind at `@group(1)` when baking this slot. */
  readonly materialHandle: number;
  /** Deduplication identity shared by all lights pointing to this slot. */
  readonly materialInstanceId: number;
  /** Entity key of the primary light owning this slot (used for entity-local VideoPlayer lookup). */
  readonly primaryEntityKey: number;
  /** Optional asset GUID for diagnostics/HUD. */
  readonly materialGuid?: string | undefined;
  /** Cooked ShaderRegistry key selected for the active Atlas format. */
  readonly bakeShaderKey?: string | undefined;
}

/** One light's resolved 80B GPU SSBO payload (`lfIndex >= 1`). */
export interface LightFunctionAtlasLightRecord {
  /** 1-based index into `LightFunctionAtlasLightInfo[]` (0 is sentinel). */
  readonly lfIndex: number;
  /** Entity key of the owning light. */
  readonly entityKey: number;
  /** 0-based Atlas slot index backing this light. */
  readonly slotIndex: number;
  readonly lightType: LightFunctionAtlasLightTypeCode;
  readonly uvMode: 0 | 1;
  readonly fadeDistance: number;
  readonly disabledBrightness: number;
  /** Normalized half-texel-inset slot min U (`(originX + 0.5) / atlasResolution`). */
  readonly minU: number;
  /** Normalized half-texel-inset slot min V (`(originY + 0.5) / atlasResolution`). */
  readonly minV: number;
  /** Spot `tan(outerCone)` or Rect `tan(rectConeAngleDeg)`; `0` for ortho Rect/Directional/Point. */
  readonly tanOuter: number;
  /** Column-major `mat4x4<f32>` transforming world space into scaled light space (`+Z` outgoing). */
  readonly worldToLight: Float32Array;
}

/**
 * Decoupled frame-level plan produced by Prepare and consumed by Record / Pass.
 *
 * Phase 1 uses stateless full rebake (`loadOp: 'clear'`) when `slotsToBake.length > 0`
 * and skips the bake pass entirely when `slotsToBake.length === 0`.
 * Phase 2 can introduce cross-frame slot caching and partial dirty rebakes (`loadOp: 'load'`)
 * purely behind this seam without modifying Record, Pass, or Shaders.
 */
export interface LightFunctionAtlasFramePlan {
  readonly enabled: boolean;
  readonly degraded: boolean;
  /** True on the first frame degradation triggers so the caller emits one structured diagnostic. */
  readonly emitDegradedDiagnostic: boolean;
  readonly format: LightFunctionAtlasFormat;
  readonly formatFlags: 0 | 1 | 2;
  readonly edgeSize: number;
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  readonly atlasResolution: number;
  /** `(slotResolution - 1) / atlasResolution` written to `View.lightFunctionAtlas.y`. */
  readonly uvScale: number;
  /** Load action for `light-function-atlas-bake` (`clear` in Phase 1). */
  readonly loadOp: 'clear' | 'load';
  /** Active unique slots to rasterize this frame (empty => skip bake pass, 0 draws). */
  readonly slotsToBake: readonly LightFunctionAtlasBakeSlot[];
  /** 1-based per-light GPU records to pack into `@binding(42)` SSBO (slot 0 is zero sentinel). */
  readonly lightRecords: readonly LightFunctionAtlasLightRecord[];
  /** `lfIndex` for the primary directional light (`0` if absent/disabled/evicted/degraded). */
  readonly primaryDirectionalLfIndex: number;
  /** Mapping from cluster/local light `entityKey` -> `lfIndex` (`1..N`). */
  readonly localLfIndexByEntity: ReadonlyMap<number, number>;
  /**
   * Color multiplier (`disabledBrightness`) for evicted or `<28`-cap degraded
   * local lights; absent means `1.0` (no CPU attenuation).
   */
  readonly fallbackBrightnessByEntity: ReadonlyMap<number, number>;
  /** Color multiplier for the primary directional light when degraded or evicted (`1.0` normally). */
  readonly primaryFallbackBrightness: number;
  /** Per-frame telemetry snapshot for `LightFunctionAtlasStats`. */
  readonly stats: LightFunctionAtlasStatsData;
}

/** Inputs to `LightFunctionAtlasAllocator.planFrame`. */
export interface LightFunctionAtlasPlanInput {
  readonly settings: LightFunctionAtlasSettingsData;
  /** True when `device.limits.maxSampledTexturesPerShaderStage >= 28` and extended lighting is admitted. */
  readonly extendedLightingAvailable: boolean;
  readonly cameraPosition: ArrayLike<number>;
  /** Optional positions of all active scene views; ranks punctual/rect lights by min squared distance across views. */
  readonly cameraPositions?: readonly ArrayLike<number>[] | undefined;
  readonly candidates: readonly LightFunctionAtlasCandidate[];
}
