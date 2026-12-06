// @forgeax/engine-render — LightFunction companion ECS component and
// World-level LightFunctionAtlasSettings / LightFunctionAtlasStats resources.

import { defineComponent, defineResource, type World } from '@forgeax/engine-ecs';
import {
  isLightFunctionAtlasFormat,
  type LightFunctionAtlasFormat,
  type LightFunctionUvMode,
} from '@forgeax/engine-types';

/** Closed enum values for `LightFunction.uvMode`. */
export const LIGHT_FUNCTION_UV_MODE_VALUE = Object.freeze({
  repeat: 0,
  clamp: 1,
} as const);

export function lightFunctionUvModeFromU32(value: number): LightFunctionUvMode {
  return value === LIGHT_FUNCTION_UV_MODE_VALUE.clamp ? 'clamp' : 'repeat';
}

/** Valid per-slot resolutions (pixels per side) for the Light Function Atlas. */
export const LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTIONS = [64, 128, 256] as const;
export type LightFunctionAtlasSlotResolution =
  (typeof LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTIONS)[number];

export const LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MIN = 2;
export const LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MAX = 16;

export const LIGHT_FUNCTION_DEFAULT_SCALE = Object.freeze([10, 10, 10] as const);
export const LIGHT_FUNCTION_DEFAULT_ANCHOR = Object.freeze([0, 0, 0] as const);
export const LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE = 1000;
export const LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS = 0.5;
export const LIGHT_FUNCTION_RECT_CONE_ANGLE_MAX_DEG = 89;

/**
 * Companion ECS component attaching a `'light-function'`-domain (`domain: 'light-function'`)
 * MaterialAsset to any direct light (`DirectionalLight`, `PointLight`, `SpotLight`, or
 * `RectAreaLight`).
 *
 * Units are world-space meters and degrees. Projection is evaluated through
 * the renderer-owned 2D Light Function Atlas and multiplies direct light
 * radiance orthogonally alongside IES, Cookie, Projector, and Shadow factors.
 */
export const LightFunction = defineComponent('LightFunction', {
  /** Cooked `MaterialRootAsset` or `MaterialChildAsset` in the `'light-function'` domain (`domain: 'light-function'`). */
  material: { type: 'asset<material>' },
  /** Projection scale in meters `[x, y, z]` (`z` along outgoing light axis). */
  scale: { type: 'array<f32, 3>', default: new Float32Array([10, 10, 10]) },
  /** Radial camera fade distance in meters; `<= 0` disables fade. */
  fadeDistance: { type: 'f32', default: LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE },
  /** Fallback brightness in `[0, 1]` used beyond `fadeDistance`, on eviction, or on `<28` texture-cap degradation. */
  disabledBrightness: { type: 'f32', default: LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS },
  /** UV addressing mode: `repeat` (0) tiles indefinitely; `clamp` (1) zeroes outside `[0, 1]`. */
  uvMode: {
    type: 'enum',
    labels: LIGHT_FUNCTION_UV_MODE_VALUE,
    default: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
  },
  /** World-space projection anchor in meters (used by `DirectionalLight` which carries no `Transform`). */
  anchor: { type: 'array<f32, 3>', default: new Float32Array([0, 0, 0]) },
  /** Roll angle in degrees around the outgoing light axis (or vertical `+Y` axis for `PointLight`). */
  rollDeg: { type: 'f32', default: 0 },
  /** Perspective projection cone half-angle in degrees (`0..89`) for `RectAreaLight`; `0` uses orthographic projection. */
  rectConeAngleDeg: { type: 'f32', default: 0 },
});

/** Screen-space layout for the zero-copy top-right Atlas Debug PiP overlay. */
export interface LightFunctionAtlasDebugPreviewLayout {
  /** Square side length in output pixels (default 200). */
  readonly sizePx: number;
  /** Offset from the right edge of the output target in pixels (default 16). */
  readonly rightPx: number;
  /** Offset from the top edge of the output target in pixels (default 16). */
  readonly topPx: number;
  /** Subtle grid line opacity in `[0, 1]` (default 0.45; `0` hides lines). */
  readonly gridOpacity: number;
}

