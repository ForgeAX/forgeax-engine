/**
 * Single Source of Truth (SSOT) for the Astral Clocktower live Lookdev Inspector,
 * physical "Rough-Stone Illumination vs Puddle Reflection" presets, and native
 * post-processing stack defaults.
 *
 * Shared cleanly across Engine-realm (`viewer.pack.ts`, `scene.pack.ts`,
 * `shallow-water.pack.ts`, `post-process.pack.ts`) and Frontend-realm
 * (`debug-hud/hud-controller.ts`) with zero runtime side effects.
 */

export type LookdevTonemapMode = 'aces' | 'agx' | 'ue-filmic' | 'neutral';

export type FloorBalancePresetId = 'dry-illumination' | 'mixed-puddles' | 'wet-mirror';

export interface SanctuaryLookdevState {
  // 1. Lighting & Light-Function
  readonly roseSpotIntensity: number;
  readonly roseSpotOuterConeDeg: number;
  readonly lfSaturation: number;
  readonly lfGain: number;
  readonly eastLancetIntensity: number;
  readonly skylightIntensity: number;
  readonly vaultBounceIntensity: number;
  readonly clockworkFillIntensity: number;
  readonly candleIntensityScale: number;

  // 2. Floor Illumination vs Puddle Reflection
  readonly floorPreset: FloorBalancePresetId | 'custom';
  readonly floorRoughness: number;
  readonly puddleCoverage: number;
  readonly puddleEdgeWidth: number;
  readonly waterVisible: boolean;
  readonly planarEnabled: boolean;
  readonly waterReflectionBoost: number;
  readonly planarDistortion: number;
  readonly waterRippleStrength: number;
  readonly waterRippleSpeed: number;
  readonly ssrEnabled: boolean;
  readonly ssrMaxRoughness: number;

  // 3. Materials & Focal Landmarks
  readonly roseGlassEmissive: number;
  readonly lancetGlassEmissive: number;
  readonly clockworkRoughness: number;
  readonly clockworkMetallic: number;
  readonly moonDiscEmissive: number;

  // 4. Atmosphere & Fog
  readonly fogEnabled: boolean;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly godRaysVisible: boolean;
  readonly godRayScale: number;

  // 5. Post-Processing Stack
  readonly tonemap: LookdevTonemapMode;
  readonly exposure: number;
  readonly temperature: number;
  readonly tint: number;
  readonly colorLutStrength: number;
  readonly bloomEnabled: boolean;
  readonly bloomThreshold: number;
  readonly bloomIntensity: number;
  readonly bloomRadius: number;
  readonly aoEnabled: boolean;
  readonly aoIntensity: number;
  readonly aoRadius: number;
  readonly vignetteIntensity: number;
  readonly vignetteRadius: number;
  readonly grainIntensity: number;
  readonly chromaticAberration: number;
  readonly dofEnabled: boolean;
  readonly dofFocusDistance: number;
  readonly dofFStop: number;
}

export type SanctuaryLookdevPatch = Partial<SanctuaryLookdevState>;

export interface FloorBalancePresetSpec {
  readonly id: FloorBalancePresetId;
  readonly label: string;
  readonly patch: Pick<
    SanctuaryLookdevState,
    | 'floorPreset'
    | 'floorRoughness'
    | 'puddleCoverage'
    | 'puddleEdgeWidth'
    | 'waterReflectionBoost'
    | 'waterVisible'
    | 'planarEnabled'
  >;
}

/**
 * Three one-click floor presets designed to make "Diffuse LightFunction Illumination
 * on Rough Stone" vs "Mirror PlanarReflection in Puddles" unmistakably separable.
 */
export const FLOOR_BALANCE_PRESETS: Readonly<Record<FloorBalancePresetId, FloorBalancePresetSpec>> =
  Object.freeze({
    'dry-illumination': Object.freeze({
      id: 'dry-illumination',
      label: 'Dry Stone Light',
      patch: Object.freeze({
        floorPreset: 'dry-illumination',
        floorRoughness: 1.0,
        puddleCoverage: 0.0,
        puddleEdgeWidth: 0.12,
        waterReflectionBoost: 0.0,
        waterVisible: false,
        planarEnabled: false,
      }),
    }),
    'mixed-puddles': Object.freeze({
      id: 'mixed-puddles',
      label: 'Mixed Puddles',
      patch: Object.freeze({
        floorPreset: 'mixed-puddles',
        floorRoughness: 0.95,
        puddleCoverage: 0.45,
        puddleEdgeWidth: 0.12,
        waterReflectionBoost: 1.0,
        waterVisible: true,
        planarEnabled: true,
      }),
    }),
    'wet-mirror': Object.freeze({
      id: 'wet-mirror',
      label: 'Wet Mirror',
      patch: Object.freeze({
        floorPreset: 'wet-mirror',
        floorRoughness: 0.55,
        puddleCoverage: 0.92,
        puddleEdgeWidth: 0.16,
        waterReflectionBoost: 1.15,
        waterVisible: true,
        planarEnabled: true,
      }),
    }),
  });

