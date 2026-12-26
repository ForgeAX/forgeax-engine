import type { LightFunctionAtlasFormat, LightFunctionUvMode } from '@forgeax/engine/types';
import type { CameraPresetId } from '../shared/scene-layout.ts';

/** MessagePort channels shared between the engine realm and the HUD presentation realm. */
export const COURTYARD_COMMAND_CHANNEL = 'light-function-courtyard/command';
export const COURTYARD_STATE_CHANNEL = 'light-function-courtyard/state';

export type CourtyardRenderPath = 'deferred' | 'forward';
export type CourtyardTimeSpeed = 0 | 0.25 | 1 | 2;

export type LightFunctionGroupId =
  | 'D1'
  | 'A1'
  | 'A2'
  | 'A3'
  | 'B1'
  | 'C1'
  | 'C2'
  | 'C3'
  | 'E1_6'
  | 'E7';

export const LIGHT_FUNCTION_GROUP_ORDER: readonly LightFunctionGroupId[] = Object.freeze([
  'D1',
  'A1',
  'A2',
  'A3',
  'B1',
  'C1',
  'C2',
  'C3',
  'E1_6',
  'E7',
]);

export type CorridorCurvePreset = 0 | 1 | 2 | 3;

export interface AtlasSlotLabelState {
  readonly slotIndex: number;
  readonly gridX: number;
  readonly gridY: number;
  readonly label: string;
  readonly groupId?: LightFunctionGroupId;
  readonly lightCount: number;
  readonly primaryLightKind: 'point' | 'spot' | 'rect-area' | 'directional';
}

export interface CourtyardAtlasTelemetry {
  readonly enabled: boolean;
  readonly format: LightFunctionAtlasFormat;
  readonly edgeSize: number;
  readonly slotResolution: number;
  readonly atlasResolution: number;
  readonly atlasMemoryBytes: number;
  readonly maxSlots: number;
  readonly activeLights: number;
  readonly uniqueSlots: number;
  readonly deduplicatedCount: number;
  readonly evictedCount: number;
  readonly screenSpaceCount: number;
  readonly supersample: boolean;
  readonly deferredUsesAtlas: boolean;
  readonly degraded: boolean;
  readonly debugPreview: boolean;
  readonly slotLabels: readonly AtlasSlotLabelState[];
}

export interface CourtyardHeroParamsState {
  readonly logoUvMode: LightFunctionUvMode;
  readonly logoScale: number;
  readonly logoRollDeg: number;
  readonly rectConeAngleDeg: number;
  readonly moonFadeDistance: number;
  readonly moonDisabledBrightness: number;
  readonly e7IesEnabled: boolean;
  readonly e7CookieEnabled: boolean;
  readonly e7LfEnabled: boolean;
  readonly stressTestEnabled: boolean;
}

export interface CourtyardLightsState {
  readonly D1: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly scale: number;
    readonly fadeDistance: number;
    readonly disabledBrightness: number;
    readonly driftSpeed: number;
    readonly minBrightness: number;
  };
  readonly A1: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly uvMode: LightFunctionUvMode;
    readonly scale: number;
    readonly rollDeg: number;
    readonly spinSpeed: number;
  };
  readonly A2: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly videoPlaying: boolean;
    readonly uvMode: LightFunctionUvMode;
    readonly scale: number;
    readonly rollDeg: number;
    readonly gain: number;
  };
  readonly A3: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly uvMode: LightFunctionUvMode;
    readonly scale: number;
    readonly rollDeg: number;
    readonly gain: number;
  };
  readonly B1: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly spinSpeed: number;
    readonly gain: number;
  };
  readonly C1: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly rectConeAngleDeg: number;
    readonly scale: number;
    readonly scanSpeed: number;
  };
  readonly C2: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly uvMode: LightFunctionUvMode;
    readonly scale: number;
    readonly rollDeg: number;
    readonly gain: number;
  };
  readonly C3: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly flowSpeed: number;
    readonly hdrBoost: number;
  };
  readonly E1_6: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly curvePreset: CorridorCurvePreset;
    readonly curveSpeed: number;
    readonly scale: number;
  };
  readonly E7: {
    readonly lightEnabled: boolean;
    readonly lfEnabled: boolean;
    readonly intensity: number;
    readonly iesEnabled: boolean;
    readonly cookieEnabled: boolean;
    readonly spinSpeed: number;
    readonly scale: number;
    readonly rollDeg: number;
  };
}

export type CourtyardLightGroupPatch<K extends LightFunctionGroupId = LightFunctionGroupId> =
  Partial<CourtyardLightsState[K]>;

export const DEFAULT_COURTYARD_LIGHTS_STATE: CourtyardLightsState = Object.freeze({
  D1: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 0.85,
    scale: 22,
    fadeDistance: 32,
    disabledBrightness: 0.45,
    driftSpeed: 1.0,
    minBrightness: 0.28,
  }),
  A1: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 210,
    uvMode: 'clamp',
    scale: 0.68,
    rollDeg: 0,
    spinSpeed: 0.55,
  }),
  A2: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 260,
    videoPlaying: true,
    uvMode: 'clamp',
    scale: 0.5,
    rollDeg: 0,
    gain: 1.18,
  }),
  A3: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 220,
    uvMode: 'clamp',
    scale: 0.58,
    rollDeg: 0,
    gain: 1.08,
  }),
  B1: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 64,
    spinSpeed: 0.28,
    gain: 1.25,
  }),
  C1: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 11.5,
    rectConeAngleDeg: 0,
    scale: 1.0,
    scanSpeed: 1.4,
  }),
  C2: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 82,
    uvMode: 'clamp',
    scale: 0.62,
    rollDeg: 0,
    gain: 1.25,
  }),
  C3: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 6.5,
    flowSpeed: 0.85,
    hdrBoost: 1.85,
  }),
  E1_6: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 58,
    curvePreset: 0,
    curveSpeed: 0.32,
    scale: 0.85,
  }),
  E7: Object.freeze({
    lightEnabled: true,
    lfEnabled: true,
    intensity: 165,
    iesEnabled: true,
    cookieEnabled: true,
    spinSpeed: 0.35,
    scale: 0.68,
    rollDeg: 0,
  }),
});