export const DEFAULT_LIGHT_FUNCTION_ATLAS_DEBUG_PREVIEW_LAYOUT: LightFunctionAtlasDebugPreviewLayout =
  Object.freeze({
    sizePx: 200,
    rightPx: 16,
    topPx: 16,
    gridOpacity: 0.45,
  });

/** World-level runtime settings controlling Light Function Atlas allocation and debug preview. */
export interface LightFunctionAtlasSettingsData {
  /** Master enable toggle. When `false`, Light Function baking and modulation are skipped (0 draws). */
  readonly enabled: boolean;
  /** Physical Atlas texture format (`rgba8unorm` sqrt, `r8unorm` sqrt grayscale, or `rgba16float` HDR linear). */
  readonly format: LightFunctionAtlasFormat;
  /** Number of slots per Atlas side (`2..16`; total slots = `edgeSize * edgeSize`). */
  readonly edgeSize: number;
  /** Per-slot resolution in pixels (`64 | 128 | 256`). */
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  /** When `true`, encodes a zero-copy GPU PiP overlay of the live Atlas into the top-right output corner. */
  readonly debugPreview: boolean;
  /** Pixel layout for the top-right Atlas Debug PiP overlay. */
  readonly debugPreviewLayout: LightFunctionAtlasDebugPreviewLayout;
}

export const DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS: LightFunctionAtlasSettingsData = Object.freeze({
  enabled: true,
  format: 'rgba8unorm',
  edgeSize: 4,
  slotResolution: 128,
  debugPreview: false,
  debugPreviewLayout: DEFAULT_LIGHT_FUNCTION_ATLAS_DEBUG_PREVIEW_LAYOUT,
});

/** Writable ECS resource configuring the Light Function Atlas for a World. */
export const LightFunctionAtlasSettings = defineResource<LightFunctionAtlasSettingsData>(
  'LightFunctionAtlasSettings',
);

export interface LightFunctionAtlasSettingsPatch {
  readonly enabled?: boolean;
  readonly format?: LightFunctionAtlasFormat;
  readonly edgeSize?: number;
  readonly slotResolution?: LightFunctionAtlasSlotResolution;
  readonly debugPreview?: boolean;
  readonly debugPreviewLayout?: Partial<LightFunctionAtlasDebugPreviewLayout>;
}