/** Canonical default Lookdev state tuned for brooding cold-gothic midnight moonlight at steady 60 FPS. */
export const DEFAULT_LOOKDEV_STATE: SanctuaryLookdevState = Object.freeze({
  // 1. Lighting & Light-Function
  roseSpotIntensity: 340,
  roseSpotOuterConeDeg: 13.5,
  lfSaturation: 0.72,
  lfGain: 1.0,
  eastLancetIntensity: 135,
  skylightIntensity: 0.48,
  vaultBounceIntensity: 24.0,
  clockworkFillIntensity: 28.0,
  candleIntensityScale: 2.0,

  // 2. Floor Illumination vs Puddle Reflection (default: Mixed Puddles, SSR off, Planar on)
  floorPreset: 'mixed-puddles',
  floorRoughness: 0.95,
  puddleCoverage: 0.45,
  puddleEdgeWidth: 0.12,
  waterVisible: true,
  planarEnabled: true,
  waterReflectionBoost: 1.0,
  planarDistortion: 1.35,
  waterRippleStrength: 1.0,
  waterRippleSpeed: 1.0,
  ssrEnabled: false,
  ssrMaxRoughness: 0.55,

  // 3. Materials & Focal Landmarks
  roseGlassEmissive: 1.65,
  lancetGlassEmissive: 0.92,
  clockworkRoughness: 0.64,
  clockworkMetallic: 0.38,
  moonDiscEmissive: 1.25,

  // 4. Atmosphere & Fog
  fogEnabled: true,
  fogDensity: 0.011,
  fogHeightFalloff: 0.34,
  godRaysVisible: true,
  godRayScale: 1.0,

  // 5. Post-Processing Stack (lean 60 FPS defaults: Bloom + uniform temperature/tint + vignette;
  // colorLutStrength MUST stay 0 on locked `ed-demo` because `kernel-render-host.ts:3676` compares
  // `cachedColorLut.dataRef === asset.data` against a cloned Uint8Array every frame, recreating the
  // 3D LUT texture every frame until slot generation hits 2048 (`0x8000_0000` == TEMP_TEXTURE_TAG_BIT)
  // and crashing with `kernel-temp-texture-out-of-scope`.)
  tonemap: 'aces',
  exposure: 1.0,
  temperature: 7650,
  tint: 0.03,
  colorLutStrength: 0.0,
  bloomEnabled: true,
  bloomThreshold: 1.05,
  bloomIntensity: 0.24,
  bloomRadius: 0.5,
  aoEnabled: false,
  aoIntensity: 1.35,
  aoRadius: 0.95,
  vignetteIntensity: 0.38,
  vignetteRadius: 0.58,
  grainIntensity: 0.03,
  chromaticAberration: 0.0,
  dofEnabled: false,
  dofFocusDistance: 28.0,
  dofFStop: 4.0,
});

/** Closed numeric bounds for every Lookdev slider. */
export const LOOKDEV_NUMERIC_BOUNDS = Object.freeze({
  roseSpotIntensity: [0, 1200] as const,
  roseSpotOuterConeDeg: [8, 26] as const,
  lfSaturation: [0, 1.5] as const,
  lfGain: [0, 2.5] as const,
  eastLancetIntensity: [0, 400] as const,
  skylightIntensity: [0, 0.8] as const,
  vaultBounceIntensity: [0, 40] as const,
  clockworkFillIntensity: [0, 80] as const,
  candleIntensityScale: [0, 2.5] as const,

  floorRoughness: [0.25, 1.25] as const,
  puddleCoverage: [0, 1] as const,
  puddleEdgeWidth: [0.04, 0.3] as const,
  waterReflectionBoost: [0, 1.6] as const,
  planarDistortion: [0, 4] as const,
  waterRippleStrength: [0, 2.5] as const,
  waterRippleSpeed: [0, 2.5] as const,
  ssrMaxRoughness: [0.1, 0.9] as const,

  roseGlassEmissive: [0.2, 3.0] as const,
  lancetGlassEmissive: [0.2, 2.0] as const,
  clockworkRoughness: [0.25, 1.0] as const,
  clockworkMetallic: [0, 1.0] as const,
  moonDiscEmissive: [0.3, 2.2] as const,

  fogDensity: [0, 0.04] as const,
  fogHeightFalloff: [0.05, 0.8] as const,
  godRayScale: [0, 2.0] as const,

  exposure: [0.3, 2.0] as const,
  temperature: [4500, 9500] as const,
  tint: [-0.5, 0.5] as const,
  colorLutStrength: [0, 1] as const,
  bloomThreshold: [0.5, 2.5] as const,
  bloomIntensity: [0, 1.2] as const,
  bloomRadius: [0, 1] as const,
  aoIntensity: [0, 3.0] as const,
  aoRadius: [0.2, 2.5] as const,
  vignetteIntensity: [0, 0.85] as const,
  vignetteRadius: [0.25, 0.85] as const,
  grainIntensity: [0, 0.18] as const,
  chromaticAberration: [0, 1.5] as const,
  dofFocusDistance: [2, 45] as const,
  dofFStop: [1.4, 16] as const,
});

