import type { RenderInspection } from '@forgeax/engine/render';

export const COMMAND_CHANNEL = 'light-shaft/command';
export const STATE_CHANNEL = 'light-shaft/state';

export type SceneId = 'alpine' | 'atrium';
export type PresetId = 1 | 2 | 3 | 4 | 5;
export type RenderPathMode = 'forward' | 'deferred';
export type AntialiasMode = 'taa' | 'temporal-upscaler' | 'fxaa' | 'none' | 'msaa';
export type ScaleScenarioId = 'taa-100' | 'upscaler-75' | 'fxaa-75' | 'none-75';
export type LightShaftInspection = RenderInspection['lightShafts'];
export type ExposureMode = LightShaftInspection['bloom']['exposureSource'];
export type Vec3 = [number, number, number];

export interface LightShaftParamsState {
  lightShaftOcclusion: boolean;
  occlusionMaskDarkness: number;
  occlusionDepthRange: number;
  lightShaftBloom: boolean;
  bloomScale: number;
  bloomThreshold: number;
  bloomMaxBrightness: number;
  bloomTint: Vec3;
  lightShaftOverrideDirection: Vec3;
}

export interface SunOrbitState {
  azimuthDeg: number;
  elevationDeg: number;
  intensity: number;
}

export interface ProfileLightShaftsState {
  enabled: boolean;
  downSampleFactor: number;
  blurPasses: number;
  numSamples: number;
  firstPassDistance: number;
}

// Demo controls use fog for the HeightFog component. Inspection reports analyticFog.
export interface ConsumersState {
  atmosphere: boolean;
  fog: boolean;
  volumetricFog: boolean;
}

export interface GpuStats {
  frameId: number | null;
  status: string;
  passes: { name: string; ms: number | null }[];
  lightShaftMs: number | null;
  frameGpuMs: number | null;
  sharePercent: number | null;
}

export interface LightShaftTelemetrySnapshot {
  lightShafts: LightShaftInspection | null;
  transientBytes: number;
  passCount: number;
  occlusionPassCount: number;
  bloomPassCount: number;
  activeLightCount: number;
  gpu: GpuStats;
  fps: number | null;
  frameCount: number;
  backend: string | null;
  renderPath: RenderPathMode;
}

export interface CameraPose {
  position: Vec3;
  target: Vec3;
  fovDeg: number;
}

export interface DemoStateSnapshot {
  scene: SceneId;
  preset: PresetId;
  params: LightShaftParamsState;
  sun: SunOrbitState;
  profile: ProfileLightShaftsState;
  consumers: ConsumersState;
  camera: CameraPose;
  antialiasMode: AntialiasMode;
  renderScale: number;
  cameraTaaEnabled: boolean;
  breathingEnabled: boolean;
  breathingPhase: number;
  abCompareHidden: boolean;
  hudVisible: boolean;
  gpuPanelOpen: boolean;
  exposureMode: ExposureMode;
  manualExposure: number;
  preExposure: number;
  renderPath: RenderPathMode;
  telemetry: LightShaftTelemetrySnapshot;
  error: string | null;
}

export type DemoCommand =
  | { kind: 'requestState' }
  | { kind: 'setPreset'; id: PresetId; instant?: boolean }
  | { kind: 'setScene'; scene: SceneId }
  | { kind: 'setCamera'; position: Vec3; target: Vec3; fovDeg?: number }
  | { kind: 'setCameraTaa'; enabled: boolean }
  | { kind: 'setAntialiasMode'; mode: AntialiasMode }
  | { kind: 'setRenderScale'; scale: number }
  | { kind: 'setScaleScenario'; scenario: ScaleScenarioId }
  | { kind: 'setParams'; patch: Partial<LightShaftParamsState> }
  | { kind: 'setSun'; patch: Partial<SunOrbitState> }
  | { kind: 'setProfile'; patch: Partial<ProfileLightShaftsState> }
  | { kind: 'setRenderPath'; path: RenderPathMode }
  | { kind: 'setExposureMode'; mode: ExposureMode; manualExposure?: number }
  | { kind: 'setConsumers'; patch: Partial<ConsumersState> }
  | { kind: 'setAbCompareHidden'; hidden: boolean }
  | { kind: 'setBreathing'; enabled: boolean }
  | { kind: 'setHudVisible'; visible: boolean }
  | { kind: 'setGpuPanelOpen'; open: boolean }
  | { kind: 'stepBreathingPhase'; phaseRad: number };

export interface DemoBridge {
  getState(): DemoStateSnapshot;
  setPreset(id: PresetId, instant?: boolean): void;
  setScene(scene: SceneId): void;
  setCamera(position: Vec3, target: Vec3, fovDeg?: number): void;
  setCameraTaa(enabled: boolean): void;
  setAntialiasMode?(mode: AntialiasMode): void;
  setRenderScale?(scale: number): void;
  setScaleScenario?(scenario: ScaleScenarioId): void;
  setParams(patch: Partial<LightShaftParamsState>): void;
  setSun(patch: Partial<SunOrbitState>): void;
  setProfile(patch: Partial<ProfileLightShaftsState>): void;
  setRenderPath(path: RenderPathMode): void;
  setExposureMode(mode: ExposureMode, manualExposure?: number): void;
  setConsumers(patch: Partial<ConsumersState>): void;
  setAbCompareHidden(hidden: boolean): void;
  setBreathing(enabled: boolean): void;
  setHudVisible(visible: boolean): void;
  setGpuPanelOpen(open: boolean): void;
  stepBreathingPhase(phaseRad: number): void;
}

declare global {
  interface Window { __lightShaftDemo?: DemoBridge }
}

const ANTIALIAS_MODES: readonly AntialiasMode[] = ['taa', 'temporal-upscaler', 'fxaa', 'none', 'msaa'];

export function isAntialiasMode(value: unknown): value is AntialiasMode {
  return typeof value === 'string' && ANTIALIAS_MODES.includes(value as AntialiasMode);
}

export function isPreset(id: number): id is PresetId {
  return Number.isInteger(id) && id >= 1 && id <= 5;
}

export function isVector(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
}

export function clamp(n: number, min: number, max: number) {
  if (!Number.isFinite(n)) throw new Error('Expected a finite number');
  return Math.min(max, Math.max(min, n));
}