/** UI -> Engine commands sent over GameHost.presentationPort / GameHost.port. */
export type CourtyardCommand =
  | {
      readonly kind: 'setCamera';
      readonly presetId: CameraPresetId;
      readonly instant?: boolean;
    }
  | {
      readonly kind: 'setCameraPose';
      readonly position: readonly [number, number, number];
      readonly target: readonly [number, number, number];
      readonly fovDeg?: number;
    }
  | { readonly kind: 'setFixturesVisible'; readonly visible: boolean }
  | { readonly kind: 'toggleFixtures' }
  | { readonly kind: 'setGyroPaused'; readonly paused: boolean }
  | { readonly kind: 'toggleGyroPaused' }
  | { readonly kind: 'setFogEnabled'; readonly enabled: boolean }
  | { readonly kind: 'setTimeSpeed'; readonly speed: CourtyardTimeSpeed }
  | { readonly kind: 'setRenderPath'; readonly renderPath: CourtyardRenderPath }
  | {
      readonly kind: 'setAtlasSettings';
      readonly enabled?: boolean;
      readonly format?: LightFunctionAtlasFormat;
      readonly slotResolution?: number;
      readonly supersample?: boolean;
      readonly deferredUsesAtlas?: boolean;
      readonly debugPreview?: boolean;
    }
  | {
      readonly kind: 'setHeroParams';
      readonly logoUvMode?: LightFunctionUvMode;
      readonly logoScale?: number;
      readonly logoRollDeg?: number;
      readonly rectConeAngleDeg?: number;
      readonly moonFadeDistance?: number;
      readonly moonDisabledBrightness?: number;
      readonly e7IesEnabled?: boolean;
      readonly e7CookieEnabled?: boolean;
      readonly e7LfEnabled?: boolean;
      readonly stressTestEnabled?: boolean;
    }
  | {
      readonly kind: 'setLightGroup';
      readonly groupId: LightFunctionGroupId;
      readonly patch: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'requestState' };

/** Engine -> UI state snapshot synced over the host port. */
export interface CourtyardHudState {
  readonly activeCamera: CameraPresetId | 'free';
  readonly lastPreset: CameraPresetId;
  readonly fixturesVisible: boolean;
  readonly gyroPaused: boolean;
  readonly fogEnabled: boolean;
  readonly timeSpeed: CourtyardTimeSpeed;
  readonly renderPath: CourtyardRenderPath;
  readonly cameraPosition: readonly [number, number, number];
  readonly cameraTarget: readonly [number, number, number];
  readonly gyroOuterDeg: number;
  readonly gyroInnerDeg: number;
  readonly frameCount: number;
  readonly atlas: CourtyardAtlasTelemetry;
  readonly hero: CourtyardHeroParamsState;
  readonly lights: CourtyardLightsState;
}

const VALID_CAMERA_IDS: ReadonlySet<string> = new Set<CameraPresetId>([
  'cam1',
  'cam2',
  'cam3',
  'cam4',
  'cam5',
  'cam6',
]);

const VALID_GROUP_IDS: ReadonlySet<string> = new Set<LightFunctionGroupId>(
  LIGHT_FUNCTION_GROUP_ORDER,
);

export function parseCameraPresetId(input: unknown): CameraPresetId | undefined {
  if (typeof input === 'number' && Number.isInteger(input) && input >= 1 && input <= 6) {
    return `cam${input}` as CameraPresetId;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim().toLowerCase();
    if (VALID_CAMERA_IDS.has(trimmed)) {
      return trimmed as CameraPresetId;
    }
    if (/^[1-6]$/.test(trimmed)) {
      return `cam${trimmed}` as CameraPresetId;
    }
  }
  return undefined;
}

export function parseLightGroupId(input: unknown): LightFunctionGroupId | undefined {
  if (typeof input === 'string' && VALID_GROUP_IDS.has(input)) {
    return input as LightFunctionGroupId;
  }
  return undefined;
}

export function parseAtlasFormat(input: unknown): LightFunctionAtlasFormat | undefined {
  if (input === 'rgba8unorm' || input === 'r8unorm' || input === 'rgba16float') {
    return input;
  }
  return undefined;
}

export function parseUvMode(input: unknown): LightFunctionUvMode | undefined {
  if (input === 'clamp' || input === 'repeat') {
    return input;
  }
  return undefined;
}

export function parseRenderPath(input: unknown): CourtyardRenderPath | undefined {
  if (input === 'deferred' || input === 'forward') {
    return input;
  }
  return undefined;
}

export function parseTimeSpeed(input: unknown): CourtyardTimeSpeed | undefined {
  if (input === 0 || input === 0.25 || input === 1 || input === 2) {
    return input;
  }
  return undefined;
}

export function parseCorridorCurvePreset(input: unknown): CorridorCurvePreset | undefined {
  if (input === 0 || input === 1 || input === 2 || input === 3) {
    return input;
  }
  return undefined;
}