function clampFinite(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizeSlotResolution(
  value: number | undefined,
  fallback: LightFunctionAtlasSlotResolution,
): LightFunctionAtlasSlotResolution {
  if (value === 64 || value === 128 || value === 256) return value;
  return fallback;
}

/** Normalize partial settings into a valid, bounded `LightFunctionAtlasSettingsData`. */
export function normalizeLightFunctionAtlasSettings(
  input?: LightFunctionAtlasSettingsPatch,
  base: LightFunctionAtlasSettingsData = DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
): LightFunctionAtlasSettingsData {
  if (input === undefined) return base;
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : base.enabled;
  const format = isLightFunctionAtlasFormat(input.format) ? input.format : base.format;
  const edgeSize = Math.round(
    clampFinite(
      input.edgeSize,
      base.edgeSize,
      LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MIN,
      LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MAX,
    ),
  );
  const slotResolution = normalizeSlotResolution(input.slotResolution, base.slotResolution);
  const debugPreview =
    typeof input.debugPreview === 'boolean' ? input.debugPreview : base.debugPreview;
  const baseLayout = base.debugPreviewLayout;
  const inLayout = input.debugPreviewLayout;
  const debugPreviewLayout: LightFunctionAtlasDebugPreviewLayout =
    inLayout === undefined
      ? baseLayout
      : Object.freeze({
          sizePx: Math.round(clampFinite(inLayout.sizePx, baseLayout.sizePx, 32, 1024)),
          rightPx: Math.round(clampFinite(inLayout.rightPx, baseLayout.rightPx, 0, 2048)),
          topPx: Math.round(clampFinite(inLayout.topPx, baseLayout.topPx, 0, 2048)),
          gridOpacity: clampFinite(inLayout.gridOpacity, baseLayout.gridOpacity, 0, 1),
        });
  return Object.freeze({
    enabled,
    format,
    edgeSize,
    slotResolution,
    debugPreview,
    debugPreviewLayout,
  });
}

/** Read current normalized Light Function Atlas settings from a World (defaults if absent). */
export function readLightFunctionAtlasSettings(world: World): LightFunctionAtlasSettingsData {
  if (!world.hasResource(LightFunctionAtlasSettings)) {
    return DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS;
  }
  const current = world.getResource<LightFunctionAtlasSettingsData>(LightFunctionAtlasSettings);
  if (Object.isFrozen(current)) return current;
  return normalizeLightFunctionAtlasSettings(current);
}

/** Update (or insert) `LightFunctionAtlasSettings` on a World with partial fields. */
export function setLightFunctionAtlasSettings(
  world: World,
  patch: LightFunctionAtlasSettingsPatch,
): LightFunctionAtlasSettingsData {
  const current = readLightFunctionAtlasSettings(world);
  const next = normalizeLightFunctionAtlasSettings(patch, current);
  world.insertResource(LightFunctionAtlasSettings, next);
  return next;
}

/** Per-slot assignment metadata surfaced in `LightFunctionAtlasStats` for HUD / diagnostics. */
export interface LightFunctionAtlasSlotAssignment {
  readonly slotIndex: number;
  readonly gridX: number;
  readonly gridY: number;
  readonly materialHandle: number;
  readonly materialInstanceId: number;
  readonly materialGuid?: string | undefined;
  readonly lightCount: number;
  readonly primaryLightKind: 'point' | 'spot' | 'rect-area' | 'directional';
}

/** Read-only per-frame telemetry published by the Light Function Atlas allocator. */
export interface LightFunctionAtlasStatsData {
  readonly activeLights: number;
  readonly uniqueSlots: number;
  readonly deduplicatedCount: number;
  readonly evictedCount: number;
  readonly degraded: boolean;
  readonly enabled: boolean;
  readonly format: LightFunctionAtlasFormat;
  readonly edgeSize: number;
  readonly slotResolution: LightFunctionAtlasSlotResolution;
  readonly atlasResolution: number;
  readonly atlasMemoryBytes: number;
  readonly maxSlots: number;
  readonly slotAssignments: readonly LightFunctionAtlasSlotAssignment[];
}

/** Bytes per texel for each closed `LightFunctionAtlasFormat`. */
export function lightFunctionAtlasBytesPerPixel(format: LightFunctionAtlasFormat): number {
  switch (format) {
    case 'r8unorm':
      return 1;
    case 'rgba8unorm':
      return 4;
    case 'rgba16float':
      return 8;
  }
}

/** Closed format flags matching WGSL `View.lightFunctionAtlas.z` and bake UBO `texelSizeTimeFlags.w`. */
export function lightFunctionAtlasFormatFlags(format: LightFunctionAtlasFormat): 0 | 1 | 2 {
  switch (format) {
    case 'rgba8unorm':
      return 0;
    case 'r8unorm':
      return 1;
    case 'rgba16float':
      return 2;
  }
}

export const EMPTY_LIGHT_FUNCTION_ATLAS_STATS: LightFunctionAtlasStatsData = Object.freeze({
  activeLights: 0,
  uniqueSlots: 0,
  deduplicatedCount: 0,
  evictedCount: 0,
  degraded: false,
  enabled: true,
  format: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.format,
  edgeSize: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize,
  slotResolution: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.slotResolution,
  atlasResolution:
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize *
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.slotResolution,
  atlasMemoryBytes: 0,
  maxSlots:
    DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize * DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.edgeSize,
  slotAssignments: Object.freeze([]),
});

/** Read-only ECS telemetry resource updated per frame by the renderer. */
export const LightFunctionAtlasStats =
  defineResource<LightFunctionAtlasStatsData>('LightFunctionAtlasStats');

// Side-channel per-World storage so publishing renderer telemetry after frame
// submission never bumps ECS mutation/structure epochs or invalidates retained
// scene freshness (`frame-scene-source-stale`).
const WORLD_LIGHT_FUNCTION_ATLAS_STATS = new WeakMap<World, LightFunctionAtlasStatsData>();

/** Read the latest `LightFunctionAtlasStats` from a World (empty baseline if not yet published). */
export function readLightFunctionAtlasStats(world: World): LightFunctionAtlasStatsData {
  const published = WORLD_LIGHT_FUNCTION_ATLAS_STATS.get(world);
  if (published !== undefined) return published;
  if (world.hasResource(LightFunctionAtlasStats)) {
    return world.getResource<LightFunctionAtlasStatsData>(LightFunctionAtlasStats);
  }
  return EMPTY_LIGHT_FUNCTION_ATLAS_STATS;
}

/**
 * Publish the latest per-frame `LightFunctionAtlasStats` for a World without
 * mutating ECS resource epochs.
 */
export function publishLightFunctionAtlasStats(
  world: World,
  stats: LightFunctionAtlasStatsData,
): void {
  WORLD_LIGHT_FUNCTION_ATLAS_STATS.set(world, stats);
}

/** Clamp and sanitize a `LightFunction` component row for safe GPU projection. */
export interface SanitizedLightFunctionFields {
  readonly scale: readonly [number, number, number];
  readonly fadeDistance: number;
  readonly disabledBrightness: number;
  readonly uvMode: LightFunctionUvMode;
  readonly anchor: readonly [number, number, number];
  readonly rollDeg: number;
  readonly rectConeAngleDeg: number;
}

const MIN_SCALE_COMPONENT = 1e-4;

function sanitizeScaleComponent(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const abs = Math.abs(value);
  if (abs < MIN_SCALE_COMPONENT) return value < 0 ? -MIN_SCALE_COMPONENT : MIN_SCALE_COMPONENT;
  return value;
}

export function sanitizeLightFunctionFields(input: {
  readonly scale?: ArrayLike<number> | undefined;
  readonly fadeDistance?: number | undefined;
  readonly disabledBrightness?: number | undefined;
  readonly uvMode?: number | LightFunctionUvMode | undefined;
  readonly anchor?: ArrayLike<number> | undefined;
  readonly rollDeg?: number | undefined;
  readonly rectConeAngleDeg?: number | undefined;
}): SanitizedLightFunctionFields {
  const sx = sanitizeScaleComponent(input.scale?.[0], LIGHT_FUNCTION_DEFAULT_SCALE[0]);
  const sy = sanitizeScaleComponent(input.scale?.[1], LIGHT_FUNCTION_DEFAULT_SCALE[1]);
  const sz = sanitizeScaleComponent(input.scale?.[2], LIGHT_FUNCTION_DEFAULT_SCALE[2]);
  const ax =
    input.anchor?.[0] !== undefined && Number.isFinite(input.anchor[0]) ? input.anchor[0] : 0;
  const ay =
    input.anchor?.[1] !== undefined && Number.isFinite(input.anchor[1]) ? input.anchor[1] : 0;
  const az =
    input.anchor?.[2] !== undefined && Number.isFinite(input.anchor[2]) ? input.anchor[2] : 0;
  const fadeDistance =
    input.fadeDistance !== undefined && Number.isFinite(input.fadeDistance)
      ? input.fadeDistance
      : LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE;
  const disabledBrightness = clampFinite(
    input.disabledBrightness,
    LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS,
    0,
    1,
  );
  const uvMode: LightFunctionUvMode =
    typeof input.uvMode === 'string'
      ? input.uvMode === 'clamp'
        ? 'clamp'
        : 'repeat'
      : lightFunctionUvModeFromU32(input.uvMode ?? LIGHT_FUNCTION_UV_MODE_VALUE.repeat);
  const rollDeg = input.rollDeg !== undefined && Number.isFinite(input.rollDeg) ? input.rollDeg : 0;
  const rectConeAngleDeg = clampFinite(
    input.rectConeAngleDeg,
    0,
    0,
    LIGHT_FUNCTION_RECT_CONE_ANGLE_MAX_DEG,
  );
  return {
    scale: [sx, sy, sz],
    fadeDistance,
    disabledBrightness,
    uvMode,
    anchor: [ax, ay, az],
    rollDeg,
    rectConeAngleDeg,
  };
}