type NumericLookdevKey = keyof typeof LOOKDEV_NUMERIC_BOUNDS;

const VALID_TONEMAP_MODES = new Set<LookdevTonemapMode>(['aces', 'agx', 'ue-filmic', 'neutral']);
const VALID_FLOOR_PRESETS = new Set<SanctuaryLookdevState['floorPreset']>([
  'dry-illumination',
  'mixed-puddles',
  'wet-mirror',
  'custom',
]);

function clampNum(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Sanitizes a partial Lookdev patch into valid bounded values. */
export function clampLookdevPatch(
  patch: SanctuaryLookdevPatch | null | undefined,
): SanctuaryLookdevPatch {
  if (!patch || typeof patch !== 'object') return {};
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(LOOKDEV_NUMERIC_BOUNDS) as NumericLookdevKey[]) {
    const raw = patch[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const [min, max] = LOOKDEV_NUMERIC_BOUNDS[key];
      out[key] = round4(clampNum(raw, min, max, DEFAULT_LOOKDEV_STATE[key]));
    }
  }

  for (const boolKey of [
    'waterVisible',
    'planarEnabled',
    'ssrEnabled',
    'fogEnabled',
    'godRaysVisible',
    'bloomEnabled',
    'aoEnabled',
    'dofEnabled',
  ] as const) {
    const raw = patch[boolKey];
    if (typeof raw === 'boolean') {
      out[boolKey] = raw;
    }
  }

  if (typeof patch.tonemap === 'string' && VALID_TONEMAP_MODES.has(patch.tonemap)) {
    out.tonemap = patch.tonemap;
  }
  if (typeof patch.floorPreset === 'string' && VALID_FLOOR_PRESETS.has(patch.floorPreset)) {
    out.floorPreset = patch.floorPreset;
  }

  return out as SanctuaryLookdevPatch;
}

/** Detects whether floor parameters match one of the three canonical floor presets. */
export function detectFloorBalancePreset(
  state: SanctuaryLookdevState,
): SanctuaryLookdevState['floorPreset'] {
  for (const preset of Object.values(FLOOR_BALANCE_PRESETS)) {
    const p = preset.patch;
    if (
      state.waterVisible === p.waterVisible &&
      state.planarEnabled === p.planarEnabled &&
      Math.abs(state.floorRoughness - p.floorRoughness) <= 0.015 &&
      Math.abs(state.puddleCoverage - p.puddleCoverage) <= 0.015 &&
      Math.abs(state.waterReflectionBoost - p.waterReflectionBoost) <= 0.02
    ) {
      return preset.id;
    }
  }
  return 'custom';
}

/** Merges a sanitized patch onto an existing Lookdev state and updates `floorPreset`. */
export function mergeLookdevState(
  base: SanctuaryLookdevState,
  patch: SanctuaryLookdevPatch | null | undefined,
): SanctuaryLookdevState {
  const clean = clampLookdevPatch(patch);
  const merged: SanctuaryLookdevState = {
    ...base,
    ...clean,
  };
  const inferredPreset =
    clean.floorPreset !== undefined && clean.floorPreset !== 'custom'
      ? clean.floorPreset
      : detectFloorBalancePreset(merged);
  return Object.freeze({
    ...merged,
    floorPreset: inferredPreset,
  });
}

/** Serializes Lookdev parameters into clean copy-ready JSON for pasting back into code defaults. */
export function serializeLookdevJson(state: SanctuaryLookdevState): string {
  return JSON.stringify(
    {
      schemaVersion: 'astral-clocktower-lookdev/1',
      lookdev: state,
    },
    null,
    2,
  );
}

/** Parses either a wrapped `{ lookdev: ... }` payload or a bare `SanctuaryLookdevPatch` JSON string. */
export function parseLookdevJson(rawJson: string): SanctuaryLookdevPatch | undefined {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const candidate =
      parsed.lookdev && typeof parsed.lookdev === 'object'
        ? (parsed.lookdev as SanctuaryLookdevPatch)
        : (parsed as SanctuaryLookdevPatch);
    const clean = clampLookdevPatch(candidate);
    return Object.keys(clean).length > 0 ? clean : undefined;
  } catch {
    return undefined;
  }
}
